// Package securecode : SecureCode lot 1, analyse de sécurité des images des services et du code du projet, par
// l'agent, en LECTURE SEULE, avec Trivy lancé dans un conteneur épinglé par empreinte.
//
// Ce qui part au central est un rapport normalisé : identifiants de failles, paquets, versions, gravités, titres
// courts ; pour un secret, seulement le fichier, la ligne et la règle qui l'a reconnu. Les champs de Trivy qui
// portent un extrait du fichier (Match, Code, lignes de contexte, Description) ne sont jamais recopiés : la valeur
// d'un secret ne quitte pas le serveur.
package securecode

import (
	"encoding/json"
	"sort"
	"strconv"
	"strings"
)

// Gravités, de la plus grave à la moins grave (ordre de tri et de troncature).
var Gravites = []string{"CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"}

// MaxOctets : taille maximale du rapport envoyé au central (au-delà : les constats les moins graves sont retirés et
// comptés dans Truncated).
const MaxOctets = 200 << 10

// MaxParCible : constats gardés par liste et par cible, avant même le plafond global.
const MaxParCible = 400

// Faille : une vulnérabilité d'un paquet.
type Faille struct {
	ID        string `json:"id"`
	Package   string `json:"package"`
	Installed string `json:"installed"`
	Fixed     string `json:"fixed,omitempty"`
	Severity  string `json:"severity"`
	Title     string `json:"title,omitempty"`
	URL       string `json:"url,omitempty"`
	In        string `json:"in,omitempty"` // fichier ou système (ex. « alpine 3.20.3 », « requirements.txt »)
}

// Secret : un secret reconnu. JAMAIS sa valeur, ni un extrait de la ligne.
type Secret struct {
	File     string `json:"file"`
	Line     int    `json:"line"`
	Rule     string `json:"rule"`
	Category string `json:"category,omitempty"`
	Severity string `json:"severity"`
	Title    string `json:"title,omitempty"`
}

// Config : une mauvaise configuration (Dockerfile, compose, Kubernetes…), en échec seulement.
type Config struct {
	File     string `json:"file"`
	ID       string `json:"id"`
	Severity string `json:"severity"`
	Title    string `json:"title,omitempty"`
	URL      string `json:"url,omitempty"`
}

// Cible : une image (d'un service) ou un dossier de code analysé.
type Cible struct {
	Kind       string         `json:"kind"` // image | code
	Name       string         `json:"name"` // service, ou dossier
	Ref        string         `json:"ref"`  // image (référence) ou chemin du dossier
	Error      string         `json:"error,omitempty"`
	Counts     map[string]int `json:"counts"` // failles par gravité (avant troncature)
	Secrets    int            `json:"secrets_count"`
	Misconfigs int            `json:"misconfigs_count"`
	Vulns      []Faille       `json:"vulnerabilities"`
	SecretList []Secret       `json:"secrets"`
	ConfigList []Config       `json:"misconfigurations"`
}

// Rapport : ce que l'agent envoie au central (message « security_report »).
type Rapport struct {
	At         int64          `json:"at"`
	DurationMS int64          `json:"duration_ms"`
	Tool       string         `json:"tool"`
	Version    string         `json:"version,omitempty"`
	DB         string         `json:"db_updated_at,omitempty"`
	Scanner    string         `json:"scanner_image"`
	Trigger    string         `json:"trigger"` // schedule | request
	Summary    map[string]int `json:"summary"` // failles par gravité + secrets + misconfigs (toutes cibles, avant troncature)
	Targets    []*Cible       `json:"targets"`
	Truncated  int            `json:"truncated"` // constats retirés pour tenir dans MaxOctets
	Error      string         `json:"error,omitempty"`
	Unreadable int            `json:"unreadable,omitempty"`
}

// sortieTrivy : la partie du JSON de Trivy qui est lue. Les champs qui portent un extrait du contenu (Match, Code,
// Description, CauseMetadata…) ne sont volontairement PAS déclarés : ils ne sont jamais lus, donc jamais recopiés.
type sortieTrivy struct {
	Results []struct {
		Target          string `json:"Target"`
		Class           string `json:"Class"`
		Type            string `json:"Type"`
		Vulnerabilities []struct {
			VulnerabilityID  string `json:"VulnerabilityID"`
			PkgName          string `json:"PkgName"`
			InstalledVersion string `json:"InstalledVersion"`
			FixedVersion     string `json:"FixedVersion"`
			Severity         string `json:"Severity"`
			Title            string `json:"Title"`
			PrimaryURL       string `json:"PrimaryURL"`
		} `json:"Vulnerabilities"`
		Secrets []struct {
			RuleID    string          `json:"RuleID"`
			Category  string          `json:"Category"`
			Severity  string          `json:"Severity"`
			Title     string          `json:"Title"`
			StartLine json.RawMessage `json:"StartLine"`
		} `json:"Secrets"`
		Misconfigurations []struct {
			ID         string `json:"ID"`
			AVDID      string `json:"AVDID"`
			Title      string `json:"Title"`
			Severity   string `json:"Severity"`
			Status     string `json:"Status"`
			PrimaryURL string `json:"PrimaryURL"`
		} `json:"Misconfigurations"`
	} `json:"Results"`
}

func gravite(s string) string {
	s = strings.ToUpper(strings.TrimSpace(s))
	for _, g := range Gravites {
		if s == g {
			return g
		}
	}
	return "UNKNOWN"
}

func rang(g string) int {
	for i, x := range Gravites {
		if g == x {
			return i
		}
	}
	return len(Gravites)
}

// court : texte borné, sans caractères de contrôle.
func court(s string, n int) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, strings.TrimSpace(s))
	if r := []rune(s); len(r) > n {
		return string(r[:n-1]) + "…"
	}
	return s
}

// url : seulement http(s), bornée.
func url(s string) string {
	s = strings.TrimSpace(s)
	if (strings.HasPrefix(s, "https://") || strings.HasPrefix(s, "http://")) && len(s) <= 300 && !strings.ContainsAny(s, " \"<>") {
		return s
	}
	return ""
}

func ligne(r json.RawMessage) int {
	s := strings.Trim(string(r), `"`)
	n, err := strconv.Atoi(s)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

// Normaliser : la sortie JSON de Trivy (image ou fs) → une cible du rapport. `chemin` est retiré du début des noms
// de fichiers (montage /scan).
func Normaliser(kind, name, ref string, data []byte) (*Cible, error) {
	var t sortieTrivy
	if err := json.Unmarshal(data, &t); err != nil {
		return nil, err
	}
	c := &Cible{Kind: kind, Name: court(name, 120), Ref: court(ref, 300), Counts: map[string]int{}}
	vues := map[string]bool{}
	for _, r := range t.Results {
		cible := court(strings.TrimPrefix(r.Target, "/scan/"), 200)
		for _, v := range r.Vulnerabilities {
			cle := v.VulnerabilityID + "\x00" + v.PkgName + "\x00" + v.InstalledVersion + "\x00" + cible
			if v.VulnerabilityID == "" || vues[cle] {
				continue
			}
			vues[cle] = true
			g := gravite(v.Severity)
			c.Counts[g]++
			c.Vulns = append(c.Vulns, Faille{ID: court(v.VulnerabilityID, 64), Package: court(v.PkgName, 120), Installed: court(v.InstalledVersion, 80),
				Fixed: court(v.FixedVersion, 120), Severity: g, Title: court(v.Title, 160), URL: url(v.PrimaryURL), In: cible})
		}
		for _, s := range r.Secrets {
			c.Secrets++
			c.SecretList = append(c.SecretList, Secret{File: cible, Line: ligne(s.StartLine), Rule: court(s.RuleID, 80), Category: court(s.Category, 60),
				Severity: gravite(s.Severity), Title: court(s.Title, 120)})
		}
		for _, m := range r.Misconfigurations {
			if m.Status != "" && m.Status != "FAIL" {
				continue
			}
			id := m.ID
			if id == "" {
				id = m.AVDID
			}
			c.Misconfigs++
			c.ConfigList = append(c.ConfigList, Config{File: cible, ID: court(id, 40), Severity: gravite(m.Severity), Title: court(m.Title, 160), URL: url(m.PrimaryURL)})
		}
	}
	sort.SliceStable(c.Vulns, func(i, j int) bool {
		if a, b := rang(c.Vulns[i].Severity), rang(c.Vulns[j].Severity); a != b {
			return a < b
		}
		return c.Vulns[i].ID < c.Vulns[j].ID
	})
	sort.SliceStable(c.SecretList, func(i, j int) bool { return rang(c.SecretList[i].Severity) < rang(c.SecretList[j].Severity) })
	sort.SliceStable(c.ConfigList, func(i, j int) bool { return rang(c.ConfigList[i].Severity) < rang(c.ConfigList[j].Severity) })
	return c, nil
}

// Resumer : les totaux du rapport (avant troncature).
func (r *Rapport) Resumer() {
	r.Summary = map[string]int{}
	for _, g := range Gravites {
		r.Summary[g] = 0
	}
	r.Summary["secrets"], r.Summary["misconfigs"] = 0, 0
	for _, c := range r.Targets {
		for g, n := range c.Counts {
			r.Summary[g] += n
		}
		r.Summary["secrets"] += c.Secrets
		r.Summary["misconfigs"] += c.Misconfigs
	}
}

func (r *Rapport) taille() int {
	b, _ := json.Marshal(r)
	return len(b)
}

// Plafonner : au plus MaxParCible constats par liste, puis le rapport entier sous `max` octets en retirant d'abord
// les failles les moins graves (puis les configurations, puis les secrets). Ce qui est retiré est compté.
func (r *Rapport) Plafonner(max int) {
	for _, c := range r.Targets {
		if n := len(c.Vulns) - MaxParCible; n > 0 {
			c.Vulns, r.Truncated = c.Vulns[:MaxParCible], r.Truncated+n
		}
		if n := len(c.SecretList) - MaxParCible; n > 0 {
			c.SecretList, r.Truncated = c.SecretList[:MaxParCible], r.Truncated+n
		}
		if n := len(c.ConfigList) - MaxParCible; n > 0 {
			c.ConfigList, r.Truncated = c.ConfigList[:MaxParCible], r.Truncated+n
		}
	}
	for r.taille() > max {
		// La liste dont le dernier constat est le moins grave perd son dernier dixième ; à gravité égale, la plus
		// longue d'abord. Avant, l'égalité tombait toujours sur la première cible (ordre alphabétique) : sa liste se
		// vidait entièrement (api_core à 0 faille affichée sur 158) pendant que les suivantes gardaient tout.
		var pire *Cible
		quoi, pireRang, pireLong := "", -1, -1
		choisir := func(c *Cible, q string, score, n int) {
			if score > pireRang || (score == pireRang && n > pireLong) {
				pire, quoi, pireRang, pireLong = c, q, score, n
			}
		}
		for _, c := range r.Targets {
			if n := len(c.Vulns); n > 0 {
				choisir(c, "v", rang(c.Vulns[n-1].Severity)*10+2, n)
			}
			if n := len(c.ConfigList); n > 0 {
				choisir(c, "c", rang(c.ConfigList[n-1].Severity)*10+1, n)
			}
			if n := len(c.SecretList); n > 0 {
				choisir(c, "s", rang(c.SecretList[n-1].Severity)*10, n)
			}
		}
		if pire == nil {
			return
		}
		coupe := func(n int) int {
			k := n / 10
			if k < 1 {
				k = 1
			}
			return k
		}
		switch quoi {
		case "v":
			k := coupe(len(pire.Vulns))
			pire.Vulns, r.Truncated = pire.Vulns[:len(pire.Vulns)-k], r.Truncated+k
		case "c":
			k := coupe(len(pire.ConfigList))
			pire.ConfigList, r.Truncated = pire.ConfigList[:len(pire.ConfigList)-k], r.Truncated+k
		default:
			k := coupe(len(pire.SecretList))
			pire.SecretList, r.Truncated = pire.SecretList[:len(pire.SecretList)-k], r.Truncated+k
		}
	}
}
