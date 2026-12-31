package manifeste

import (
	"math"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Lot N2 (docs/protocole-central-agent.md §54) : branchements à la pile de suivi EXISTANTE du serveur
// (Prometheus, Loki, GlitchTip, Uptime Kuma, Umami). L'agent les interroge LOCALEMENT et n'envoie au central que
// des résultats bornés (et masqués pour les journaux) : aucun port n'est ouvert, aucune requête ne vient du central.
//
//	observability:
//	  - name: prometheus
//	    kind: prometheus
//	    url: http://suivi_prometheus:9090        # boucle locale, réseau privé ou nom de conteneur ; jamais public
//	    every: 1m                                # défaut 1m (30s à 1h)
//	    queries:                                 # SEULES ces requêtes partent (la console n'en envoie jamais)
//	      - {id: erreurs_5xx, label: Erreurs 5xx, promql: 'sum(rate(nginx_http_requests_total{status=~"5.."}[5m]))', unit: r/s, warn: 0.5, critical: 2}
//	  - {name: loki, kind: loki, url: http://suivi_loki:3100, streams: ['{compose_project="kaloum-shop"}']}
//	  - {name: glitchtip, kind: glitchtip, url: http://suivi_glitchtip:8000, token: GLITCHTIP_TOKEN, organization: kaloum-shop}
//	  - {name: kuma, kind: uptime_kuma, url: http://suivi_kuma:3001, status_page: kaloum-shop}
//	  - {name: umami, kind: umami, url: http://suivi_umami:3000, token: UMAMI_TOKEN, website: 3f1c…-uuid}
//
// Le jeton (GlitchTip, Umami, ou un Prometheus protégé) n'est jamais écrit ici : seul le NOM de la variable l'est ; sa
// valeur passe par les variables chiffrées de bout en bout (cible = le nom de la source, dans son `env`).

// Genres de sources (liste fermée).
const (
	SuiviPrometheus = "prometheus"
	SuiviLoki       = "loki"
	SuiviGlitchTip  = "glitchtip"
	SuiviKuma       = "uptime_kuma"
	SuiviUmami      = "umami"
	// KindSuivi : genre d'une cible de variables qui porte le jeton d'une source de suivi.
	KindSuivi = "observability"
)

// GenresSuivi : la liste fermée, dans l'ordre d'affichage.
var GenresSuivi = []string{SuiviPrometheus, SuiviLoki, SuiviGlitchTip, SuiviKuma, SuiviUmami}

const (
	sourcesSuiviMax  = 10
	requetesPromMax  = 20
	fluxLokiMax      = 10
	suiviDefaut      = time.Minute
	MaxPromQL        = 1000
	MaxSelecteurLoki = 300
)

var (
	reIDRequete     = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,47}$`)
	reHoteConteneur = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$`)
	reSlug          = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
	reUUID          = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// RequetePromQL : une requête déclarée, ses seuils facultatifs (« below » : alerte SOUS les seuils, ex. disponibilité).
type RequetePromQL struct {
	ID       string   `yaml:"id" json:"id"`
	Label    string   `yaml:"label" json:"label"`
	PromQL   string   `yaml:"promql" json:"promql"`
	Unit     string   `yaml:"unit" json:"unit,omitempty"`
	Warn     *float64 `yaml:"warn" json:"warn,omitempty"`
	Critical *float64 `yaml:"critical" json:"critical,omitempty"`
	Below    bool     `yaml:"below" json:"below,omitempty"`
}

// SourceSuivi : un service de suivi lu par l'agent.
type SourceSuivi struct {
	Name  string `yaml:"name"`
	Label string `yaml:"label"`
	Kind  string `yaml:"kind"`
	URL   string `yaml:"url"`
	Env   string `yaml:"env"`   // environnement où vit son jeton (défaut : le premier)
	Token string `yaml:"token"` // NOM de la variable du jeton (GlitchTip, Umami ; facultatif ailleurs)
	Every string `yaml:"every"`
	// Prometheus
	Queries []*RequetePromQL `yaml:"queries"`
	// Loki : sélecteurs de flux permis (la console choisit l'un d'eux et un texte, jamais une requête LogQL libre)
	Streams []string `yaml:"streams"`
	// GlitchTip
	Organization string `yaml:"organization"`
	Project      string `yaml:"project"`
	// Uptime Kuma : page de statut (API publique de la page : moniteurs, battements, disponibilité sur 24 h)
	StatusPage string `yaml:"status_page"`
	// Umami
	Website string `yaml:"website"`

	every time.Duration
}

// Intervalle : lecture périodique (Loki : jamais, il ne se lit qu'à la demande).
func (s *SourceSuivi) Intervalle() time.Duration { return s.every }

// HoteLocal dit si un hôte d'URL de suivi est permis : adresse IP de boucle locale, privée ou de lien local, « localhost »,
// ou nom de conteneur Docker (un seul segment, sans point). Jamais un nom de domaine ni une adresse publique.
func HoteLocal(h string) bool {
	if h == "" {
		return false
	}
	if a, err := netip.ParseAddr(strings.Trim(h, "[]")); err == nil {
		return AdresseLocale(net.IP(a.AsSlice()))
	}
	return strings.EqualFold(h, "localhost") || reHoteConteneur.MatchString(h)
}

// AdresseLocale : boucle locale, réseau privé (RFC 1918, ULA) ou lien local. Revérifiée à chaque connexion de l'agent.
func AdresseLocale(ip net.IP) bool {
	return ip != nil && (ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast())
}

func seuilFini(x *float64) bool { return x == nil || !math.IsNaN(*x) && !math.IsInf(*x, 0) }

func (s *SourceSuivi) valider(m *Manifeste, cibles map[string]bool) error {
	if !reNomConnecteur.MatchString(s.Name) {
		return echec("observability : nom %q (minuscules, chiffres, - et _)", s.Name)
	}
	if cibles[s.Name] {
		return echec("observability %q : nom déjà pris par un service, un connecteur ou une autre source", s.Name)
	}
	cibles[s.Name] = true
	if len(s.Label) > 80 {
		return echec("observability %q : label de 80 caractères au plus", s.Name)
	}
	if !slices.Contains(GenresSuivi, s.Kind) {
		return echec("observability %q : kind %q inconnu (prometheus, loki, glitchtip, uptime_kuma, umami)", s.Name, s.Kind)
	}
	u, err := url.Parse(s.URL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil || u.RawQuery != "" || u.Fragment != "" || len(s.URL) > 200 {
		return echec("observability %q : url http(s) sans identifiants ni paramètres attendue", s.Name)
	}
	if !HoteLocal(u.Hostname()) {
		return echec("observability %q : %q n'est pas une adresse locale (boucle locale, réseau privé ou nom de conteneur) : l'agent ne lit jamais une adresse publique", s.Name, u.Hostname())
	}
	if s.Env == "" {
		s.Env = m.Environments[0]
	}
	if !slices.Contains(m.Environments, s.Env) {
		return echec("observability %q : environnement %q non déclaré", s.Name, s.Env)
	}
	if s.Token != "" && !reNomVariable.MatchString(s.Token) {
		return echec("observability %q : token est le NOM d'une variable (jamais sa valeur)", s.Name)
	}
	if (s.Kind == SuiviGlitchTip || s.Kind == SuiviUmami) && s.Token == "" {
		return echec("observability %q : %s exige un jeton (token: NOM_DE_LA_VARIABLE)", s.Name, s.Kind)
	}
	if s.every, err = duree(s.Every, suiviDefaut, 30*time.Second, time.Hour, "observability."+s.Name+".every"); err != nil {
		return err
	}
	if s.Kind == SuiviLoki {
		s.every = 0
	}
	// Chaque genre n'accepte que SES champs (décodage strict : un champ d'un autre genre est une erreur).
	autres := map[string]bool{
		"queries":      len(s.Queries) > 0,
		"streams":      len(s.Streams) > 0,
		"organization": s.Organization != "",
		"project":      s.Project != "",
		"status_page":  s.StatusPage != "",
		"website":      s.Website != "",
	}
	permis := map[string][]string{
		SuiviPrometheus: {"queries"}, SuiviLoki: {"streams"}, SuiviGlitchTip: {"organization", "project"},
		SuiviKuma: {"status_page"}, SuiviUmami: {"website"},
	}[s.Kind]
	for champ, present := range autres {
		if present && !slices.Contains(permis, champ) {
			return echec("observability %q : %s ne s'applique pas à %s", s.Name, champ, s.Kind)
		}
	}
	switch s.Kind {
	case SuiviPrometheus:
		if len(s.Queries) == 0 || len(s.Queries) > requetesPromMax {
			return echec("observability %q : de 1 à %d requêtes (queries)", s.Name, requetesPromMax)
		}
		ids := map[string]bool{}
		for _, q := range s.Queries {
			if q == nil || !reIDRequete.MatchString(q.ID) || ids[q.ID] {
				return echec("observability %q : requête sans id valide ou en double", s.Name)
			}
			ids[q.ID] = true
			if q.Label == "" || len(q.Label) > 80 || len(q.Unit) > 12 {
				return echec("observability %q : requête %q, label (80) et unit (12) bornés", s.Name, q.ID)
			}
			if strings.TrimSpace(q.PromQL) == "" || len(q.PromQL) > MaxPromQL || strings.ContainsAny(q.PromQL, "\x00") {
				return echec("observability %q : requête %q, promql de 1 à %d caractères", s.Name, q.ID, MaxPromQL)
			}
			if !seuilFini(q.Warn) || !seuilFini(q.Critical) {
				return echec("observability %q : requête %q, seuils numériques attendus", s.Name, q.ID)
			}
			if q.Warn != nil && q.Critical != nil && (!q.Below && *q.Critical < *q.Warn || q.Below && *q.Critical > *q.Warn) {
				return echec("observability %q : requête %q, critical doit être au-delà de warn", s.Name, q.ID)
			}
		}
	case SuiviLoki:
		if len(s.Streams) == 0 || len(s.Streams) > fluxLokiMax {
			return echec("observability %q : de 1 à %d sélecteurs de flux (streams)", s.Name, fluxLokiMax)
		}
		for _, f := range s.Streams {
			if len(f) > MaxSelecteurLoki || !SelecteurLoki(f) {
				return echec("observability %q : sélecteur %q attendu de la forme {etiquette=\"valeur\"}", s.Name, f)
			}
		}
	case SuiviGlitchTip:
		if !reSlug.MatchString(s.Organization) || s.Project != "" && !reSlug.MatchString(s.Project) {
			return echec("observability %q : organization (et project) : identifiants GlitchTip", s.Name)
		}
	case SuiviKuma:
		if !reSlug.MatchString(s.StatusPage) {
			return echec("observability %q : status_page : identifiant de la page de statut Uptime Kuma", s.Name)
		}
	case SuiviUmami:
		if !reUUID.MatchString(s.Website) {
			return echec("observability %q : website : identifiant (UUID) du site dans Umami", s.Name)
		}
	}
	return nil
}

// validerSuivi : après les services et les connecteurs (les noms des cibles de variables sont uniques ensemble).
func (m *Manifeste) validerSuivi() error {
	if len(m.Observability) > sourcesSuiviMax {
		return echec("au plus %d sources de suivi (observability)", sourcesSuiviMax)
	}
	cibles := map[string]bool{}
	for _, s := range m.Services {
		cibles[s.Name] = true
	}
	for _, c := range m.Connectors {
		cibles[c.Name] = true
	}
	for _, s := range m.Observability {
		if s == nil {
			return echec("source de suivi vide")
		}
		if err := s.valider(m, cibles); err != nil {
			return err
		}
	}
	return nil
}

// SelecteurLoki : un sélecteur de flux seul, « {a="b", c=~"d|e"} » : l'accolade ouvrante au début, la fermante à la fin
// et nulle part ailleurs hors des guillemets, aucune barre verticale hors des guillemets (pas de pipeline LogQL : « |= »,
// « | json »…), aucun retour à la ligne. Une barre verticale DANS une valeur entre guillemets (alternative d'une expression
// régulière) est permise.
func SelecteurLoki(f string) bool {
	if !strings.HasPrefix(f, "{") || !strings.HasSuffix(f, "}") || strings.ContainsAny(f, "\x00\n\r`") {
		return false
	}
	dedans, echappe := false, false
	for i, r := range f {
		switch {
		case echappe:
			echappe = false
		case dedans && r == '\\':
			echappe = true
		case r == '"':
			dedans = !dedans
		case !dedans && (r == '|' || (r == '{' && i > 0) || (r == '}' && i < len(f)-1)):
			return false
		}
	}
	return !dedans
}

// SourceSuiviNommee : la source de suivi de ce nom, ou nil.
func (m *Manifeste) SourceSuiviNommee(nom string) *SourceSuivi {
	for _, s := range m.Observability {
		if s.Name == nom {
			return s
		}
	}
	return nil
}
