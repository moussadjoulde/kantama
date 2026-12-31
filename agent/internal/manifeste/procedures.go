package manifeste

// Procédures (lot J) : une suite d'actions de la liste fermée, toujours faite dans le même ordre (sauvegarder,
// déployer, vérifier), déclarée dans kantama.yaml et signée EN UN SEUL ORDRE (core.procedure.run).
//
//	procedures:
//	  - id: release
//	    label: Mise en production
//	    environments: [production]
//	    steps:
//	      - action: core.backup.run
//	        params: {backup: base}
//	      - action: core.deploy
//	        params: {service: api}          # le commit est choisi à la préparation
//	      - action: core.probe.check
//	        params: {service: api, timeout: 120}
//
// Un paramètre écrit dans une étape est FIXÉ : l'ordre signé doit porter exactement cette valeur. Un paramètre
// absent est choisi à la préparation ; sa valeur est signée avec les autres. L'ordre signé porte la liste exacte
// des étapes et de leurs paramètres (champ « steps ») et l'empreinte de la procédure telle que l'agent la lit
// dans SON manifeste (procedure_sha256) : le central ne peut ni ajouter, ni retirer, ni réordonner une étape.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

const (
	proceduresMax = 50
	etapesMax     = 10
	// DomaineProcedure : préfixe de l'empreinte d'une procédure (séparation des domaines).
	DomaineProcedure = "kantama/procedure/v1"
	// ActionProcedure : l'ordre qui exécute une procédure déclarée.
	ActionProcedure = "core.procedure.run"
	// ActionAnnulation : l'ordre qui annule un ordre planifié pas encore exécuté (lot J).
	ActionAnnulation = "core.schedule.cancel"
	// ActionSonde : attendre qu'une sonde de santé réponde (lecture seule, lot J).
	ActionSonde = "core.probe.check"
)

var reProcedure = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,47}$`)

// Procedure : une procédure déclarée.
type Procedure struct {
	ID           string   `yaml:"id"`
	Label        string   `yaml:"label"`
	Description  string   `yaml:"description"`
	Environments []string `yaml:"environments"` // vide = tous
	Steps        []*Etape `yaml:"steps"`
}

// Etape : une action de la liste fermée et ses paramètres FIXÉS (les autres se choisissent à la préparation).
type Etape struct {
	Action string         `yaml:"action"`
	Params map[string]any `yaml:"params"`

	fixes map[string]string // valeurs normalisées (comme ValiderParams), pour comparer à l'ordre signé
}

// Fixes : les paramètres fixés par la déclaration, normalisés (« 120 », « true », « base »).
func (e *Etape) Fixes() map[string]string { return e.fixes }

// DisponibleEn : la procédure peut viser `env`.
func (p *Procedure) DisponibleEn(env string) bool {
	return len(p.Environments) == 0 || slices.Contains(p.Environments, env)
}

// ProcedureNommee : la procédure déclarée sous cet identifiant (nil sinon).
func (m *Manifeste) ProcedureNommee(id string) *Procedure {
	for _, p := range m.Procedures {
		if p.ID == id {
			return p
		}
	}
	return nil
}

// InterditeEnProcedure : la raison pour laquelle une action ne peut pas être une étape (vide : elle le peut).
//   - la gouvernance (confiance, membres, domaines, espace, gel, politique) et l'état du projet : on ne change pas
//     qui signe ni ce que l'agent accepte au milieu d'une suite d'actions ;
//   - une procédure dans une procédure, et l'annulation d'un ordre planifié ;
//   - core.secrets.apply : son lot chiffré voyage à part, une seule pièce par ordre ;
//   - une action dont un paramètre porte une garde « montant inhabituel » : la vérification humaine se fait
//     action par action, sur un montant affiché seul (D83).
func InterditeEnProcedure(a *Action) string {
	switch {
	case a == nil:
		return "action absente de la liste fermée"
	case Gouvernance(a.ID) || strings.HasPrefix(a.ID, "core.project."):
		return "la gouvernance et l'état du projet ne se mettent pas dans une procédure"
	case a.ID == ActionProcedure || a.ID == ActionAnnulation || a.ID == ActionOpposition:
		return "ni une procédure, ni une annulation, ni une opposition ne se mettent dans une procédure"
	case a.ID == "core.secrets.apply":
		return "core.secrets.apply porte un lot chiffré joint à part : il se signe seul"
	case a.ID == ActionConfig:
		return ActionConfig + " porte un contenu joint à part : il se signe seul"
	}
	for _, p := range a.Params {
		if p.Unusual != nil {
			return fmt.Sprintf("le paramètre %q porte une garde « montant inhabituel » : l'action se signe seule", p.Name)
		}
	}
	return ""
}

func (m *Manifeste) validerProcedures() error {
	if len(m.Procedures) > proceduresMax {
		return echec("au plus %d procédures", proceduresMax)
	}
	catalogue := m.Catalogue()
	ids := map[string]bool{}
	for _, p := range m.Procedures {
		if p == nil {
			return echec("procédure vide")
		}
		if !reProcedure.MatchString(p.ID) {
			return echec("procédure %q : identifiant en minuscules, chiffres, - et _", p.ID)
		}
		if ids[p.ID] {
			return echec("procédure %q en double", p.ID)
		}
		ids[p.ID] = true
		if strings.TrimSpace(p.Label) == "" || len(p.Label) > 120 {
			return echec("procédure %q : label obligatoire (120 caractères au plus)", p.ID)
		}
		if len(p.Description) > 500 {
			return echec("procédure %q : description de 500 caractères au plus", p.ID)
		}
		for i, e := range p.Environments {
			if !slices.Contains(m.Environments, e) {
				return echec("procédure %q : environnement %q inconnu", p.ID, e)
			}
			if slices.Contains(p.Environments[:i], e) {
				return echec("procédure %q : environnement %q en double", p.ID, e)
			}
		}
		if len(p.Steps) == 0 || len(p.Steps) > etapesMax {
			return echec("procédure %q : de 1 à %d étapes", p.ID, etapesMax)
		}
		envs := p.Environments
		if len(envs) == 0 {
			envs = m.Environments
		}
		for i, e := range p.Steps {
			if e == nil {
				return echec("procédure %q, étape %d : vide", p.ID, i+1)
			}
			a := catalogue[e.Action]
			if raison := InterditeEnProcedure(a); raison != "" {
				return echec("procédure %q, étape %d (%s) : %s", p.ID, i+1, e.Action, raison)
			}
			for _, env := range envs {
				if !a.DisponibleEn(env) {
					return echec("procédure %q, étape %d (%s) : action non disponible en %s", p.ID, i+1, e.Action, env)
				}
			}
			e.fixes = map[string]string{}
			for nom, v := range e.Params {
				pa := a.param(nom)
				if pa == nil {
					return echec("procédure %q, étape %d (%s) : paramètre %q inconnu", p.ID, i+1, e.Action, nom)
				}
				s, err := pa.valeur(v)
				if err != nil {
					return echec("procédure %q, étape %d (%s), paramètre %q : %v", p.ID, i+1, e.Action, nom, err)
				}
				e.fixes[nom] = s
			}
		}
	}
	return nil
}

// Empreinte : SHA-256 hexadécimal de la procédure telle que l'agent la lit (identifiant, environnements, étapes et
// paramètres fixés, normalisés), sous le domaine « kantama/procedure/v1 ». Le libellé et la description n'y entrent
// pas : ils ne changent rien à ce qui s'exécute. L'ordre signé porte cette empreinte ; l'agent refuse un ordre dont
// l'empreinte diffère de la sienne (procédure modifiée dans kantama.yaml depuis la préparation).
func (p *Procedure) Empreinte() string {
	type etape struct {
		Action string            `json:"action"`
		Params map[string]string `json:"params"`
	}
	c := struct {
		ID           string   `json:"id"`
		Environments []string `json:"environments"`
		Steps        []etape  `json:"steps"`
	}{ID: p.ID, Environments: p.Environments, Steps: make([]etape, 0, len(p.Steps))}
	if c.Environments == nil {
		c.Environments = []string{}
	}
	for _, e := range p.Steps {
		f := e.fixes
		if f == nil {
			f = map[string]string{}
		}
		c.Steps = append(c.Steps, etape{Action: e.Action, Params: f})
	}
	octets, _ := json.Marshal(c) // clés des tables triées : forme canonique
	h := sha256.New()
	h.Write([]byte(DomaineProcedure))
	h.Write([]byte{0})
	h.Write(octets)
	return hex.EncodeToString(h.Sum(nil))
}

// NiveauProcedure : le plus exigeant des niveaux de ses étapes dans `env`, et le plus grand nombre de membres
// distincts qu'elles exigent.
func NiveauProcedure(p *Procedure, catalogue map[string]*Action, env string) (string, int) {
	niveau, membres := Single, 1
	for _, e := range p.Steps {
		a := catalogue[e.Action]
		if a == nil {
			continue
		}
		if a.NiveauEn(env) == Double {
			niveau = Double
		}
		membres = max(membres, a.SignatairesEn(env))
	}
	return niveau, membres
}
