package manifeste

import (
	"errors"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// Lot N8 (docs/protocole-central-agent.md §60) : fichiers de configuration. Un fichier déclaré ici se LIT à la demande (masqué
// par l'agent) ; s'il déclare une commande de test, il se MODIFIE par l'ordre signé « core.config.apply » : le nouveau contenu
// est une pièce jointe dont l'ordre signe l'empreinte, l'agent l'écrit en place, le teste, recharge, et remet l'ancien contenu
// si le test ou le rechargement échoue.
//
//	config_files:
//	  - id: securite
//	    label: En-têtes de sécurité (nginx)
//	    path: /opt/kaloum-shop/infra/nginx/securite.conf
//	    env: production
//	    test: {service: nginx, command: [nginx, -t], timeout: 30s}
//	    reload: {service: nginx, command: [nginx, -s, reload], timeout: 30s}

// ActionConfig : remplacer le contenu d'un fichier de configuration déclaré.
const ActionConfig = "core.config.apply"

// FichierTailleMax : taille maximale d'un fichier de configuration lu ou écrit par l'agent (64 Kio).
const FichierTailleMax = 64 << 10

const fichiersMax = 20

var reIDFichier = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)

// FichierConfig : un fichier de configuration déclaré.
type FichierConfig struct {
	ID          string `yaml:"id"`
	Label       string `yaml:"label"`
	Description string `yaml:"description"`
	Path        string `yaml:"path"`
	Env         string `yaml:"env"`
	Test        *Run   `yaml:"test"`
	Reload      *Run   `yaml:"reload"`
}

// Modifiable : le fichier déclare une commande de test (sans test, il se lit seulement).
func (f *FichierConfig) Modifiable() bool { return f.Test != nil }

func (f *FichierConfig) valider(m *Manifeste, services map[string]bool, ids, chemins map[string]bool) error {
	if !reIDFichier.MatchString(f.ID) || ids[f.ID] {
		return echec("config_files : id %q invalide ou en double (minuscules, chiffres, - et _)", f.ID)
	}
	ids[f.ID] = true
	if f.Label == "" || len(f.Label) > 80 || len(f.Description) > 300 {
		return echec("config_files %q : label (1 à 80) et description (300) attendus", f.ID)
	}
	if !reAbsolu.MatchString(f.Path) || strings.ContainsAny(f.Path, "\x00\n\r") || strings.Contains(f.Path, "..") || strings.HasSuffix(f.Path, "/") ||
		strings.HasSuffix(f.Path, `\`) {
		return echec("config_files %q : path doit être un chemin absolu propre vers un fichier (sans « .. »)", f.ID)
	}
	if chemins[filepath.Clean(f.Path)] {
		return echec("config_files %q : %s déjà déclaré", f.ID, f.Path)
	}
	chemins[filepath.Clean(f.Path)] = true
	if f.Env == "" {
		f.Env = m.Environments[0]
	}
	if !slices.Contains(m.Environments, f.Env) {
		return echec("config_files %q : environnement %q non déclaré", f.ID, f.Env)
	}
	if f.Reload != nil && f.Test == nil {
		return echec("config_files %q : reload sans test (un fichier se teste avant d'être rechargé)", f.ID)
	}
	for nom, r := range map[string]*Run{"test": f.Test, "reload": f.Reload} {
		if r == nil {
			continue
		}
		if err := r.valider(&Action{ID: "config." + f.ID + "." + nom}, services); err != nil {
			return err
		}
	}
	return nil
}

// validerFichiers : après les services.
func (m *Manifeste) validerFichiers(services map[string]bool) error {
	if len(m.ConfigFiles) > fichiersMax {
		return echec("au plus %d fichiers de configuration (config_files)", fichiersMax)
	}
	ids, chemins := map[string]bool{}, map[string]bool{}
	for _, f := range m.ConfigFiles {
		if f == nil {
			return echec("fichier de configuration vide")
		}
		if err := f.valider(m, services, ids, chemins); err != nil {
			return err
		}
	}
	return nil
}

// FichierNomme : le fichier de configuration de cet id, ou nil.
func (m *Manifeste) FichierNomme(id string) *FichierConfig {
	for _, f := range m.ConfigFiles {
		if f.ID == id {
			return f
		}
	}
	return nil
}

// actionConfig : core.config.apply, présente seulement si un fichier modifiable est déclaré. Deux appareils dans un
// environnement protégé, une passkey ailleurs (comme core.secrets.apply) : la configuration de production change sans commit.
func actionConfig(m *Manifeste) *Action {
	var ids []string
	for _, f := range m.ConfigFiles {
		if f.Modifiable() {
			ids = append(ids, f.ID)
		}
	}
	if len(ids) == 0 {
		return nil
	}
	niveaux := map[string]string{}
	for _, e := range m.Environments {
		niveaux[e] = Single
		if EnvProtege(e) {
			niveaux[e] = Double
		}
	}
	empreinte := func(nom, label string) *Param {
		return &Param{Name: nom, Label: label, Type: TypeString, Required: true, Pattern: MotifEmpreinteLot, MaxLength: 64, motif: motif(MotifEmpreinteLot)}
	}
	return &Action{ID: ActionConfig, Label: "Modifier un fichier de configuration", Level: Single, Levels: niveaux,
		Description: "Écrit le contenu joint à la place du fichier déclaré, le teste, recharge ; remet l'ancien contenu si le test ou le rechargement échoue.",
		Params: []*Param{
			{Name: "file", Label: "Fichier", Type: TypeChoice, Required: true, Choices: ids},
			empreinte("sha256", "Empreinte du nouveau contenu"),
			empreinte("previous_sha256", "Empreinte du contenu remplacé"),
		},
		controle: func(v map[string]string) error {
			if v["sha256"] == v["previous_sha256"] {
				return errSansChangement
			}
			return nil
		}}
}

var errSansChangement = errors.New("le nouveau contenu est identique à l'actuel : rien à signer")
