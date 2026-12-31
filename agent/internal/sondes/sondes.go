// Package sondes : l'agent vérifie depuis le serveur, en connexions SORTANTES uniquement, la santé
// des services déclarés dans kantama.yaml et l'échéance des certificats TLS de leurs domaines (lot 5).
//
//   - service avec `health.http` (compose en général) : GET sur cette URL, code attendu `health.expect` (200) ;
//   - service compose avec `health.docker` : l'état de santé Docker de ses conteneurs (docker.go) ;
//   - service « app » en ligne dans un environnement : GET du chemin `deploy.health` À TRAVERS
//     kamal-proxy (127.0.0.1, en-tête Host = premier domaine de l'environnement), c'est-à-dire le
//     chemin que suivent les visiteurs, sans dépendre du réseau Docker ;
//   - domaines de `deploy.hosts` : poignée de main TLS, lecture de l'échéance et de l'émetteur du
//     certificat servi, vérification de la chaîne contre les autorités du système.
//
// Les mesures sont informatives (non signées) : une alerte n'ordonne jamais rien. Le central en tire
// ses alertes (docs/protocole-central-agent.md §9).
package sondes

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"kantama/agent/internal/manifeste"
)

// DelaiDefaut : une sonde qui ne répond pas en 5 s est en échec.
const DelaiDefaut = 5 * time.Second

// Cible : une sonde HTTP à exécuter.
type Cible struct {
	Cle     string // identifiant stable : « health/<service> » (health.http) ou « app/<env>/<service> » (deploy.health)
	Service string
	Env     string // vide pour un service compose (il n'appartient pas à un environnement)
	Kind    string // compose, app
	URL     string // adresse réellement appelée
	Hote    string // en-tête Host (et SNI) quand on passe par le proxy
	Attendu int    // code HTTP attendu
	// SansVerif : appel HTTPS au proxy local, dont le certificat ne vaut que pour le domaine public ;
	// la validité du certificat est l'affaire de la sonde de certificat.
	SansVerif bool
	// Compose (health.docker) : « compose --project-directory … -f … --env-file … » ; la sonde lit l'état de santé
	// Docker des conteneurs du service au lieu d'une URL.
	Compose []string
}

// Mesure : le résultat d'une sonde, tel qu'envoyé au central (message « probes »).
type Mesure struct {
	Key     string `json:"key"`
	Service string `json:"service"`
	Env     string `json:"env"`
	Kind    string `json:"kind"`
	Target  string `json:"target"` // affiché dans la console du propriétaire, jamais sur la page de statut
	OK      bool   `json:"ok"`
	Code    int    `json:"code,omitempty"`
	Latence int64  `json:"latency_ms"`
	Erreur  string `json:"error,omitempty"`
	At      int64  `json:"at"`
}

// Certificat : ce que l'agent relève du certificat servi pour un domaine (message « certificates »).
type Certificat struct {
	Host      string   `json:"host"`
	Service   string   `json:"service"`
	Env       string   `json:"env"`
	TLS       bool     `json:"tls"` // deploy.tls déclaré : un certificat est attendu
	NotBefore int64    `json:"not_before,omitempty"`
	NotAfter  int64    `json:"not_after,omitempty"`
	Issuer    string   `json:"issuer,omitempty"`
	Names     []string `json:"names,omitempty"`
	Valid     bool     `json:"valid"`
	Erreur    string   `json:"error,omitempty"`
	At        int64    `json:"at"`
}

// DomaineCert : un domaine déclaré, à relever.
type DomaineCert struct {
	Host    string
	Service string
	Env     string
	TLS     bool
}

// Cibles construit les sondes HTTP à partir du manifeste. `enLigne(env, service)` dit si une version
// d'un service « app » est en ligne (sinon rien à sonder) ; les ports sont ceux publiés par kamal-proxy.
//
// base : le dossier de kantama.yaml (chemins compose relatifs d'une sonde health.docker).
func Cibles(m *manifeste.Manifeste, base string, enLigne func(env, service string) bool, portHTTP, portHTTPS int) []Cible {
	if portHTTP <= 0 {
		portHTTP = 80
	}
	var c []Cible
	for _, s := range m.Services {
		if s.Health != nil && s.Health.Docker {
			c = append(c, Cible{Cle: "docker/" + s.Name, Service: s.Name, Kind: s.Kind,
				Compose: manifeste.ArgumentsCompose(s.Compose.Absolus(base), s.EnvFile.Absolus(base)...)})
		}
		// health.http : une URL déclarée telle quelle, quel que soit le kind du service.
		if s.Health != nil && s.Health.HTTP != "" {
			c = append(c, Cible{Cle: "health/" + s.Name, Service: s.Name, Kind: s.Kind, URL: s.Health.HTTP, Attendu: attendu(s.Health.Expect)})
		}
		switch {
		case s.Deployable():
			for _, env := range m.Environments {
				if enLigne == nil || !enLigne(env, s.Name) {
					continue
				}
				x := Cible{Cle: "app/" + env + "/" + s.Name, Service: s.Name, Env: env, Kind: "app", Attendu: http.StatusOK}
				if h := s.Deploy.Hosts[env]; len(h) > 0 && !strings.HasPrefix(h[0], "*.") {
					x.Hote = h[0]
				}
				if s.Deploy.TLS && portHTTPS > 0 {
					x.URL, x.SansVerif = fmt.Sprintf("https://127.0.0.1:%d%s", portHTTPS, s.Deploy.Health), true
				} else {
					x.URL = fmt.Sprintf("http://127.0.0.1:%d%s", portHTTP, s.Deploy.Health)
				}
				c = append(c, x)
			}
		}
	}
	return c
}

func attendu(n int) int {
	if n == 0 {
		return http.StatusOK
	}
	return n
}

// Domaines : les domaines déclarés dans deploy.hosts (hors jokers), un par (domaine).
func Domaines(m *manifeste.Manifeste) []DomaineCert {
	vus := map[string]bool{}
	var d []DomaineCert
	for _, s := range m.Services {
		if !s.Deployable() {
			continue
		}
		for _, env := range m.Environments {
			for _, h := range s.Deploy.Hosts[env] {
				if strings.HasPrefix(h, "*.") || vus[h] {
					continue
				}
				vus[h] = true
				d = append(d, DomaineCert{Host: h, Service: s.Name, Env: env, TLS: s.Deploy.TLS})
			}
		}
	}
	sort.Slice(d, func(i, j int) bool { return d[i].Host < d[j].Host })
	return d
}

// Affichable retire d'une URL l'éventuel « utilisateur:mot de passe@ » avant de l'envoyer au central.
func Affichable(brute string) string {
	u, err := url.Parse(brute)
	if err != nil {
		return "(adresse illisible)"
	}
	u.User = nil
	return u.String()
}

// Sonder exécute une sonde : GET, sans suivre les redirections (un 301 vers la page de connexion n'est
// pas un service sain), corps lu sur 64 Kio au plus.
func Sonder(ctx context.Context, c Cible, delai time.Duration) Mesure {
	if delai <= 0 {
		delai = DelaiDefaut
	}
	if len(c.Compose) > 0 {
		return sonderDocker(ctx, c, delai)
	}
	m := Mesure{Key: c.Cle, Service: c.Service, Env: c.Env, Kind: c.Kind, Target: Affichable(c.URL), At: time.Now().Unix()}
	if c.Hote != "" {
		m.Target += " (Host: " + c.Hote + ")"
	}
	ctx, annuler := context.WithTimeout(ctx, delai)
	defer annuler()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.URL, nil)
	if err != nil {
		m.Erreur = "adresse invalide"
		return m
	}
	req.Header.Set("User-Agent", "kantama-agent/sonde")
	if c.Hote != "" {
		req.Host = c.Hote
	}
	tr := &http.Transport{Proxy: nil, DisableKeepAlives: true, TLSHandshakeTimeout: delai, ResponseHeaderTimeout: delai}
	if c.SansVerif {
		tr.TLSClientConfig = &tls.Config{InsecureSkipVerify: true, ServerName: c.Hote} //nolint:gosec // proxy local : voir Cible.SansVerif
	}
	client := &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	debut := time.Now()
	r, err := client.Do(req)
	m.Latence = time.Since(debut).Milliseconds()
	if err != nil {
		m.Erreur = Raison(err)
		return m
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, 64<<10))
	r.Body.Close()
	m.Code = r.StatusCode
	if r.StatusCode != c.Attendu {
		m.Erreur = fmt.Sprintf("code %d (%d attendu)", r.StatusCode, c.Attendu)
		return m
	}
	m.OK = true
	return m
}

// Raison : une erreur réseau en quelques mots, sans adresse (le central n'a pas besoin du détail Go).
func Raison(err error) string {
	var dns *net.DNSError
	var ce x509.CertificateInvalidError
	var ua x509.UnknownAuthorityError
	var hn x509.HostnameError
	switch {
	case errors.Is(err, context.DeadlineExceeded) || os.IsTimeout(err):
		return "délai dépassé"
	case errors.Is(err, syscall.ECONNREFUSED) || strings.Contains(err.Error(), "refused"):
		return "connexion refusée"
	case errors.Is(err, syscall.ECONNRESET) || strings.Contains(err.Error(), "reset by peer") || errors.Is(err, io.EOF) || strings.Contains(err.Error(), "forcibly closed"):
		return "connexion interrompue"
	case errors.As(err, &dns):
		return "nom de domaine introuvable"
	case errors.As(err, &ua):
		return "certificat émis par une autorité inconnue"
	case errors.As(err, &hn):
		return "certificat établi pour un autre domaine"
	case errors.As(err, &ce):
		if ce.Reason == x509.Expired {
			return "certificat expiré ou pas encore valide"
		}
		return "certificat refusé"
	case strings.Contains(err.Error(), "tls"):
		return "échec de la poignée de main TLS"
	}
	return "échec de la connexion"
}

// LireCertificat se connecte à `adresse` (hôte:port) en annonçant `hote` (SNI), relève le certificat
// servi puis vérifie la chaîne contre les autorités du système (`racines` nil) pour ce domaine. Un
// certificat illisible ou invalide est rapporté, jamais une raison de ne rien envoyer.
func LireCertificat(ctx context.Context, d DomaineCert, adresse string, racines *x509.CertPool, delai time.Duration) Certificat {
	if delai <= 0 {
		delai = DelaiDefaut
	}
	c := Certificat{Host: d.Host, Service: d.Service, Env: d.Env, TLS: d.TLS, At: time.Now().Unix()}
	ctx, annuler := context.WithTimeout(ctx, delai)
	defer annuler()
	dial := &tls.Dialer{NetDialer: &net.Dialer{Timeout: delai}, Config: &tls.Config{ServerName: d.Host, InsecureSkipVerify: true}} //nolint:gosec // vérifié juste après, à la main
	conn, err := dial.DialContext(ctx, "tcp", adresse)
	if err != nil {
		c.Erreur = Raison(err)
		return c
	}
	defer conn.Close()
	etat := conn.(*tls.Conn).ConnectionState()
	if len(etat.PeerCertificates) == 0 {
		c.Erreur = "aucun certificat servi"
		return c
	}
	feuille := etat.PeerCertificates[0]
	c.NotBefore, c.NotAfter = feuille.NotBefore.Unix(), feuille.NotAfter.Unix()
	c.Issuer = emetteur(feuille)
	c.Names = feuille.DNSNames
	if len(c.Names) > 20 {
		c.Names = c.Names[:20]
	}
	inter := x509.NewCertPool()
	for _, x := range etat.PeerCertificates[1:] {
		inter.AddCert(x)
	}
	if _, err := feuille.Verify(x509.VerifyOptions{DNSName: d.Host, Roots: racines, Intermediates: inter}); err != nil {
		c.Erreur = Raison(err)
		return c
	}
	c.Valid = true
	return c
}

func emetteur(x *x509.Certificate) string {
	morceaux := []string{}
	if x.Issuer.CommonName != "" {
		morceaux = append(morceaux, x.Issuer.CommonName)
	}
	if len(x.Issuer.Organization) > 0 && x.Issuer.Organization[0] != x.Issuer.CommonName {
		morceaux = append(morceaux, x.Issuer.Organization[0])
	}
	if len(morceaux) == 0 {
		return "(émetteur sans nom)"
	}
	return strings.Join(morceaux, " · ")
}

// ── Boucle de surveillance ───────────────────────────────────────────────────

// Sondeur : exécute toutes les sondes à intervalle régulier et relève les certificats plus rarement.
type Sondeur struct {
	Manifeste *manifeste.Manifeste
	Base      string                         // dossier de kantama.yaml (sondes health.docker)
	EnLigne   func(env, service string) bool // services « app » : version en ligne ? (nil : aucun)
	PortHTTP  int
	PortHTTPS int
	// AdresseTLS : où lire le certificat d'un domaine. Défaut : « domaine:443 », ce que voient les
	// visiteurs (CDN compris). L'option --certificats local lit celui que sert kamal-proxy sur ce serveur.
	AdresseTLS  func(hote string) string
	Racines     *x509.CertPool // nil : autorités du système
	Intervalle  time.Duration  // sondes HTTP (défaut 30 s)
	IntervalleC time.Duration  // certificats (défaut 6 h)
	Delai       time.Duration  // par sonde (défaut 5 s)
	Envoyer     func(map[string]any)
}

// Passe exécute une fois toutes les sondes HTTP (en parallèle, 8 à la fois) et renvoie les mesures.
func (s *Sondeur) Passe(ctx context.Context) []Mesure {
	cibles := Cibles(s.Manifeste, s.Base, s.EnLigne, s.PortHTTP, s.PortHTTPS)
	mesures := make([]Mesure, len(cibles))
	var wg sync.WaitGroup
	jetons := make(chan struct{}, 8)
	// Sondes health.docker : regroupées par projet compose (mêmes arguments), un seul appel par groupe.
	groupes := map[string][]int{}
	var ordre []string
	for i, c := range cibles {
		if len(c.Compose) == 0 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				jetons <- struct{}{}
				defer func() { <-jetons }()
				mesures[i] = Sonder(ctx, c, s.Delai)
			}()
			continue
		}
		cle := strings.Join(c.Compose, "\x00")
		if _, vu := groupes[cle]; !vu {
			ordre = append(ordre, cle)
		}
		groupes[cle] = append(groupes[cle], i)
	}
	for _, cle := range ordre {
		indices := groupes[cle]
		wg.Add(1)
		go func() {
			defer wg.Done()
			jetons <- struct{}{}
			defer func() { <-jetons }()
			groupe := make([]Cible, len(indices))
			for k, i := range indices {
				groupe[k] = cibles[i]
			}
			delai := s.Delai
			if delai <= 0 {
				delai = DelaiDefaut
			}
			for k, m := range sonderDockerGroupe(ctx, groupe, delai) {
				mesures[indices[k]] = m
			}
		}()
	}
	wg.Wait()
	return mesures
}

// Certificats relève une fois les certificats de tous les domaines déclarés.
func (s *Sondeur) Certificats(ctx context.Context) []Certificat {
	adresse := s.AdresseTLS
	if adresse == nil {
		adresse = func(h string) string { return net.JoinHostPort(h, "443") }
	}
	var out []Certificat
	for _, d := range Domaines(s.Manifeste) {
		out = append(out, LireCertificat(ctx, d, adresse(d.Host), s.Racines, s.Delai))
	}
	return out
}

// Tourner : sondes tout de suite puis à chaque intervalle ; certificats tout de suite puis toutes les
// `IntervalleC`. Rien n'est envoyé s'il n'y a rien à sonder.
func (s *Sondeur) Tourner(ctx context.Context) {
	iv, ivc := s.Intervalle, s.IntervalleC
	if iv <= 0 {
		iv = 30 * time.Second
	}
	if ivc <= 0 {
		ivc = 6 * time.Hour
	}
	prochainC := time.Time{}
	t := time.NewTicker(iv)
	defer t.Stop()
	for {
		if m := s.Passe(ctx); len(m) > 0 && ctx.Err() == nil {
			s.Envoyer(map[string]any{"type": "probes", "at": time.Now().Unix(), "interval": int(iv / time.Second), "results": m})
		}
		if time.Now().After(prochainC) {
			prochainC = time.Now().Add(ivc)
			if c := s.Certificats(ctx); len(c) > 0 && ctx.Err() == nil {
				s.Envoyer(map[string]any{"type": "certificates", "at": time.Now().Unix(), "certificates": c})
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// AdresseLocale : lire le certificat servi par kamal-proxy sur ce serveur (port HTTPS publié).
func AdresseLocale(portHTTPS int) func(string) string {
	return func(string) string { return net.JoinHostPort("127.0.0.1", strconv.Itoa(portHTTPS)) }
}
