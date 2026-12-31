package manifeste

import "fmt"

// Lot N7 (docs/protocole-central-agent.md §59) : piloter les conteneurs d'un service compose déclaré, par ordre signé.
//   - core.service.stop {service}  : arrêter (docker compose stop) ; pas un geste de secours : un gel l'arrête ;
//   - core.service.start {service} : démarrer (docker compose up --detach --no-deps --no-build) ;
//   - core.service.scale {service, replicas} : nombre de conteneurs, dans les bornes `scale` DÉCLARÉES du service.
// Une passkey chacun (réversibles, comme core.service.restart) ; une règle de politique peut en exiger plus.

// Actions du lot N7.
const (
	ActionArreter  = "core.service.stop"
	ActionDemarrer = "core.service.start"
	ActionEchelle  = "core.service.scale"
	echelleMax     = 20
	// ActionRecreer : passer un service compose À IMAGE SEULE (sans build) sur l'image que ses fichiers compose
	// déclarent maintenant (docker compose pull, puis up --force-recreate). Deux appareils : le conteneur est remplacé
	// (une base, un proxy…) et l'image vient d'un registre. Un service construit sur place passe par
	// core.compose.deploy (commit exact signé).
	ActionRecreer = "core.service.recreate"
)

// ServicesImage : les services compose déclarés (avec fichiers) qui ne se construisent pas sur place.
func (m *Manifeste) ServicesImage() []string {
	var l []string
	for _, s := range m.Services {
		if s.Kind == "compose" && len(s.Compose) > 0 && !s.Build {
			l = append(l, s.Name)
		}
	}
	return l
}

func (s *Service) validerEchelle() error {
	if s.Scale == nil {
		return nil
	}
	if s.Kind != "compose" || len(s.Compose) == 0 {
		return echec("service %q : scale seulement pour un service compose avec ses fichiers", s.Name)
	}
	if s.Scale.Min < 0 || s.Scale.Max < 1 || s.Scale.Max > echelleMax || s.Scale.Min > s.Scale.Max {
		return echec("service %q : scale attend 0 ≤ min ≤ max ≤ %d et max ≥ 1", s.Name, echelleMax)
	}
	return nil
}

// ServicesCompose : les services compose déclarés (avec fichiers).
func (m *Manifeste) ServicesCompose() []string {
	var l []string
	for _, s := range m.Services {
		if s.Kind == "compose" && len(s.Compose) > 0 {
			l = append(l, s.Name)
		}
	}
	return l
}

func actionsConteneurs(m *Manifeste) []*Action {
	noms := m.ServicesCompose()
	if len(noms) == 0 {
		return nil
	}
	choix := func(l []string) []*Param {
		return []*Param{{Name: "service", Label: "Service", Type: TypeChoice, Required: true, Choices: l}}
	}
	actions := []*Action{
		{ID: ActionArreter, Label: "Arrêter un service", Level: Single, Params: choix(noms),
			Description: "Arrête les conteneurs du service (docker compose stop) ; ils restent en place et se redémarrent par core.service.start."},
		{ID: ActionDemarrer, Label: "Démarrer un service", Level: Single, Params: choix(noms),
			Description: "Démarre le service tel qu'il est (docker compose up --detach --no-deps --no-build), sans reconstruire ni toucher aux autres."},
	}
	if images := m.ServicesImage(); len(images) > 0 {
		a := &Action{ID: ActionRecreer, Label: "Recréer un service", Level: Double, Params: choix(images),
			Description: "Récupère l'image que les fichiers compose déclarent (docker compose pull), puis recrée le conteneur du service " +
				"(up --no-deps --no-build --force-recreate) et attend qu'il soit sain. Pour un service à image seule (base, proxy, cache…)."}
		a.controle = func(v map[string]string) error {
			s := m.ServiceNomme(v["service"])
			if s != nil && s.Build {
				return fmt.Errorf("le service %q se construit sur place : passez par « Déployer un commit »", s.Name)
			}
			return nil
		}
		actions = append(actions, a)
	}
	var echelles []string
	for _, s := range m.Services {
		if s.Scale != nil {
			echelles = append(echelles, s.Name)
		}
	}
	if len(echelles) > 0 {
		var zero, max int64 = 0, echelleMax
		a := &Action{ID: ActionEchelle, Label: "Mettre un service à l'échelle", Level: Single,
			Description: "Fixe le nombre de conteneurs du service, dans les bornes déclarées dans kantama.yaml (docker compose up --scale).",
			Params:      append(choix(echelles), &Param{Name: "replicas", Label: "Conteneurs", Type: TypeInt, Required: true, Min: &zero, Max: &max})}
		a.controle = func(v map[string]string) error {
			s := m.ServiceNomme(v["service"])
			if s == nil || s.Scale == nil {
				return fmt.Errorf("le service %q ne se met pas à l'échelle", v["service"])
			}
			var n int
			if _, err := fmt.Sscanf(v["replicas"], "%d", &n); err != nil || n < s.Scale.Min || n > s.Scale.Max {
				return fmt.Errorf("%s : de %d à %d conteneurs (scale dans kantama.yaml)", s.Name, s.Scale.Min, s.Scale.Max)
			}
			return nil
		}
		actions = append(actions, a)
	}
	return actions
}
