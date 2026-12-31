package actions

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// fauxImage : docker compose ps / inspect / pull / up, pour core.service.recreate.
type fauxImage struct {
	mu       sync.Mutex
	appels   [][]string
	pullCode int      // code de sortie de « compose pull »
	images   []string // image du conteneur, avant puis après la recréation
	etats    []string // réponses successives de « inspect {{.State.Status}} … »
	recree   bool
}

func (f *fauxImage) Executer(_ context.Context, _ func(string, string), nom string, args ...string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.appels = append(f.appels, append([]string{nom}, args...))
	if slices.Contains(args, "pull") {
		return f.pullCode, nil
	}
	if slices.Contains(args, "--force-recreate") {
		f.recree = true
	}
	return 0, nil
}

func (f *fauxImage) Sortie(_ context.Context, nom string, args ...string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.appels = append(f.appels, append([]string{nom}, args...))
	switch {
	case slices.Contains(args, "ps"):
		return []byte("c0ffee\n"), nil
	case slices.Contains(args, "{{.Image}}"):
		if f.recree {
			return []byte(f.images[1] + "\n"), nil
		}
		return []byte(f.images[0] + "\n"), nil
	case slices.Contains(args, "inspect"):
		e := f.etats[0]
		if len(f.etats) > 1 {
			f.etats = f.etats[1:]
		}
		return []byte(e + "\n"), nil
	}
	return nil, nil
}

func (f *fauxImage) lances() [][]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var r [][]string
	for _, a := range f.appels {
		if slices.Contains(a, "pull") || slices.Contains(a, "up") {
			r = append(r, a)
		}
	}
	return r
}

const yamlImage = `version: 1
project: {name: boutique}
environments: [production]
services:
  - {name: nginx, kind: compose, compose: [compose.yml, compose.prod.yml], env_file: .env.prod}
  - {name: api, kind: compose, compose: [compose.yml, compose.prod.yml], env_file: .env.prod, build: true}
source: {path: /srv/boutique, branch: main}
`

func preparerImage(t *testing.T, f *fauxImage) (*Executant, string) {
	t.Helper()
	m, err := manifeste.Analyser([]byte(yamlImage))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	for _, n := range []string{"compose.yml", "compose.prod.yml", ".env.prod"} {
		if err := os.WriteFile(filepath.Join(dir, n), []byte("services: {}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	vieux := intervalleSante
	intervalleSante = time.Millisecond
	attendre := attendreIntervalle
	attendreIntervalle = func(time.Duration) {}
	t.Cleanup(func() { intervalleSante, attendreIntervalle = vieux, attendre })
	return &Executant{Manifeste: m, Base: dir, Cmd: f}, dir
}

func TestRecreerImageArgumentsExacts(t *testing.T) {
	f := &fauxImage{images: []string{"sha256:aaaaaaaaaaaaaaaaaaaa", "sha256:bbbbbbbbbbbbbbbbbbbb"}, etats: []string{"restarting", "running healthy"}}
	x, dir := preparerImage(t, f)
	j := &journal{}
	if _, err := x.RecreerImage(context.Background(), "production", "nginx", "ord-r", j.rapport); err != nil {
		t.Fatal(err)
	}
	pile := []string{"docker", "compose", "--project-directory", dir, "-f", filepath.Join(dir, "compose.yml"), "-f", filepath.Join(dir, "compose.prod.yml"), "--env-file", filepath.Join(dir, ".env.prod")}
	l := f.lances()
	if len(l) != 2 || !slices.Equal(l[0], append(append([]string{}, pile...), "pull", "nginx")) ||
		!slices.Equal(l[1], append(append([]string{}, pile...), "up", "--detach", "--no-deps", "--no-build", "--force-recreate", "nginx")) {
		t.Fatalf("commandes : %q", l)
	}
	tout := strings.Join(j.etape(EtapeSortie), "\n")
	if !strings.Contains(tout, "image : sha256:aaaaaaaaaaaa → sha256:bbbbbbbbbbbb") || !strings.Contains(tout, "sain (healthcheck)") {
		t.Fatalf("déroulé :\n%s", tout)
	}
}

func TestRecreerImageRefus(t *testing.T) {
	f := &fauxImage{images: []string{"", ""}, etats: []string{"running"}}
	x, _ := preparerImage(t, f)
	// Service construit sur place : jamais par ce geste, rien n'est lancé.
	if _, err := x.RecreerImage(context.Background(), "production", "api", "ord", (&journal{}).rapport); !errors.Is(err, ErrImpossible) || !strings.Contains(err.Error(), "Déployer un commit") {
		t.Fatalf("service build accepté : %v", err)
	}
	if len(f.lances()) != 0 {
		t.Fatal("une commande est partie")
	}
	// pull en échec : aucune recréation.
	f.pullCode = 1
	if _, err := x.RecreerImage(context.Background(), "production", "nginx", "ord", (&journal{}).rapport); err == nil || !strings.Contains(err.Error(), "n'a pas été touché") {
		t.Fatalf("pull en échec : %v", err)
	}
	if l := f.lances(); len(l) != 1 || !slices.Contains(l[0], "pull") {
		t.Fatalf("recréé malgré l'échec du pull : %q", l)
	}
}

func TestRecreerImageEtatFinal(t *testing.T) {
	// Sans healthcheck : « en marche » suffit.
	f := &fauxImage{images: []string{"sha256:aaaaaaaaaaaaaaaaaaaa", "sha256:aaaaaaaaaaaaaaaaaaaa"}, etats: []string{"running"}}
	x, _ := preparerImage(t, f)
	j := &journal{}
	if _, err := x.RecreerImage(context.Background(), "production", "nginx", "ord", j.rapport); err != nil {
		t.Fatal(err)
	}
	if tout := strings.Join(j.etape(EtapeSortie), "\n"); !strings.Contains(tout, "image inchangée") || !strings.Contains(tout, "en marche") {
		t.Fatalf("déroulé :\n%s", tout)
	}
	// unhealthy : échec lisible.
	f2 := &fauxImage{images: []string{"a", "b"}, etats: []string{"running starting", "running unhealthy"}}
	x2, _ := preparerImage(t, f2)
	if _, err := x2.RecreerImage(context.Background(), "production", "nginx", "ord", (&journal{}).rapport); err == nil || !strings.Contains(err.Error(), "unhealthy") {
		t.Fatalf("unhealthy accepté : %v", err)
	}
}

func TestCatalogueRecreer(t *testing.T) {
	m, err := manifeste.Analyser([]byte(yamlImage))
	if err != nil {
		t.Fatal(err)
	}
	a := m.Catalogue()[manifeste.ActionRecreer]
	if a == nil || a.Level != manifeste.Double || !slices.Equal(a.Params[0].Choices, []string{"nginx"}) {
		t.Fatalf("catalogue : %+v", a)
	}
	if _, err := a.ValiderParams(map[string]any{"service": "api"}); !errors.Is(err, manifeste.ErrParams) {
		t.Fatalf("service build accepté : %v", err)
	}
	if _, err := a.ValiderParams(map[string]any{"service": "nginx"}); err != nil {
		t.Fatal(err)
	}
}
