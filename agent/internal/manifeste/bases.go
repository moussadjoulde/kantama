package manifeste

import (
	"regexp"
	"slices"
	"strings"
)

// Lot N6 (docs/protocole-central-agent.md §58) : console de base de données en LECTURE SEULE. L'agent lance psql dans le
// conteneur du service postgres déclaré, dans une transaction READ ONLY, avec un délai et un nombre de lignes bornés, et
// masque les colonnes sensibles avant d'envoyer quoi que ce soit.
//
//	databases:
//	  - name: base
//	    service: postgres              # service compose (conteneur postgres)
//	    database: kaloumshop
//	    user: kaloumshop_lecture        # idéalement un rôle sans droit d'écriture
//	    env: production                # défaut : le premier environnement
//	    mask: [iban, adresse]          # colonnes masquées en plus des motifs par défaut (password, token, secret…)
//	    free: true                     # requêtes libres permises (toujours en lecture seule) ; défaut : déclarées seulement
//	    timeout: 10s                   # 1s à 60s (défaut 10s)
//	    queries:
//	      - {id: impayes, label: Commandes impayées depuis hier, sql: "select count(*) from orders where …"}

// MasquesParDefaut : colonnes dont le NOM contient l'un de ces mots, masquées sans qu'on le demande.
var MasquesParDefaut = []string{"password", "passwd", "mot_de_passe", "secret", "token", "jeton", "hash", "otp", "totp", "api_key", "apikey", "private", "cle_privee", "pin"}

// Base : une base PostgreSQL lisible par l'agent.
type Base struct {
	Name     string         `yaml:"name"`
	Label    string         `yaml:"label"`
	Service  string         `yaml:"service"`
	Database string         `yaml:"database"`
	User     string         `yaml:"user"`
	Env      string         `yaml:"env"`
	Mask     []string       `yaml:"mask"`
	Free     bool           `yaml:"free"`
	Timeout  string         `yaml:"timeout"`
	Queries  []*RequeteBase `yaml:"queries"`

	delaiS int
}

// RequeteBase : une requête déclarée (relue avec le manifeste, signé par le dépôt du projet).
type RequeteBase struct {
	ID    string `yaml:"id" json:"id"`
	Label string `yaml:"label" json:"label"`
	SQL   string `yaml:"sql" json:"sql"`
}

// DelaiS : délai d'une requête (statement_timeout), en secondes.
func (b *Base) DelaiS() int { return b.delaiS }

// Masques : motifs (minuscules) des colonnes masquées.
func (b *Base) Masques() []string {
	m := append([]string{}, MasquesParDefaut...)
	for _, x := range b.Mask {
		m = append(m, strings.ToLower(x))
	}
	return m
}

// RequeteNommee : la requête déclarée de cet id, ou nil.
func (b *Base) RequeteNommee(id string) *RequeteBase {
	for _, q := range b.Queries {
		if q.ID == id {
			return q
		}
	}
	return nil
}

var (
	reIdentPg  = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,62}$`)
	reMasque   = regexp.MustCompile(`^[a-z0-9_]{2,40}$`)
	reIDBaseQ  = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,47}$`)
	basesMax   = 5
	requetesBq = 30
)

func (b *Base) valider(m *Manifeste, services map[string]bool, noms map[string]bool) error {
	if !reNomConnecteur.MatchString(b.Name) || noms[b.Name] {
		return echec("databases : nom %q invalide ou en double", b.Name)
	}
	noms[b.Name] = true
	if len(b.Label) > 80 {
		return echec("database %q : label de 80 caractères au plus", b.Name)
	}
	s := m.ServiceNomme(b.Service)
	if s == nil || !services[b.Service] || s.Kind != "compose" || len(s.Compose) == 0 {
		return echec("database %q : service %q doit être un service compose déclaré (le conteneur postgres)", b.Name, b.Service)
	}
	if !reIdentPg.MatchString(b.Database) || !reIdentPg.MatchString(b.User) {
		return echec("database %q : database et user : identifiants PostgreSQL simples (minuscules, chiffres, _)", b.Name)
	}
	if b.Env == "" {
		b.Env = m.Environments[0]
	}
	if !slices.Contains(m.Environments, b.Env) {
		return echec("database %q : environnement %q non déclaré", b.Name, b.Env)
	}
	for _, x := range b.Mask {
		if !reMasque.MatchString(strings.ToLower(x)) {
			return echec("database %q : masque %q (lettres, chiffres, _)", b.Name, x)
		}
	}
	d, err := duree(b.Timeout, 10e9, 1e9, 60e9, "databases."+b.Name+".timeout")
	if err != nil {
		return err
	}
	b.delaiS = int(d.Seconds())
	if len(b.Queries) > requetesBq {
		return echec("database %q : %d requêtes déclarées au plus", b.Name, requetesBq)
	}
	ids := map[string]bool{}
	for _, q := range b.Queries {
		if q == nil || !reIDBaseQ.MatchString(q.ID) || ids[q.ID] {
			return echec("database %q : requête sans id valide ou en double", b.Name)
		}
		ids[q.ID] = true
		if q.Label == "" || len(q.Label) > 80 {
			return echec("database %q : requête %q, label de 1 à 80 caractères", b.Name, q.ID)
		}
		if err := ControlerLecture(q.SQL); err != nil {
			return echec("database %q : requête %q : %v", b.Name, q.ID, err)
		}
	}
	if len(b.Queries) == 0 && !b.Free {
		return echec("database %q : déclarez des requêtes (queries), ou permettez les requêtes libres (free: true)", b.Name)
	}
	return nil
}

// validerBases : après les services.
func (m *Manifeste) validerBases(services map[string]bool) error {
	if len(m.Databases) > basesMax {
		return echec("au plus %d bases (databases)", basesMax)
	}
	noms := map[string]bool{}
	for _, b := range m.Databases {
		if b == nil {
			return echec("base vide")
		}
		if err := b.valider(m, services, noms); err != nil {
			return err
		}
	}
	return nil
}

// BaseNommee : la base déclarée de ce nom, ou nil.
func (m *Manifeste) BaseNommee(nom string) *Base {
	for _, b := range m.Databases {
		if b.Name == nom {
			return b
		}
	}
	return nil
}

// Contrôle préalable d'une requête (la garantie est la transaction READ ONLY ; ceci refuse tôt et ferme les échappatoires
// connues hors transaction).

var (
	reCommentaireLigne = regexp.MustCompile(`--[^\n]*`)
	reCommentaireBloc  = regexp.MustCompile(`(?s)/\*.*?\*/`)
	reChaine           = regexp.MustCompile(`(?s)'(?:[^']|'')*'`)
	reDebutLecture     = regexp.MustCompile(`(?i)^\s*(select|with|values|table|explain)\b`)
	reExplainAnalyse   = regexp.MustCompile(`(?i)^\s*explain\b[^;]*\banalyze\b`)
	// Fonctions qui agissent hors de la transaction ou lisent le disque du serveur : refusées même en lecture seule.
	reInterdites = regexp.MustCompile(`(?i)\b(pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_import|lo_export|lo_from_bytea|dblink\w*|set_config|pg_advisory\w*|pg_notify|copy|into)\b`)
)

// MaxSQL : longueur d'une requête.
const MaxSQL = 4000

// ControlerLecture refuse ce qui n'est pas UNE requête de lecture : plusieurs instructions, méta-commandes, écriture
// manifeste, fonctions qui agissent hors transaction. La transaction READ ONLY de l'agent reste la garantie.
func ControlerLecture(sql string) error {
	if strings.TrimSpace(sql) == "" || len(sql) > MaxSQL {
		return errRequete("requête vide ou de plus de 4 000 caractères")
	}
	if strings.ContainsAny(sql, "\\\x00") {
		return errRequete("barre oblique inverse ou caractère nul refusés")
	}
	nu := reChaine.ReplaceAllString(reCommentaireBloc.ReplaceAllString(reCommentaireLigne.ReplaceAllString(sql, " "), " "), "''")
	if strings.Contains(strings.TrimRight(strings.TrimSpace(nu), ";"), ";") {
		return errRequete("une seule instruction")
	}
	if strings.Contains(nu, "$$") {
		return errRequete("chaîne dollar refusée")
	}
	if !reDebutLecture.MatchString(nu) {
		return errRequete("lecture seulement : SELECT, WITH, VALUES, TABLE ou EXPLAIN")
	}
	if reExplainAnalyse.MatchString(nu) {
		return errRequete("EXPLAIN ANALYZE exécute la requête : refusé")
	}
	if m := reInterdites.FindString(nu); m != "" {
		return errRequete("« " + strings.ToLower(m) + " » refusé")
	}
	return nil
}

type erreurRequete string

func (e erreurRequete) Error() string { return string(e) }

func errRequete(s string) error { return erreurRequete(s) }
