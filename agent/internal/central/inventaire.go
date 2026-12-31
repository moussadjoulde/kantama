package central

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"sort"
	"time"

	"kantama/agent/internal/manifeste"
)

// Service vu sur la machine.
type Service struct {
	Name   string `json:"name"`
	Image  string `json:"image"`
	State  string `json:"state"`
	Health string `json:"health"`
}

// ResumeManifeste : ce que le central sait du kantama.yaml de l'agent.
//
// Depuis le lot 2, il porte aussi la déclaration complète de chaque action : la console en
// génère les formulaires et l'écran de confiance (commande exacte). Rien de secret : tout cela
// est écrit en clair dans le dépôt. L'agent reste seul juge : il revérifie chaque ordre.
type ResumeManifeste struct {
	Project      string        `json:"project"`
	Label        string        `json:"label"`
	SHA256       string        `json:"sha256"`
	Environments []string      `json:"environments"`
	Actions      []string      `json:"actions"`
	Declarations []Declaration `json:"declarations"`
	// Jobs (lot 5) : tâches planifiées que l'application signale au central (rien n'est exécuté ici).
	Jobs []Tache `json:"jobs"`
}

// ProcedureDec (lot J) : une procédure déclarée, telle que la console la présente ; `sha256` est l'empreinte que
// l'ordre signé doit porter (calculée par l'agent, qui la revérifie).
type ProcedureDec struct {
	ID           string     `json:"id"`
	Label        string     `json:"label"`
	Description  string     `json:"description,omitempty"`
	Environments []string   `json:"environments"`
	SHA256       string     `json:"sha256"`
	Steps        []EtapeDec `json:"steps"`
}

// EtapeDec : une étape et ses paramètres fixés (les autres se choisissent à la préparation).
type EtapeDec struct {
	Action string         `json:"action"`
	Params map[string]any `json:"params"`
}

// Procedures : les procédures du manifeste (vide : aucune ; le champ dit que l'agent les connaît).
func Procedures(m *manifeste.Manifeste) []ProcedureDec {
	l := []ProcedureDec{}
	for _, p := range m.Procedures {
		d := ProcedureDec{ID: p.ID, Label: p.Label, Description: p.Description, Environments: p.Environments, SHA256: p.Empreinte(), Steps: []EtapeDec{}}
		if d.Environments == nil {
			d.Environments = []string{}
		}
		for _, e := range p.Steps {
			params := e.Params
			if params == nil {
				params = map[string]any{}
			}
			d.Steps = append(d.Steps, EtapeDec{Action: e.Action, Params: params})
		}
		l = append(l, d)
	}
	return l
}

// Tache : une tâche planifiée déclarée (kantama.yaml, bloc jobs), telle que le central la surveille.
type Tache struct {
	Name  string `json:"name"`
	Label string `json:"label,omitempty"`
	Every string `json:"every,omitempty"`
	Cron  string `json:"cron,omitempty"`
	Grace string `json:"grace"`
	Env   string `json:"env"`
}

// Declaration : une action de la liste fermée, telle que la console doit la présenter.
type Declaration struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
	Level       string `json:"level"`
	// Levels : niveau propre à certains environnements (lot 5 : core.secrets.apply, deux appareils
	// dans un environnement protégé). Absent : Level partout.
	Levels       map[string]string `json:"levels,omitempty"`
	Environments []string          `json:"environments"`
	Params       []ParamDec        `json:"params"`
	Service      string            `json:"service,omitempty"`
	Command      []string          `json:"command,omitempty"`
	Irreversible bool              `json:"irreversible,omitempty"`
	// Signers (équipe, lot B) : membres distincts exigés, par environnement, là où il en faut plus d'un.
	Signers map[string]int `json:"signers,omitempty"`
}

// ParamDec : un paramètre typé, avec ses contraintes (revérifiées par l'agent).
type ParamDec struct {
	Name      string   `json:"name"`
	Label     string   `json:"label,omitempty"`
	Type      string   `json:"type"`
	Required  bool     `json:"required"`
	Pattern   string   `json:"pattern,omitempty"`
	Min       *int64   `json:"min,omitempty"`
	Max       *int64   `json:"max,omitempty"`
	MaxLength int      `json:"max_length,omitempty"`
	Choices   []string `json:"choices,omitempty"`
	// Unusual (écrans fidèles) : garde « montant inhabituel » déclarée, pour que la console la montre.
	Unusual *GardeDec `json:"unusual,omitempty"`
}

// GardeDec : la garde d'un paramètre entier, telle que déclarée.
type GardeDec struct {
	Above        *int64  `json:"above,omitempty"`
	TimesAverage float64 `json:"times_average,omitempty"`
	Unit         string  `json:"unit,omitempty"`
}

func declarer(a *manifeste.Action, envs []string) Declaration {
	d := Declaration{ID: a.ID, Label: a.Label, Description: a.Description, Level: a.Level, Levels: a.Levels, Environments: a.Environments, Params: []ParamDec{}, Irreversible: a.Irreversible}
	if d.Environments == nil {
		d.Environments = []string{}
	}
	if a.Signers.Partout > 1 || len(a.Signers.ParEnv) > 0 {
		d.Signers = map[string]int{}
		for _, e := range envs {
			if n := a.SignatairesEn(e); n > 1 {
				d.Signers[e] = n
			}
		}
	}
	for _, p := range a.Params {
		pd := ParamDec{Name: p.Name, Label: p.Label, Type: p.Type, Required: p.Required, Pattern: p.Pattern,
			Min: p.Min, Max: p.Max, MaxLength: p.MaxLength, Choices: p.Choices}
		if u := p.Unusual; u != nil {
			pd.Unusual = &GardeDec{Above: u.Above, TimesAverage: u.TimesAverage, Unit: u.Unit}
		}
		d.Params = append(d.Params, pd)
	}
	if a.Run != nil {
		d.Service, d.Command = a.Run.Service, a.Run.Command
	}
	return d
}

// Resumer calcule le résumé d'un manifeste chargé depuis `chemin`.
func Resumer(chemin string, m *manifeste.Manifeste) (ResumeManifeste, error) {
	data, err := os.ReadFile(chemin)
	if err != nil {
		return ResumeManifeste{}, err
	}
	h := sha256.Sum256(data)
	cat := m.Catalogue()
	ids := make([]string, 0, len(cat))
	for id := range cat {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	decl := make([]Declaration, 0, len(ids))
	for _, id := range ids {
		decl = append(decl, declarer(cat[id], m.Environments))
	}
	envs := m.Environments
	if envs == nil {
		envs = []string{}
	}
	jobs := []Tache{}
	for _, j := range m.Jobs {
		jobs = append(jobs, Tache{Name: j.Name, Label: j.Label, Every: j.Every, Cron: j.Cron, Grace: j.Grace, Env: j.Env})
	}
	return ResumeManifeste{Project: m.Project.Name, Label: m.Project.Label, SHA256: hex.EncodeToString(h[:]), Environments: envs, Actions: ids, Declarations: decl, Jobs: jobs}, nil
}

// ServicesDocker liste les conteneurs via `docker ps` ; sans docker, liste vide.
func ServicesDocker(ctx context.Context) []Service {
	if _, err := exec.LookPath("docker"); err != nil {
		return []Service{}
	}
	ctx, annuler := context.WithTimeout(ctx, 10*time.Second)
	defer annuler()
	sortie, err := exec.CommandContext(ctx, "docker", "ps", "--format", "{{json .}}").Output()
	if err != nil {
		return []Service{}
	}
	return analyserDockerPS(sortie)
}

type ligneDocker struct {
	Names  string `json:"Names"`
	Image  string `json:"Image"`
	State  string `json:"State"`
	Status string `json:"Status"`
}

func analyserDockerPS(sortie []byte) []Service {
	services := []Service{}
	sc := bufio.NewScanner(bytes.NewReader(sortie))
	for sc.Scan() {
		var l ligneDocker
		if json.Unmarshal(sc.Bytes(), &l) != nil || l.Names == "" {
			continue
		}
		sante := ""
		switch {
		case bytes.Contains([]byte(l.Status), []byte("(healthy)")):
			sante = "healthy"
		case bytes.Contains([]byte(l.Status), []byte("(unhealthy)")):
			sante = "unhealthy"
		case bytes.Contains([]byte(l.Status), []byte("(health: starting)")):
			sante = "starting"
		}
		services = append(services, Service{Name: l.Names, Image: l.Image, State: l.State, Health: sante})
	}
	sort.Slice(services, func(i, j int) bool { return services[i].Name < services[j].Name })
	return services
}
