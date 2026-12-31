// Package securite : lot N9 (docs/protocole-central-agent.md §61), sécurité de l'hôte, LUE par l'agent sans lancer aucune
// commande (bibliothèque standard seulement) :
//
//   - mises à jour en attente, telles qu'Ubuntu les compte (/var/lib/update-notifier/updates-available), et date de la
//     dernière mise à jour des listes apt (/var/lib/apt/periodic/update-success-stamp) ;
//   - redémarrage requis (/run/reboot-required, et ses paquets) ;
//   - connexions SSH : la fin de /var/log/auth.log (ou /var/log/secure) : connexions acceptées (utilisateur, méthode,
//     adresse TRONQUÉE, heure) et nombre d'échecs ; aucune ligne brute ne part ;
//   - configuration du serveur SSH (/etc/ssh/sshd_config et ses Include) : connexion root, mots de passe ;
//   - pare-feu ufw (/etc/ufw/ufw.conf, user.rules, user6.rules) : actif ou non, règles sans adresses.
//
// Un fichier absent ou illisible donne une section « inconnue » avec sa raison, jamais une valeur supposée.
package securite

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Bornes.
const (
	journalMax   = 512 << 10 // fin du journal lue
	connexionMax = 20        // connexions acceptées gardées (les plus récentes)
	paquetsMax   = 20
	reglesMax    = 50
	confMax      = 256 << 10
)

// Lecteur : racine de l'hôte (« / », ou « /host » pour un agent en conteneur).
type Lecteur struct {
	Racine     string
	Maintenant func() time.Time
	Fuseau     *time.Location // heure des journaux au format syslog (défaut : heure locale)
}

// Releve : ce qui part au central (message « host_security »).
type Releve struct {
	At       int64      `json:"at"`
	Updates  MisesAJour `json:"updates"`
	Reboot   Reboot     `json:"reboot"`
	SSH      SSH        `json:"ssh"`
	Firewall ParFeu     `json:"firewall"`
}

// MisesAJour : compte d'update-notifier.
type MisesAJour struct {
	Known          bool   `json:"known"`
	Reason         string `json:"reason,omitempty"`
	Source         string `json:"source,omitempty"`
	Pending        int    `json:"pending"`
	Security       int    `json:"security"`
	ComputedAt     int64  `json:"computed_at,omitempty"`      // date du fichier d'update-notifier
	ListsUpdatedAt int64  `json:"lists_updated_at,omitempty"` // dernière mise à jour réussie des listes apt
}

// Reboot : redémarrage requis.
type Reboot struct {
	Known    bool     `json:"known"`
	Reason   string   `json:"reason,omitempty"`
	Required bool     `json:"required"`
	Since    int64    `json:"since,omitempty"`
	Packages []string `json:"packages,omitempty"`
}

// Connexion : une connexion SSH acceptée.
type Connexion struct {
	User   string `json:"user"`
	Method string `json:"method"`
	From   string `json:"from"` // adresse tronquée (IPv4 /24, IPv6 /48)
	At     int64  `json:"at"`
}

// SSH : connexions lues dans le journal et configuration du serveur.
type SSH struct {
	LogKnown        bool        `json:"log_known"`
	LogReason       string      `json:"log_reason,omitempty"`
	Log             string      `json:"log,omitempty"`
	WindowFrom      int64       `json:"window_from,omitempty"` // première ligne datée lue
	Accepted        []Connexion `json:"accepted"`
	AcceptedCount   int         `json:"accepted_count"`
	Failed          int         `json:"failed"`
	FailedSources   int         `json:"failed_sources"` // plages /24 (ou /48) distinctes
	ConfigKnown     bool        `json:"config_known"`
	ConfigReason    string      `json:"config_reason,omitempty"`
	PermitRootLogin string      `json:"permit_root_login,omitempty"`
	PasswordAuth    string      `json:"password_authentication,omitempty"`
	KbdInteractive  string      `json:"kbd_interactive_authentication,omitempty"`
	Defaults        []string    `json:"defaults,omitempty"` // mots-clés non écrits : valeur par défaut d'OpenSSH
}

// Regle : une règle ufw, sans adresse.
type Regle struct {
	Action    string `json:"action"`
	Proto     string `json:"proto"`
	Port      string `json:"port"`
	From      string `json:"from"` // « partout » ou « restreint »
	IPv6      bool   `json:"ipv6"`
	Direction string `json:"direction"`
}

// ParFeu : ufw.
type ParFeu struct {
	Kind    string  `json:"kind"`
	Known   bool    `json:"known"`
	Reason  string  `json:"reason,omitempty"`
	Enabled bool    `json:"enabled"`
	Rules   []Regle `json:"rules"`
}

func (l *Lecteur) chemin(p string) string {
	if l.Racine == "" || l.Racine == "/" {
		return p
	}
	return filepath.Join(l.Racine, filepath.FromSlash(p))
}

func (l *Lecteur) maintenant() time.Time {
	if l.Maintenant != nil {
		return l.Maintenant()
	}
	return time.Now()
}

// Lire : un relevé complet.
func (l *Lecteur) Lire() Releve {
	return Releve{At: l.maintenant().Unix(), Updates: l.misesAJour(), Reboot: l.redemarrage(), SSH: l.ssh(), Firewall: l.parFeu()}
}

func raison(chemin string, err error) string {
	if errors.Is(err, fs.ErrNotExist) {
		return chemin + " absent"
	}
	if errors.Is(err, fs.ErrPermission) {
		return chemin + " illisible (droits)"
	}
	return chemin + " illisible"
}

func lireBorne(chemin string, max int64) ([]byte, os.FileInfo, error) {
	f, err := os.Open(chemin)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !fi.Mode().IsRegular() {
		return nil, fi, fmt.Errorf("%s n'est pas un fichier ordinaire", chemin)
	}
	if fi.Size() > max {
		if _, err := f.Seek(fi.Size()-max, io.SeekStart); err != nil {
			return nil, fi, err
		}
	}
	b, err := io.ReadAll(io.LimitReader(f, max))
	return b, fi, err
}

var (
	reMajUbuntu  = regexp.MustCompile(`(\d+) (?:updates?|packages?) can be (?:applied immediately|updated|installed immediately)`)
	reSecUbuntu  = regexp.MustCompile(`(\d+) of these updates (?:are|is a|is) (?:standard )?security updates?`)
	reSecAncien  = regexp.MustCompile(`(\d+) (?:updates?) (?:are|is) security updates?`)
	reZeroUbuntu = regexp.MustCompile(`(?m)^\s*0 updates? can be applied immediately`)
	rePaquet     = regexp.MustCompile(`^[a-z0-9][a-z0-9+.-]{0,99}$`)
)

func (l *Lecteur) misesAJour() MisesAJour {
	const fichier = "/var/lib/update-notifier/updates-available"
	m := MisesAJour{}
	if fi, err := os.Stat(l.chemin("/var/lib/apt/periodic/update-success-stamp")); err == nil {
		m.ListsUpdatedAt = fi.ModTime().Unix()
	}
	b, fi, err := lireBorne(l.chemin(fichier), 64<<10)
	if err != nil {
		m.Reason = raison(fichier, err) + " (update-notifier-common, Ubuntu) : non compté"
		return m
	}
	m.Source, m.ComputedAt = "update-notifier", fi.ModTime().Unix()
	texte := string(b)
	if x := reMajUbuntu.FindStringSubmatch(texte); x != nil {
		m.Pending, _ = strconv.Atoi(x[1])
		m.Known = true
	} else if strings.TrimSpace(texte) == "" || reZeroUbuntu.MatchString(texte) {
		m.Known = true
	}
	if x := reSecUbuntu.FindStringSubmatch(texte); x != nil {
		m.Security, _ = strconv.Atoi(x[1])
	} else if x := reSecAncien.FindStringSubmatch(texte); x != nil {
		m.Security, _ = strconv.Atoi(x[1])
	}
	if !m.Known {
		m.Reason = fichier + " : format inconnu, non compté"
	}
	return m
}

func (l *Lecteur) redemarrage() Reboot {
	r := Reboot{}
	var chemin string
	var fi os.FileInfo
	var err error
	// /var/run est souvent un lien vers /run : sous une racine d'hôte montée, il viserait le /run du conteneur.
	for _, c := range []string{"/run/reboot-required", "/var/run/reboot-required"} {
		if fi, err = os.Lstat(l.chemin(c)); err == nil || !errors.Is(err, fs.ErrNotExist) {
			chemin = c
			break
		}
	}
	if _, errRun := os.Stat(l.chemin("/run")); errRun != nil && chemin == "" {
		r.Reason = "/run illisible : redémarrage requis inconnu"
		return r
	}
	r.Known = true
	if chemin == "" || errors.Is(err, fs.ErrNotExist) {
		return r
	}
	if err != nil {
		r.Known, r.Reason = false, raison(chemin, err)
		return r
	}
	r.Required, r.Since = true, fi.ModTime().Unix()
	if b, _, err := lireBorne(l.chemin(chemin+".pkgs"), 16<<10); err == nil {
		vus := map[string]bool{}
		for _, p := range strings.Fields(string(b)) {
			if rePaquet.MatchString(p) && !vus[p] && len(r.Packages) < paquetsMax {
				vus[p] = true
				r.Packages = append(r.Packages, p)
			}
		}
	}
	return r
}

// Tronquer : IPv4 → a.b.c.0/24, IPv6 → préfixe /48 ; autre chose → « nom d'hôte » (jamais le nom).
func Tronquer(a string) string {
	ip := net.ParseIP(strings.Trim(a, "[]"))
	if ip == nil {
		return "nom d'hôte"
	}
	if v4 := ip.To4(); v4 != nil {
		return fmt.Sprintf("%d.%d.%d.0/24", v4[0], v4[1], v4[2])
	}
	return (&net.IPNet{IP: ip.Mask(net.CIDRMask(48, 128)), Mask: net.CIDRMask(48, 128)}).String()
}

var (
	reISO      = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\s`)
	reSyslog   = regexp.MustCompile(`^([A-Z][a-z]{2}\s+\d{1,2} \d{2}:\d{2}:\d{2})\s`)
	reAccepte  = regexp.MustCompile(`sshd\[\d+\]: Accepted (publickey|password|keyboard-interactive/pam|gssapi-with-mic|hostbased) for (\S{1,64}) from (\S+) port \d+`)
	reEchec    = regexp.MustCompile(`sshd\[\d+\]: Failed (?:password|publickey|none|keyboard-interactive/pam) for (?:invalid user )?\S* ?from (\S+) port \d+`)
	reInvalide = regexp.MustCompile(`sshd\[\d+\]: Invalid user \S* ?from (\S+)(?: port \d+)?`)
	reUtil     = regexp.MustCompile(`^[a-z_][a-z0-9_.-]{0,31}\$?$`)
)

func (l *Lecteur) heure(ligne string) (int64, bool) {
	if x := reISO.FindStringSubmatch(ligne); x != nil {
		if t, err := time.Parse(time.RFC3339Nano, x[1]); err == nil {
			return t.Unix(), true
		}
	}
	if x := reSyslog.FindStringSubmatch(ligne); x != nil {
		loc := l.Fuseau
		if loc == nil {
			loc = time.Local
		}
		n := l.maintenant().In(loc)
		t, err := time.ParseInLocation("2006 Jan 2 15:04:05", fmt.Sprintf("%d %s", n.Year(), strings.Join(strings.Fields(x[1]), " ")), loc)
		if err != nil {
			return 0, false
		}
		if t.After(n.Add(24 * time.Hour)) {
			t = t.AddDate(-1, 0, 0) // journal de l'an passé (décembre lu en janvier)
		}
		return t.Unix(), true
	}
	return 0, false
}

func (l *Lecteur) ssh() SSH {
	s := SSH{Accepted: []Connexion{}}
	for _, j := range []string{"/var/log/auth.log", "/var/log/secure"} {
		b, _, err := lireBorne(l.chemin(j), journalMax)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			s.LogReason = raison(j, err)
			break
		}
		s.LogKnown, s.Log, s.LogReason = true, j, ""
		l.lireJournal(b, &s)
		break
	}
	if !s.LogKnown && s.LogReason == "" {
		s.LogReason = "ni /var/log/auth.log ni /var/log/secure (journal systemd seul : non lu sans commande)"
	}
	l.lireSSHD(&s)
	return s
}

func (l *Lecteur) lireJournal(b []byte, s *SSH) {
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 64<<10), 64<<10)
	sources := map[string]bool{}
	premiere := true
	var acceptees []Connexion
	for sc.Scan() {
		ligne := sc.Text()
		if premiere {
			premiere = false
			if len(b) >= journalMax {
				continue // ligne coupée par la lecture de la fin du fichier
			}
		}
		t, ok := l.heure(ligne)
		if ok && s.WindowFrom == 0 {
			s.WindowFrom = t
		}
		if x := reAccepte.FindStringSubmatch(ligne); x != nil {
			u := x[2]
			if !reUtil.MatchString(u) {
				u = "(nom illisible)"
			}
			acceptees = append(acceptees, Connexion{User: u, Method: x[1], From: Tronquer(x[3]), At: t})
			continue
		}
		if x := reEchec.FindStringSubmatch(ligne); x != nil && !strings.Contains(ligne, "for invalid user") {
			s.Failed++
			sources[Tronquer(x[1])] = true
			continue
		}
		if x := reInvalide.FindStringSubmatch(ligne); x != nil {
			s.Failed++
			sources[Tronquer(x[1])] = true
		}
	}
	s.AcceptedCount, s.FailedSources = len(acceptees), len(sources)
	for i := len(acceptees) - 1; i >= 0 && len(s.Accepted) < connexionMax; i-- {
		s.Accepted = append(s.Accepted, acceptees[i])
	}
}

// lireSSHD : la PREMIÈRE valeur de chaque mot-clé gagne (règle d'OpenSSH), Include traité à sa place ; un bloc Match n'est
// pas lu (ses valeurs ne valent que sous condition).
func (l *Lecteur) lireSSHD(s *SSH) {
	const principal = "/etc/ssh/sshd_config"
	vals := map[string]string{}
	var lire func(chemin string, profondeur int) error
	lire = func(chemin string, profondeur int) error {
		b, _, err := lireBorne(l.chemin(chemin), confMax)
		if err != nil {
			return err
		}
		for _, ligne := range strings.Split(string(b), "\n") {
			ligne = strings.TrimSpace(ligne)
			if ligne == "" || strings.HasPrefix(ligne, "#") {
				continue
			}
			champs := strings.Fields(strings.ReplaceAll(ligne, "=", " "))
			cle := strings.ToLower(champs[0])
			if cle == "match" {
				return nil
			}
			if cle == "include" && profondeur < 4 {
				for _, motif := range champs[1:] {
					if !strings.HasPrefix(motif, "/") {
						motif = "/etc/ssh/" + motif
					}
					corres, _ := filepath.Glob(l.chemin(motif))
					sort.Strings(corres)
					for _, c := range corres {
						rel := c
						if l.Racine != "" && l.Racine != "/" {
							rel = "/" + strings.TrimPrefix(filepath.ToSlash(strings.TrimPrefix(c, filepath.Clean(l.Racine))), "/")
						}
						_ = lire(filepath.ToSlash(rel), profondeur+1)
					}
				}
				continue
			}
			if _, deja := vals[cle]; !deja && len(champs) > 1 {
				vals[cle] = strings.ToLower(champs[1])
			}
		}
		return nil
	}
	if err := lire(principal, 0); err != nil {
		s.ConfigReason = raison(principal, err)
		return
	}
	s.ConfigKnown = true
	valeur := func(cle, defaut string) string {
		if v, ok := vals[cle]; ok {
			return v
		}
		s.Defaults = append(s.Defaults, cle)
		return defaut
	}
	s.PermitRootLogin = valeur("permitrootlogin", "prohibit-password")
	s.PasswordAuth = valeur("passwordauthentication", "yes")
	if v, ok := vals["kbdinteractiveauthentication"]; ok {
		s.KbdInteractive = v
	} else if v, ok := vals["challengeresponseauthentication"]; ok {
		s.KbdInteractive = v
	} else {
		s.KbdInteractive = "yes"
		s.Defaults = append(s.Defaults, "kbdinteractiveauthentication")
	}
}

func (l *Lecteur) parFeu() ParFeu {
	p := ParFeu{Kind: "ufw", Rules: []Regle{}}
	b, _, err := lireBorne(l.chemin("/etc/ufw/ufw.conf"), 16<<10)
	if err != nil {
		p.Reason = raison("/etc/ufw/ufw.conf", err) + " : ufw non installé ? (nftables et iptables ne se lisent pas sans commande)"
		return p
	}
	p.Known = true
	for _, ligne := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(strings.TrimSpace(ligne), "ENABLED="); ok {
			p.Enabled = strings.EqualFold(strings.Trim(v, `"' `), "yes")
		}
	}
	for _, f := range []struct {
		chemin string
		v6     bool
	}{{"/etc/ufw/user.rules", false}, {"/etc/ufw/user6.rules", true}} {
		b, _, err := lireBorne(l.chemin(f.chemin), confMax)
		if err != nil {
			continue
		}
		for _, ligne := range strings.Split(string(b), "\n") {
			reste, ok := strings.CutPrefix(strings.TrimSpace(ligne), "### tuple ###")
			if !ok || len(p.Rules) >= reglesMax {
				continue
			}
			c := strings.Fields(reste)
			if len(c) < 6 {
				continue
			}
			r := Regle{Action: c[0], Proto: c[1], Port: c[2], From: "restreint", IPv6: f.v6, Direction: "in"}
			if c[5] == "0.0.0.0/0" || c[5] == "::/0" || c[5] == "any" {
				r.From = "partout"
			}
			if len(c) > 6 && !strings.Contains(c[6], "=") {
				r.Direction = c[6]
			}
			p.Rules = append(p.Rules, r)
		}
	}
	return p
}
