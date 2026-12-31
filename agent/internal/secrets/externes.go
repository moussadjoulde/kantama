package secrets

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"sort"
	"time"

	"kantama/agent/internal/manifeste"
)

// Variables hors Kantama : les NOMS des variables qu'un service compose reçoit déjà (environment:, env_file:,
// interpolées depuis .env.prod), pour que la page Variables montre ce que chaque service utilise. Aucune valeur
// ne quitte l'agent : la configuration résolue par Docker Compose est lue en mémoire, seules ses clés sont
// gardées, le reste est jeté aussitôt.

// DureeExternes : âge maximal des noms annoncés ; au-delà, l'inventaire suivant relance la lecture (en arrière-plan).
const DureeExternes = 5 * time.Minute

// LecteurExternes renvoie les noms des variables d'environnement du service compose s.
type LecteurExternes func(ctx context.Context, s *manifeste.Service) ([]string, error)

type externes struct {
	noms   []string
	erreur string
	at     time.Time
}

// ExternesCompose : `docker compose -f … --env-file … config --format json <service>`, clés de environment seulement.
func ExternesCompose(base string) LecteurExternes {
	return func(ctx context.Context, s *manifeste.Service) ([]string, error) {
		args := append(manifeste.ArgumentsCompose(s.Compose.Absolus(base), s.EnvFile.Absolus(base)...), "config", "--format", "json", s.Name)
		ctx, annuler := context.WithTimeout(ctx, 30*time.Second)
		defer annuler()
		sortie, err := exec.CommandContext(ctx, "docker", args...).Output()
		if err != nil {
			// Le message d'erreur de Compose peut citer une valeur : il n'est jamais repris.
			return nil, errors.New("docker compose config a échoué")
		}
		return NomsEnvironnement(sortie, s.Name)
	}
}

// NomsEnvironnement extrait, de la sortie JSON de `docker compose config`, les noms des variables du service, triés.
// Les valeurs sont décodées en json.RawMessage et jamais converties en texte.
func NomsEnvironnement(sortie []byte, service string) ([]string, error) {
	var c struct {
		Services map[string]struct {
			Environment map[string]json.RawMessage `json:"environment"`
		} `json:"services"`
	}
	if err := json.Unmarshal(sortie, &c); err != nil {
		return nil, errors.New("configuration compose illisible")
	}
	s, ok := c.Services[service]
	if !ok {
		return nil, fmt.Errorf("service %s absent de la configuration compose", service)
	}
	noms := make([]string, 0, len(s.Environment))
	for n := range s.Environment {
		noms = append(noms, n)
	}
	sort.Strings(noms)
	return noms, nil
}

// externesDe : noms connus pour un service (sous m.mu), et s'il faut relancer la lecture.
func (m *Magasin) externesDe(service string) (*externes, bool) {
	e := m.ext[service]
	return e, e == nil || m.maintenant().Sub(e.at) >= DureeExternes
}

// rafraichirExternes relit, hors verrou, les noms de chaque service compose à relire, puis les range.
func (m *Magasin) rafraichirExternes(services []manifeste.Service) {
	ctx := context.Background()
	res := map[string]*externes{}
	for i := range services {
		noms, err := m.Externes(ctx, &services[i])
		e := &externes{noms: noms, at: m.maintenant()}
		if err != nil {
			e.noms, e.erreur = nil, err.Error()
		}
		res[services[i].Name] = e
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ext == nil {
		m.ext = map[string]*externes{}
	}
	for k, v := range res {
		m.ext[k] = v
	}
	m.extEnCours = false
}

// sansGeres : noms hors Kantama, moins ceux que Kantama gère déjà (son fichier est lu par env_file).
func sansGeres(noms []string, geres []VarInvent) []string {
	if noms == nil { // lecture en échec : pas de liste (≠ liste vide)
		return nil
	}
	g := map[string]bool{}
	for _, v := range geres {
		g[v.Name] = true
	}
	out := []string{}
	for _, n := range noms {
		if !g[n] {
			out = append(out, n)
		}
	}
	return out
}

// remplacees : noms gérés par Kantama que le compose définit aussi (la surcouche les remplace).
func remplacees(noms []string, geres []VarInvent) []string {
	hors := map[string]bool{}
	for _, n := range noms {
		hors[n] = true
	}
	var out []string
	for _, v := range geres {
		if hors[v.Name] {
			out = append(out, v.Name)
		}
	}
	return out
}
