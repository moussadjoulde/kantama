package manifeste

import (
	"regexp"
	"slices"
	"strings"
)

// Lot N3 (docs/protocole-central-agent.md §55) : interrupteurs signés. Un interrupteur est un réglage d'exploitation à deux
// états (maintenance, coupure des paiements, bascule d'une fonction), déclaré ici, que l'agent LIT lui-même et ne change
// que sur l'ordre signé « core.switch.set {switch, state} ».
//
//	switches:
//	  - id: maintenance
//	    label: Site en maintenance
//	    file: /var/lib/kaloumshop-urgence/maintenance   # témoin : présent = activé ; l'agent le crée ou le retire
//	  - id: inscriptions
//	    label: Inscriptions fermées
//	    on: inscriptions.fermer                         # actions DÉCLARÉES, sans paramètre requis
//	    off: inscriptions.ouvrir
//	    state: {service: api_core, command: [python, -m, app.ops.drapeau, inscriptions]}   # écrit on/off (1/0, true/false)
//
// Le fichier témoin est la forme la plus sûre : rien n'est lancé, l'agent ne fait que créer (vide) ou retirer UN fichier dont
// le chemin est fixé ici, dans un dossier qui existe déjà, sans suivre de lien symbolique.

// ActionInterrupteur : basculer un interrupteur déclaré.
const ActionInterrupteur = "core.switch.set"

// États d'un interrupteur.
const (
	EtatActive    = "on"
	EtatDesactive = "off"
)

const interrupteursMax = 20

var reIDInterrupteur = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,31}$`)

// Interrupteur : un réglage à deux états.
type Interrupteur struct {
	ID           string   `yaml:"id"`
	Label        string   `yaml:"label"`
	Description  string   `yaml:"description"`
	Environments []string `yaml:"environments"` // vide = tous
	File         string   `yaml:"file"`
	On           string   `yaml:"on"`
	Off          string   `yaml:"off"`
	State        *Run     `yaml:"state"`
}

// Temoin : l'interrupteur est un fichier témoin (sinon : actions on/off et commande d'état).
func (i *Interrupteur) Temoin() bool { return i.File != "" }

// DisponibleEn : l'interrupteur se bascule dans cet environnement.
func (i *Interrupteur) DisponibleEn(env string) bool {
	return len(i.Environments) == 0 || slices.Contains(i.Environments, env)
}

func (i *Interrupteur) valider(m *Manifeste, services map[string]bool, ids map[string]bool) error {
	if !reIDInterrupteur.MatchString(i.ID) || ids[i.ID] {
		return echec("switches : id %q invalide ou en double (minuscules, chiffres, - et _)", i.ID)
	}
	ids[i.ID] = true
	if i.Label == "" || len(i.Label) > 80 || len(i.Description) > 300 {
		return echec("switch %q : label (1 à 80) et description (300) attendus", i.ID)
	}
	for _, e := range i.Environments {
		if !slices.Contains(m.Environments, e) {
			return echec("switch %q : environnement %q non déclaré", i.ID, e)
		}
	}
	if i.Temoin() {
		if i.On != "" || i.Off != "" || i.State != nil {
			return echec("switch %q : file OU on/off/state, pas les deux", i.ID)
		}
		if !reAbsolu.MatchString(i.File) || strings.ContainsAny(i.File, "\x00\n\r") || strings.Contains(i.File, "..") || strings.HasSuffix(i.File, "/") {
			return echec("switch %q : file doit être un chemin absolu propre (sans « .. »)", i.ID)
		}
		return nil
	}
	if i.On == "" || i.Off == "" || i.State == nil || i.On == i.Off {
		return echec("switch %q : file, ou bien on, off (deux actions déclarées) et state", i.ID)
	}
	for _, id := range []string{i.On, i.Off} {
		a := m.actionDeclaree(id)
		if a == nil {
			return echec("switch %q : %q n'est pas une action déclarée", i.ID, id)
		}
		for _, p := range a.Params {
			if p.Required || p.Unusual != nil {
				return echec("switch %q : l'action %q a des paramètres requis ou une garde « montant inhabituel »", i.ID, id)
			}
		}
	}
	etat := &Action{ID: "switch." + i.ID + ".state"}
	if err := i.State.valider(etat, services); err != nil {
		return err
	}
	return nil
}

// actionDeclaree : une action de kantama.yaml (pas du socle), ou nil.
func (m *Manifeste) actionDeclaree(id string) *Action {
	for _, a := range m.Actions {
		if a.ID == id {
			return a
		}
	}
	return nil
}

// validerInterrupteurs : après les actions (on/off en sont).
func (m *Manifeste) validerInterrupteurs(services map[string]bool) error {
	if len(m.Switches) > interrupteursMax {
		return echec("au plus %d interrupteurs (switches)", interrupteursMax)
	}
	ids := map[string]bool{}
	for _, i := range m.Switches {
		if i == nil {
			return echec("interrupteur vide")
		}
		if err := i.valider(m, services, ids); err != nil {
			return err
		}
	}
	return nil
}

// InterrupteurNomme : l'interrupteur de cet id, ou nil.
func (m *Manifeste) InterrupteurNomme(id string) *Interrupteur {
	for _, i := range m.Switches {
		if i.ID == id {
			return i
		}
	}
	return nil
}

// actionInterrupteur : core.switch.set, présente seulement si des interrupteurs sont déclarés. Une passkey (geste réversible
// et immédiat, comme un redémarrage) ; une règle de politique (min_signers) peut en exiger davantage.
func actionInterrupteur(m *Manifeste) *Action {
	if len(m.Switches) == 0 {
		return nil
	}
	ids := make([]string, 0, len(m.Switches))
	for _, i := range m.Switches {
		ids = append(ids, i.ID)
	}
	return &Action{ID: ActionInterrupteur, Label: "Basculer un interrupteur", Level: Single,
		Description: "Active ou désactive un interrupteur déclaré (maintenance, coupure d'une fonction) ; l'agent relit son état avant et après.",
		Params: []*Param{
			{Name: "switch", Label: "Interrupteur", Type: TypeChoice, Required: true, Choices: ids},
			{Name: "state", Label: "État voulu", Type: TypeChoice, Required: true, Choices: []string{EtatActive, EtatDesactive}},
		}}
}
