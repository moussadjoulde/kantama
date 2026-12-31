package manifeste

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Sauvegardes (lot 5).
//
//	backups:
//	  - name: base                 # identifiant de la sauvegarde
//	    kind: postgres             # postgres (pg_dump dans le service) ou files (dossier ou volume)
//	    service: postgres          # service du manifeste qui fait tourner la base (compose ou app)
//	    database: cas              # base à sauvegarder
//	    user: postgres             # rôle utilisé par pg_dump, par le socket local du conteneur (défaut postgres)
//	    env: production            # environnement des ordres core.backup.* (défaut : le premier)
//	    every: 24h                 # fréquence
//	    at: "04:00"                # facultatif : heure UTC (every multiple de 24 h)
//	    keep: 7                    # sauvegardes gardées sur le serveur (rotation)
//	    test_every: 168h           # facultatif : restauration d'essai planifiée
//	    check: "select count(*) from orders"   # facultatif : requête témoin après restauration
//	  - name: medias
//	    kind: files
//	    path: /srv/medias          # dossier du serveur… (ou volume: nom_du_volume)
//	    every: 24h
//
// L'agent fait chaque sauvegarde SUR le serveur, la chiffre pour sa propre clé (elle ne quitte pas le
// serveur) et la garde localement ; le central n'en voit que des métadonnées.
type Backup struct {
	Name         string `yaml:"name"`
	Kind         string `yaml:"kind"`
	Service      string `yaml:"service"`
	Database     string `yaml:"database"`
	User         string `yaml:"user"`
	Path         string `yaml:"path"`
	Volume       string `yaml:"volume"`
	Env          string `yaml:"env"`
	Every        string `yaml:"every"`
	At           string `yaml:"at"`
	Keep         int    `yaml:"keep"`
	TestEvery    string `yaml:"test_every"`
	Check        string `yaml:"check"`
	RestoreImage string `yaml:"restore_image"`
	// Offsite : destination (bloc offsite) où chaque sauvegarde réussie est copiée, rechiffrée pour la clé de secours.
	Offsite string `yaml:"offsite"`

	frequence, frequenceEssai time.Duration
	heure                     int // minutes après minuit UTC, -1 sans `at`
}

// Sortes de sauvegarde.
const (
	SauvegardePostgres = "postgres"
	SauvegardeFichiers = "files"
)

const (
	keepDefaut     = 7
	keepMax        = 100
	frequenceMin   = time.Minute
	frequenceMax   = 31 * 24 * time.Hour
	MotifNomBackup = `[a-z][a-z0-9_-]{0,31}`
)

var (
	reNomBackup = regexp.MustCompile(`^` + MotifNomBackup + `$`)
	// Base et rôle PostgreSQL : identifiants simples (passés en argv, jamais à un shell, mais lisibles).
	reIdentPG = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_$-]{0,62}$`)
	reVolume  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)
	reImage   = regexp.MustCompile(`^[a-z0-9][a-z0-9._/-]{0,127}(:[A-Za-z0-9._-]{1,128})?(@sha256:[0-9a-f]{64})?$`)
	reHeure   = regexp.MustCompile(`^([01][0-9]|2[0-3]):([0-5][0-9])$`)
)

// Frequence : intervalle entre deux sauvegardes planifiées.
func (b *Backup) Frequence() time.Duration { return b.frequence }

// FrequenceEssai : intervalle entre deux restaurations d'essai planifiées (0 : sur ordre seulement).
func (b *Backup) FrequenceEssai() time.Duration { return b.frequenceEssai }

// Heure : minutes après minuit UTC de `at`, ou -1.
func (b *Backup) Heure() int { return b.heure }

func dureeBornee(v string, min, max time.Duration) (time.Duration, bool) {
	d, err := time.ParseDuration(v)
	return d, err == nil && d >= min && d <= max
}

func (b *Backup) valider(m *Manifeste, noms map[string]bool) error {
	if !reNomBackup.MatchString(b.Name) {
		return echec("sauvegarde %q : nom invalide (minuscules, chiffres, - et _)", b.Name)
	}
	if noms[b.Name] {
		return echec("sauvegarde %q en double", b.Name)
	}
	noms[b.Name] = true
	if b.Env == "" {
		b.Env = m.Environments[0]
	}
	if !slices.Contains(m.Environments, b.Env) {
		return echec("sauvegarde %q : environnement %q inconnu", b.Name, b.Env)
	}
	switch b.Kind {
	case SauvegardePostgres:
		s := m.ServiceNomme(b.Service)
		if s == nil {
			return echec("sauvegarde %q : service %q inconnu", b.Name, b.Service)
		}
		if b.User == "" {
			b.User = "postgres"
		}
		if !reIdentPG.MatchString(b.Database) || !reIdentPG.MatchString(b.User) {
			return echec("sauvegarde %q : database et user doivent être des identifiants PostgreSQL simples", b.Name)
		}
		if b.Path != "" || b.Volume != "" {
			return echec("sauvegarde %q : path et volume sont réservés au kind « files »", b.Name)
		}
		if strings.ContainsAny(b.Check, "\x00") || len(b.Check) > 1000 {
			return echec("sauvegarde %q : check invalide", b.Name)
		}
		if b.RestoreImage != "" && !reImage.MatchString(b.RestoreImage) {
			return echec("sauvegarde %q : restore_image invalide", b.Name)
		}
	case SauvegardeFichiers:
		if (b.Path == "") == (b.Volume == "") {
			return echec("sauvegarde %q : un dossier (path) ou un volume Docker (volume), pas les deux", b.Name)
		}
		if b.Path != "" && !strings.HasPrefix(b.Path, "/") && !regexp.MustCompile(`^[A-Za-z]:[\\/]`).MatchString(b.Path) {
			return echec("sauvegarde %q : path doit être un chemin absolu sur le serveur", b.Name)
		}
		if b.Volume != "" && !reVolume.MatchString(b.Volume) {
			return echec("sauvegarde %q : volume %q invalide", b.Name, b.Volume)
		}
		if b.Service != "" || b.Database != "" || b.Check != "" || b.RestoreImage != "" {
			return echec("sauvegarde %q : service, database, check et restore_image sont réservés au kind « postgres »", b.Name)
		}
	default:
		return echec("sauvegarde %q : kind %q non pris en charge (postgres, files)", b.Name, b.Kind)
	}
	var ok bool
	if b.frequence, ok = dureeBornee(b.Every, frequenceMin, frequenceMax); !ok {
		return echec("sauvegarde %q : every %q invalide (1m à 744h)", b.Name, b.Every)
	}
	b.heure = -1
	if b.At != "" {
		g := reHeure.FindStringSubmatch(b.At)
		if g == nil {
			return echec("sauvegarde %q : at %q invalide (HH:MM, UTC)", b.Name, b.At)
		}
		if b.frequence%(24*time.Hour) != 0 {
			return echec("sauvegarde %q : at exige une fréquence multiple de 24h", b.Name)
		}
		h, _ := strconv.Atoi(g[1])
		mn, _ := strconv.Atoi(g[2])
		b.heure = h*60 + mn
	}
	if b.TestEvery != "" {
		if b.frequenceEssai, ok = dureeBornee(b.TestEvery, frequenceMin, frequenceMax); !ok {
			return echec("sauvegarde %q : test_every %q invalide (1m à 744h)", b.Name, b.TestEvery)
		}
	}
	if b.Keep == 0 {
		b.Keep = keepDefaut
	}
	if b.Keep < 1 || b.Keep > keepMax {
		return echec("sauvegarde %q : keep entre 1 et %d", b.Name, keepMax)
	}
	return nil
}

// SauvegardeNommee renvoie la sauvegarde déclarée sous ce nom (nil sinon).
func (m *Manifeste) SauvegardeNommee(nom string) *Backup {
	for _, b := range m.Backups {
		if b.Name == nom {
			return b
		}
	}
	return nil
}

// MotifIDSauvegarde : identifiant d'une sauvegarde gardée sur le serveur (horodatage UTC + 4 octets).
const MotifIDSauvegarde = `[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}`

// actionsSauvegardes : lancer une sauvegarde, ou l'essayer en la restaurant dans un conteneur jetable.
// Une passkey : aucune des deux ne touche aux données en place (décision D41). La restauration RÉELLE
// n'est pas dans la liste fermée à ce lot.
func actionsSauvegardes(m *Manifeste) []*Action {
	if len(m.Backups) == 0 {
		return nil
	}
	noms := make([]string, len(m.Backups))
	for i, b := range m.Backups {
		noms[i] = b.Name
	}
	choix := func() *Param {
		return &Param{Name: "backup", Label: "Sauvegarde", Type: TypeChoice, Required: true, Choices: noms}
	}
	return []*Action{
		{
			ID: "core.backup.run", Label: "Lancer une sauvegarde", Level: Single,
			Description: "Fait la sauvegarde sur le serveur, la chiffre pour la clé de l'agent et la garde sur place.",
			Params:      []*Param{choix()},
		},
		{
			ID: "core.backup.test", Label: "Essai de restauration", Level: Single,
			Description: "Restaure la sauvegarde dans un conteneur jetable, la vérifie, puis détruit le conteneur. Ne touche jamais la base en place.",
			Params: []*Param{choix(), {Name: "id", Label: "Sauvegarde à essayer (défaut : la dernière)", Type: TypeString,
				Pattern: MotifIDSauvegarde, MaxLength: 26, motif: motif(MotifIDSauvegarde)}},
		},
	}
}
