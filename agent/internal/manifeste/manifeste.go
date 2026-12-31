// Package manifeste lit et valide le fichier kantama.yaml d'un projet.
//
// Le manifeste déclare ce que la console peut faire sur ce projet : ses
// environnements, ses services et ses actions métier. C'est la liste fermée de
// l'agent : une action absente du manifeste (ou du socle) est refusée.
package manifeste

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

// Niveaux de validation d'une action.
const (
	Single = "single" // une passkey
	Double = "double" // deux passkeys distinctes
)

// Types de paramètres.
const (
	TypeString = "string"
	TypeInt    = "int"
	TypeBool   = "bool"
	TypeChoice = "choice"
)

const (
	longueurMaxDefaut = 256
	delaiDefaut       = 60 * time.Second
	delaiMax          = 30 * time.Minute
	prefixeSocle      = "core."
)

var (
	reProjet  = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,62}$`)
	reEnv     = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	reService = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,62}$`)
	reAction  = regexp.MustCompile(`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`)
	reParam   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)
	reGabarit = regexp.MustCompile(`^\{([a-z][a-z0-9_]{0,31})\}$`)
)

// ErrManifeste signale un manifeste invalide.
var ErrManifeste = errors.New("kantama.yaml invalide")

// ErrParams signale des paramètres d'ordre invalides.
var ErrParams = errors.New("paramètres invalides")

// Manifeste est le contenu de kantama.yaml.
type Manifeste struct {
	Version      int       `yaml:"version"`
	Project      Projet    `yaml:"project"`
	Environments []string  `yaml:"environments"`
	Services     []Service `yaml:"services"`
	Actions      []*Action `yaml:"actions"`
	Backups      []*Backup `yaml:"backups"` // sauvegardes (lot 5)
	Jobs         []*Job    `yaml:"jobs"`    // tâches planifiées signalées par l'application (lot 5)
	// Connectors (lot 6) : plateformes (Vercel, Cloudflare, Supabase, EAS, GitHub) lues et pilotées par
	// l'agent, avec un jeton chiffré de bout en bout.
	Connectors []*Connector `yaml:"connectors"`
	// Procedures (lot J) : suites d'actions de la liste fermée, signées en un seul ordre (core.procedure.run).
	Procedures []*Procedure `yaml:"procedures"`
	// Drift (lot K) : réglages de la surveillance de la dérive (outil local d'analyse des vulnérabilités, facultatif).
	Drift *Derive `yaml:"drift"`
	// Source (déploiement compose) : où est le code d'un projet compose et ce qui suit un déploiement ; les services
	// qui se reconstruisent portent `build: true`. Déployer est l'ordre signé core.compose.deploy.
	Source *Source `yaml:"source"`
	// Observability (lot N2) : pile de suivi du serveur (Prometheus, Loki, GlitchTip, Uptime Kuma, Umami), lue localement
	// par l'agent ; adresses locales seulement, requêtes PromQL déclarées seulement.
	Observability []*SourceSuivi `yaml:"observability"`
	// Switches (lot N3) : interrupteurs signés (maintenance, coupure d'une fonction), lus par l'agent, basculés par
	// l'ordre signé core.switch.set.
	Switches []*Interrupteur `yaml:"switches"`
	// Databases (lot N6) : bases PostgreSQL lues par l'agent en lecture seule (transaction READ ONLY, bornes, masquage).
	Databases []*Base `yaml:"databases"`
	// ConfigFiles (lot N8) : fichiers de configuration lus (masqués) par l'agent et modifiés par l'ordre signé
	// core.config.apply (contenu joint, testé, rechargé, ancien contenu remis en cas d'échec).
	ConfigFiles []*FichierConfig `yaml:"config_files"`
	// DNS (lot N10) : enregistrements DNS attendus, résolus par l'agent depuis le serveur et comparés à l'attente déclarée.
	DNS *DNSAttendus `yaml:"dns"`
	// Security (SecureCode, lot 1) : analyse des images et du code du projet par l'agent (Trivy en conteneur, lecture seule).
	Security *Securite `yaml:"security"`
	// Assistant (diagnostic, lot 1) : explication d'un échec, d'une alerte ou d'une dérive par l'API Claude, avec la
	// clé du projet (variable Kantama). N'exécute rien.
	Assistant *Assistant `yaml:"assistant"`
	// Offsite : destinations des copies hors site des sauvegardes (stockage S3), rechiffrées pour une clé de secours.
	Offsite []*HorsSite `yaml:"offsite"`
}

// Projet identifie le projet.
type Projet struct {
	Name  string `yaml:"name"`
	Label string `yaml:"label"`
}

// Service est un service exécuté sur le serveur de l'agent.
//
//   - kind « compose » : service existant, piloté par son docker-compose (actions métier) ;
//   - kind « app » : service construit et déployé par l'agent (lot 3), décrit par `deploy`.
type Service struct {
	Name string `yaml:"name"`
	Kind string `yaml:"kind"`
	// Compose : le ou les fichiers compose du service, dans l'ordre d'empilement (`-f a -f b`). Une chaîne
	// (un seul fichier) ou une liste de 1 à 8 chemins ; jamais changé par un ordre.
	Compose FichiersCompose `yaml:"compose"`
	// EnvFile (kind « compose ») : le ou les fichiers de variables passés à Docker Compose (`--env-file`),
	// dans l'ordre, pour l'interpolation des fichiers compose — comme `docker compose --env-file .env.prod`
	// en production. Même forme que compose (chaîne ou liste) ; jamais changé par un ordre ; jamais lu par
	// l'agent (seul Docker Compose l'ouvre). Sans lui, des variables « obligatoires » font échouer la commande.
	EnvFile FichiersCompose `yaml:"env_file"`
	Health  *Health         `yaml:"health"`
	Deploy  *Deploy         `yaml:"deploy"`
	// Build (kind « compose », déploiement compose) : le service se reconstruit au déploiement
	// (`docker compose up -d --build --no-deps <services>`). Exige le bloc source du projet.
	Build bool `yaml:"build"`
	// Scale (lot N7, kind « compose ») : bornes du nombre de conteneurs permis pour core.service.scale. Absent : le service ne
	// se met pas à l'échelle.
	Scale *Echelle `yaml:"scale"`
}

// Echelle (lot N7) : nombre de conteneurs permis, de min à max (0 à 20).
type Echelle struct {
	Min int `yaml:"min"`
	Max int `yaml:"max"`
}

// Deploy décrit comment l'agent construit et met en ligne un service « app » :
// le code vient du dépôt Git, l'image est construite SUR le serveur (BuildKit),
// le trafic bascule par kamal-proxy une fois le contrôle de santé passé.
type Deploy struct {
	Repo       string              `yaml:"repo"`       // URL Git (ssh, https) ou chemin local
	Branch     string              `yaml:"branch"`     // seuls les commits de cette branche sont déployables
	Context    string              `yaml:"context"`    // dossier de build, relatif au dépôt (défaut « . »)
	Dockerfile string              `yaml:"dockerfile"` // relatif au dossier de build (défaut « Dockerfile »)
	Port       int                 `yaml:"port"`       // port écouté par le conteneur
	Health     string              `yaml:"health"`     // chemin du contrôle de santé (défaut « /up »)
	Hosts      map[string][]string `yaml:"hosts"`      // domaines servis, par environnement
	TLS        bool                `yaml:"tls"`        // certificat Let's Encrypt automatique
	EnvFile    string              `yaml:"env_file"`   // fichier de variables sur le serveur (facultatif)
	Previews   *Previews           `yaml:"previews"`   // prévisualisations par branche (lot 3b, facultatif)
}

// Deployable indique un service construit et déployé par l'agent.
func (s Service) Deployable() bool { return s.Kind == "app" && s.Deploy != nil }

// Health décrit la sonde de santé d'un service : une URL (http, expect), ou l'état de santé Docker du conteneur
// d'un service compose (docker: true), pour une API qu'aucun frontal n'expose.
type Health struct {
	HTTP   string `yaml:"http"`
	Expect int    `yaml:"expect"`
	Docker bool   `yaml:"docker"`
}

// Action est une action métier déclarée par le projet.
type Action struct {
	ID           string   `yaml:"id"`
	Label        string   `yaml:"label"`
	Description  string   `yaml:"description"`
	Level        string   `yaml:"level"`
	Environments []string `yaml:"environments"` // vide = tous
	Params       []*Param `yaml:"params"`
	Run          *Run     `yaml:"run"`
	// Irreversible (écrans fidèles) : l'effet ne se défait pas (fonds versés…). Affiché dans la console
	// et dans la relecture ; ne change ni le niveau de signature ni la vérification de l'agent.
	Irreversible bool `yaml:"irreversible"`
	// Signers (équipe, lot B) : nombre de MEMBRES distincts qui doivent signer, partout (« signers: 2 »)
	// ou par environnement (« signers: {production: 2} »). Absent : 1. S'ajoute au niveau (level), qui
	// compte des passkeys distinctes, quel que soit leur membre.
	Signers Signataires `yaml:"signers"`

	// Levels : niveau propre à certains environnements (actions du socle seulement, jamais lu dans
	// kantama.yaml). Lot 5 : core.secrets.apply exige deux appareils en production.
	Levels map[string]string `yaml:"-"`

	// controle : vérification croisée des paramètres (actions du socle seulement), appelée
	// après la validation de chacun. Un refus ici donne un reçu « refused » : rien n'est exécuté.
	controle func(map[string]string) error
}

// Param est un paramètre typé d'action.
type Param struct {
	Name      string   `yaml:"name"`
	Label     string   `yaml:"label"`
	Type      string   `yaml:"type"`
	Required  bool     `yaml:"required"`
	Pattern   string   `yaml:"pattern"`
	Min       *int64   `yaml:"min"`
	Max       *int64   `yaml:"max"`
	MaxLength int      `yaml:"max_length"`
	Choices   []string `yaml:"choices"`
	// Unusual (écrans fidèles, D83) : garde « montant inhabituel » d'un entier. Au-delà, l'ordre
	// signé doit porter la vérification humaine (champ « verified ») ou l'agent le refuse.
	Unusual *Unusual `yaml:"unusual"`

	motif *regexp.Regexp
}

// Unusual : seuil fixe (above) et/ou multiple de la moyenne des exécutions réussies des 30 derniers
// jours (times_average, à partir de 3 valeurs connues de l'agent). Unit : unité affichée (« GNF »).
type Unusual struct {
	Above        *int64  `yaml:"above"`
	TimesAverage float64 `yaml:"times_average"`
	Unit         string  `yaml:"unit"`
}

// Run décrit l'exécution : une commande en argv dans un service, jamais un shell.
type Run struct {
	Service string   `yaml:"service"`
	Command []string `yaml:"command"`
	Timeout string   `yaml:"timeout"`

	delai time.Duration
}

// Delai renvoie le délai maximal d'exécution.
func (r *Run) Delai() time.Duration { return r.delai }

// Charger lit et valide un fichier kantama.yaml.
func Charger(chemin string) (*Manifeste, error) {
	data, err := os.ReadFile(chemin)
	if err != nil {
		return nil, err
	}
	return Analyser(data)
}

// Analyser valide un kantama.yaml en mémoire. Les clés inconnues sont refusées.
func Analyser(data []byte) (*Manifeste, error) {
	dec := yaml.NewDecoder(bytes.NewReader(data))
	dec.KnownFields(true)
	var m Manifeste
	if err := dec.Decode(&m); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrManifeste, err)
	}
	if err := m.valider(); err != nil {
		return nil, err
	}
	return &m, nil
}

func echec(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrManifeste, fmt.Sprintf(format, a...))
}

func (m *Manifeste) valider() error {
	if m.Version != 1 {
		return echec("version %d non prise en charge (attendu : 1)", m.Version)
	}
	if !reProjet.MatchString(m.Project.Name) {
		return echec("project.name %q : minuscules, chiffres et tirets", m.Project.Name)
	}
	if len(m.Environments) == 0 {
		return echec("au moins un environnement")
	}
	for i, e := range m.Environments {
		if !reEnv.MatchString(e) {
			return echec("environnement %q invalide", e)
		}
		if slices.Contains(m.Environments[:i], e) {
			return echec("environnement %q en double", e)
		}
	}
	services := map[string]bool{}
	for _, s := range m.Services {
		if !reService.MatchString(s.Name) {
			return echec("service %q invalide", s.Name)
		}
		if services[s.Name] {
			return echec("service %q en double", s.Name)
		}
		services[s.Name] = true
		switch s.Kind {
		case "compose":
			if err := s.Compose.valider(s.Name); err != nil {
				return err
			}
			if err := s.EnvFile.validerCle(s.Name, "env_file"); err != nil {
				return err
			}
			if len(s.EnvFile) > 0 && len(s.Compose) == 0 {
				return echec("service %q : env_file sans fichier compose", s.Name)
			}
			if s.Deploy != nil {
				return echec("service %q : deploy est réservé au kind « app »", s.Name)
			}
		case "app":
			if len(s.EnvFile) > 0 {
				return echec("service %q : env_file de service est réservé au kind « compose » (app : deploy.env_file)", s.Name)
			}
			if s.Deploy == nil {
				return echec("service %q : kind « app » sans bloc deploy", s.Name)
			}
			if err := s.Deploy.valider(s.Name, m.Environments); err != nil {
				return err
			}
		default:
			return echec("service %q : kind %q non pris en charge (compose, app)", s.Name, s.Kind)
		}
		if s.Build && (s.Kind != "compose" || len(s.Compose) == 0) {
			return echec("service %q : build est réservé à un service compose qui déclare ses fichiers compose", s.Name)
		}
		if h := s.Health; h != nil && h.Docker {
			switch {
			case s.Kind != "compose" || len(s.Compose) == 0:
				return echec("service %q : health.docker est réservé à un service compose qui déclare ses fichiers compose", s.Name)
			case h.HTTP != "" || h.Expect != 0:
				return echec("service %q : health.docker ou health.http, pas les deux", s.Name)
			}
		} else if h != nil {
			if !strings.HasPrefix(h.HTTP, "http://") && !strings.HasPrefix(h.HTTP, "https://") {
				return echec("service %q : health.http doit être une URL http(s) (ou health.docker: true)", s.Name)
			}
			if h.Expect != 0 && (h.Expect < 100 || h.Expect > 599) {
				return echec("service %q : health.expect doit être un code HTTP (100 à 599)", s.Name)
			}
		}
	}
	sauvegardes := map[string]bool{}
	for _, b := range m.Backups {
		if b == nil {
			return echec("sauvegarde vide")
		}
		if err := b.valider(m, sauvegardes); err != nil {
			return err
		}
	}
	if len(m.Jobs) > tachesMax {
		return echec("au plus %d tâches planifiées", tachesMax)
	}
	taches := map[string]bool{}
	for _, j := range m.Jobs {
		if j == nil {
			return echec("tâche vide")
		}
		if err := j.valider(m.Environments, taches); err != nil {
			return err
		}
	}
	for i := range m.Services {
		if err := m.Services[i].validerEchelle(); err != nil {
			return err
		}
	}
	if len(m.Connectors) > connecteursMax {
		return echec("au plus %d connecteurs", connecteursMax)
	}
	connecteurs := map[string]bool{}
	for _, c := range m.Connectors {
		if c == nil {
			return echec("connecteur vide")
		}
		if err := c.valider(m, services, connecteurs); err != nil {
			return err
		}
	}
	ids := map[string]bool{}
	for _, a := range m.Actions {
		if a == nil {
			return echec("action vide")
		}
		if err := a.valider(m, services); err != nil {
			return err
		}
		if ids[a.ID] {
			return echec("action %q en double", a.ID)
		}
		ids[a.ID] = true
	}
	if err := m.Drift.valider(); err != nil {
		return err
	}
	if err := m.Security.valider(); err != nil {
		return err
	}
	if err := m.validerAssistant(); err != nil {
		return err
	}
	if err := m.validerHorsSite(); err != nil {
		return err
	}
	// Lot N6 : bases lisibles en lecture seule (service compose postgres).
	if err := m.validerBases(services); err != nil {
		return err
	}
	// Lot N10 : enregistrements DNS attendus.
	if err := m.DNS.valider(); err != nil {
		return err
	}
	// Lot N8 : fichiers de configuration (test et rechargement dans des services déclarés).
	if err := m.validerFichiers(services); err != nil {
		return err
	}
	// Lot N3 : interrupteurs (leurs actions on/off sont des actions déclarées).
	if err := m.validerInterrupteurs(services); err != nil {
		return err
	}
	// Lot N2 : sources de suivi (leurs noms sont des cibles de variables, comme les services et les connecteurs).
	if err := m.validerSuivi(); err != nil {
		return err
	}
	// Déploiement compose : après les actions (les gestes après déploiement en sont).
	if err := m.validerSource(); err != nil {
		return err
	}
	// Lot J : les procédures se contrôlent contre la liste fermée complète (socle et actions déclarées).
	if err := m.validerProcedures(); err != nil {
		return err
	}
	// Déploiement préparé à partir de Git : cite un connecteur et une procédure.
	return m.validerWatch()
}

func (a *Action) valider(m *Manifeste, services map[string]bool) error {
	if !reAction.MatchString(a.ID) || len(a.ID) > 64 {
		return echec("action %q : identifiant attendu du type « domaine.verbe »", a.ID)
	}
	if strings.HasPrefix(a.ID, prefixeSocle) {
		return echec("action %q : l'espace « core. » est réservé au socle", a.ID)
	}
	if strings.TrimSpace(a.Label) == "" {
		return echec("action %q : label obligatoire", a.ID)
	}
	if a.Level != Single && a.Level != Double {
		return echec("action %q : level doit valoir single ou double", a.ID)
	}
	for _, e := range a.Environments {
		if !slices.Contains(m.Environments, e) {
			return echec("action %q : environnement %q inconnu", a.ID, e)
		}
	}
	if err := a.Signers.valider(a.ID, m.Environments); err != nil {
		return err
	}
	if err := validerParams(a.ID, a.Params); err != nil {
		return err
	}
	if a.Run == nil {
		return echec("action %q : run obligatoire", a.ID)
	}
	return a.Run.valider(a, services)
}

func validerParams(id string, params []*Param) error {
	noms := map[string]bool{}
	for _, p := range params {
		if p == nil || !reParam.MatchString(p.Name) {
			return echec("action %q : paramètre au nom invalide", id)
		}
		if noms[p.Name] {
			return echec("action %q : paramètre %q en double", id, p.Name)
		}
		noms[p.Name] = true
		switch p.Type {
		case TypeString:
			if p.Pattern != "" {
				re, err := regexp.Compile(`^(?:` + p.Pattern + `)$`)
				if err != nil {
					return echec("action %q, paramètre %q : motif invalide : %v", id, p.Name, err)
				}
				p.motif = re
			}
			if p.MaxLength < 0 || p.MaxLength > 4096 {
				return echec("action %q, paramètre %q : max_length entre 1 et 4096", id, p.Name)
			}
			if p.MaxLength == 0 {
				p.MaxLength = longueurMaxDefaut
			}
		case TypeInt:
			if p.Min != nil && p.Max != nil && *p.Min > *p.Max {
				return echec("action %q, paramètre %q : min > max", id, p.Name)
			}
		case TypeBool:
		case TypeChoice:
			if len(p.Choices) == 0 {
				return echec("action %q, paramètre %q : choices obligatoire", id, p.Name)
			}
		default:
			return echec("action %q, paramètre %q : type %q inconnu", id, p.Name, p.Type)
		}
		if p.Type != TypeString && (p.Pattern != "" || p.MaxLength != 0) {
			return echec("action %q, paramètre %q : pattern/max_length réservés aux chaînes", id, p.Name)
		}
		if p.Type != TypeInt && (p.Min != nil || p.Max != nil) {
			return echec("action %q, paramètre %q : min/max réservés aux entiers", id, p.Name)
		}
		if p.Type != TypeChoice && len(p.Choices) > 0 {
			return echec("action %q, paramètre %q : choices réservé au type choice", id, p.Name)
		}
		if u := p.Unusual; u != nil {
			switch {
			case p.Type != TypeInt:
				return echec("action %q, paramètre %q : unusual réservé aux entiers", id, p.Name)
			case u.Above == nil && u.TimesAverage == 0:
				return echec("action %q, paramètre %q : unusual demande above ou times_average", id, p.Name)
			case u.Above != nil && *u.Above < 0:
				return echec("action %q, paramètre %q : unusual.above positif", id, p.Name)
			case u.TimesAverage != 0 && (u.TimesAverage <= 1 || u.TimesAverage > 100):
				return echec("action %q, paramètre %q : unusual.times_average entre 1 (exclu) et 100", id, p.Name)
			case len(u.Unit) > 12:
				return echec("action %q, paramètre %q : unusual.unit trop long", id, p.Name)
			}
		}
	}
	return nil
}

// SignatairesMax : au plus 5 membres distincts (une enveloppe porte 5 approbations au plus).
const SignatairesMax = 5

// Signataires : nombre de membres distincts exigés, partout ou par environnement.
type Signataires struct {
	Partout int
	ParEnv  map[string]int
	ecrit   bool // présent dans kantama.yaml (« signers: 0 » est refusé, pas ignoré)
}

// UnmarshalYAML accepte un entier (« signers: 2 ») ou une table par environnement (« signers: {production: 2} »).
func (s *Signataires) UnmarshalYAML(n *yaml.Node) error {
	switch n.Kind {
	case yaml.ScalarNode:
		var v int
		if err := n.Decode(&v); err != nil {
			return fmt.Errorf("signers : entier attendu")
		}
		s.Partout, s.ecrit = v, true
		return nil
	case yaml.MappingNode:
		var m map[string]int
		if err := n.Decode(&m); err != nil {
			return fmt.Errorf("signers : table environnement → entier attendue")
		}
		s.ParEnv, s.ecrit = m, true
		return nil
	}
	return fmt.Errorf("signers : entier ou table par environnement attendu")
}

func (s Signataires) valider(id string, envs []string) error {
	controle := func(n int) error {
		if n < 1 || n > SignatairesMax {
			return echec("action %q : signers entre 1 et %d", id, SignatairesMax)
		}
		return nil
	}
	if s.ecrit && s.ParEnv == nil {
		if err := controle(s.Partout); err != nil {
			return err
		}
	}
	for e, n := range s.ParEnv {
		if !slices.Contains(envs, e) {
			return echec("action %q : signers, environnement %q inconnu", id, e)
		}
		if err := controle(n); err != nil {
			return err
		}
	}
	return nil
}

// SignatairesEn renvoie le nombre de membres distincts exigés dans `env` (1 par défaut).
func (a *Action) SignatairesEn(env string) int {
	if n, ok := a.Signers.ParEnv[env]; ok {
		return n
	}
	if a.Signers.Partout > 0 {
		return a.Signers.Partout
	}
	return 1
}

func (r *Run) valider(a *Action, services map[string]bool) error {
	if !services[r.Service] {
		return echec("action %q : service %q inconnu", a.ID, r.Service)
	}
	if len(r.Command) == 0 {
		return echec("action %q : command vide", a.ID)
	}
	for _, el := range r.Command {
		if g := reGabarit.FindStringSubmatch(el); g != nil {
			p := a.param(g[1])
			if p == nil {
				return echec("action %q : {%s} ne correspond à aucun paramètre", a.ID, g[1])
			}
			if !p.Required {
				return echec("action %q : {%s} utilisé dans la commande doit être required", a.ID, g[1])
			}
			continue
		}
		// Pas d'interpolation partielle : « --ref={x} » est refusé, on écrit
		// « --ref », « {x} ». Ainsi une valeur reste toujours un argument entier.
		if strings.ContainsAny(el, "{}") {
			return echec("action %q : %q — un paramètre doit occuper un élément entier de command", a.ID, el)
		}
	}
	r.delai = delaiDefaut
	if r.Timeout != "" {
		d, err := time.ParseDuration(r.Timeout)
		if err != nil || d <= 0 || d > delaiMax {
			return echec("action %q : timeout %q invalide (max 30m)", a.ID, r.Timeout)
		}
		r.delai = d
	}
	return nil
}

func (a *Action) param(nom string) *Param {
	for _, p := range a.Params {
		if p.Name == nom {
			return p
		}
	}
	return nil
}

// NiveauEn renvoie le niveau de signature exigé dans l'environnement `env`.
func (a *Action) NiveauEn(env string) string {
	if n, ok := a.Levels[env]; ok {
		return n
	}
	return a.Level
}

// DisponibleEn indique si l'action peut viser l'environnement `env`.
func (a *Action) DisponibleEn(env string) bool {
	return len(a.Environments) == 0 || slices.Contains(a.Environments, env)
}

// ValiderParams contrôle les paramètres d'un ordre et les renvoie sous forme
// de chaînes. Paramètres inconnus, manquants ou hors bornes : refusés.
func (a *Action) ValiderParams(recus map[string]any) (map[string]string, error) {
	sortie := make(map[string]string, len(a.Params))
	for nom := range recus {
		if a.param(nom) == nil {
			return nil, fmt.Errorf("%w: %q inconnu", ErrParams, nom)
		}
	}
	for _, p := range a.Params {
		v, present := recus[p.Name]
		if !present || v == nil {
			if p.Required {
				return nil, fmt.Errorf("%w: %q obligatoire", ErrParams, p.Name)
			}
			continue
		}
		s, err := p.valeur(v)
		if err != nil {
			return nil, fmt.Errorf("%w: %q : %v", ErrParams, p.Name, err)
		}
		sortie[p.Name] = s
	}
	if a.controle != nil {
		if err := a.controle(sortie); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrParams, err)
		}
	}
	return sortie, nil
}

func (p *Param) valeur(v any) (string, error) {
	switch p.Type {
	case TypeString, TypeChoice:
		s, ok := v.(string)
		if !ok {
			return "", errors.New("chaîne attendue")
		}
		if !utf8.ValidString(s) {
			return "", errors.New("UTF-8 invalide")
		}
		for _, r := range s {
			if r < 0x20 || r == 0x7f {
				return "", errors.New("caractère de contrôle interdit")
			}
		}
		if p.Type == TypeChoice {
			if !slices.Contains(p.Choices, s) {
				return "", errors.New("valeur hors des choix")
			}
			return s, nil
		}
		if s == "" && p.Required {
			return "", errors.New("vide")
		}
		if utf8.RuneCountInString(s) > p.MaxLength {
			return "", fmt.Errorf("plus de %d caractères", p.MaxLength)
		}
		if p.motif != nil && !p.motif.MatchString(s) {
			return "", errors.New("ne respecte pas le motif")
		}
		return s, nil
	case TypeInt:
		n, err := entier(v)
		if err != nil {
			return "", err
		}
		if p.Min != nil && n < *p.Min {
			return "", fmt.Errorf("inférieur à %d", *p.Min)
		}
		if p.Max != nil && n > *p.Max {
			return "", fmt.Errorf("supérieur à %d", *p.Max)
		}
		return strconv.FormatInt(n, 10), nil
	case TypeBool:
		b, ok := v.(bool)
		if !ok {
			return "", errors.New("booléen attendu")
		}
		return strconv.FormatBool(b), nil
	}
	return "", errors.New("type inconnu")
}

func entier(v any) (int64, error) {
	switch n := v.(type) {
	case json.Number:
		return strconv.ParseInt(string(n), 10, 64)
	case float64:
		if n != math.Trunc(n) || math.Abs(n) > 1<<53 {
			return 0, errors.New("entier attendu")
		}
		return int64(n), nil
	case int:
		return int64(n), nil
	case int64:
		return n, nil
	}
	return 0, errors.New("entier attendu")
}

// Argv construit la commande à exécuter, paramètres substitués élément par élément.
func (a *Action) Argv(valeurs map[string]string) []string {
	argv := make([]string, len(a.Run.Command))
	for i, el := range a.Run.Command {
		if g := reGabarit.FindStringSubmatch(el); g != nil {
			argv[i] = valeurs[g[1]]
		} else {
			argv[i] = el
		}
	}
	return argv
}
