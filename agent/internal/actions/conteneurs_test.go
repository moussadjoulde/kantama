package actions

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// Lot N7 : arrêter, démarrer, mettre à l'échelle un service compose déclaré. argv exact, --no-deps, bornes revérifiées.
func TestConteneurs(t *testing.T) {
	x, f, compose := preparer(t)
	x.Manifeste.ServiceNomme("outil").Scale = &manifeste.Echelle{Min: 1, Max: 3}
	base := []string{"compose", "--project-directory", filepath.Dir(compose), "-f", compose}
	for _, c := range []struct {
		action string
		n      int
		fin    []string
	}{
		{manifeste.ActionArreter, 0, []string{"stop", "outil"}},
		{manifeste.ActionDemarrer, 0, []string{"up", "--detach", "--no-deps", "--no-build", "outil"}},
		{manifeste.ActionEchelle, 3, []string{"up", "--detach", "--no-deps", "--no-build", "--scale", "outil=3", "outil"}},
	} {
		avant := len(f.appels)
		if _, err := x.Conteneurs(context.Background(), c.action, "outil", c.n, "ord-n7", (&journal{}).rapport); err != nil {
			t.Fatal(err)
		}
		a := f.appels[avant]
		if a.nom != "docker" || !slices.Equal(a.args, append(append([]string{}, base...), c.fin...)) {
			t.Fatalf("%s : %v", c.action, a.args)
		}
	}
	// Hors bornes, service app, service sans fichier : refusés sans rien lancer.
	avant := len(f.appels)
	for _, c := range []struct {
		action, service string
		n               int
	}{{manifeste.ActionEchelle, "outil", 4}, {manifeste.ActionEchelle, "outil", 0}, {manifeste.ActionArreter, "web", 0}, {manifeste.ActionArreter, "sans_fichier", 0}} {
		if _, err := x.Conteneurs(context.Background(), c.action, c.service, c.n, "ord-x", (&journal{}).rapport); !errors.Is(err, ErrImpossible) {
			t.Fatalf("%+v accepté : %v", c, err)
		}
	}
	if len(f.appels) != avant {
		t.Fatal("une commande est partie")
	}
}

func TestCatalogueConteneurs(t *testing.T) {
	y := "version: 1\nproject: {name: essai}\nenvironments: [production]\nservices:\n" +
		"  - {name: api, kind: compose, compose: c.yml}\n  - {name: worker, kind: compose, compose: c.yml, scale: {min: 1, max: 4}}\n"
	m, err := manifeste.Analyser([]byte(y))
	if err != nil {
		t.Fatal(err)
	}
	c := m.Catalogue()
	if c[manifeste.ActionArreter] == nil || c[manifeste.ActionDemarrer] == nil || c[manifeste.ActionEchelle].Params[0].Choices[0] != "worker" || len(c[manifeste.ActionEchelle].Params[0].Choices) != 1 {
		t.Fatal("catalogue")
	}
	if _, err := c[manifeste.ActionEchelle].ValiderParams(map[string]any{"service": "worker", "replicas": 5}); !errors.Is(err, manifeste.ErrParams) {
		t.Fatalf("5 > max accepté : %v", err)
	}
	if _, err := c[manifeste.ActionEchelle].ValiderParams(map[string]any{"service": "worker", "replicas": 2}); err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"scale: {min: 2, max: 1}", "scale: {min: 0, max: 21}", "scale: {min: -1, max: 2}"} {
		if _, err := manifeste.Analyser([]byte("version: 1\nproject: {name: essai}\nenvironments: [production]\nservices:\n  - {name: w, kind: compose, compose: c.yml, " + s + "}\n")); !errors.Is(err, manifeste.ErrManifeste) {
			t.Fatalf("%s accepté", s)
		}
	}
}

// Essai RÉEL (Docker) : KANTAMA_DOCKER=1 go test ./internal/actions/ -run ConteneursReel -v
// Un projet compose jetable (busybox) : arrêter, démarrer, mettre à 2 conteneurs, revenir à 1.
func TestConteneursReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai réel : KANTAMA_DOCKER=1")
	}
	suffixe := os.Getenv("KANTAMA_ESSAI")
	if suffixe == "" {
		suffixe = "go"
	}
	dir := filepath.Join(t.TempDir(), "kantama-essai-"+suffixe+"-n7")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	f := filepath.Join(dir, "compose.yml")
	if err := os.WriteFile(f, []byte("services:\n  worker:\n    image: busybox:1.37.0\n    command: [sleep, \"3600\"]\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	dc := func(args ...string) string {
		out, _ := exec.Command("docker", append([]string{"compose", "-f", f}, args...)...).CombinedOutput()
		return strings.TrimSpace(string(out))
	}
	if out := dc("up", "-d"); strings.Contains(out, "rror") {
		t.Fatal(out)
	}
	t.Cleanup(func() { dc("down", "-t", "0") })
	m, err := manifeste.Analyser([]byte("version: 1\nproject: {name: essai}\nenvironments: [production]\nservices:\n  - {name: worker, kind: compose, compose: '" + filepath.ToSlash(f) + "', scale: {min: 1, max: 3}}\n"))
	if err != nil {
		t.Fatal(err)
	}
	x := &Executant{Manifeste: m, Base: dir, Cmd: Systeme{}, Grace: 3 * time.Second}
	compter := func(etat string) int {
		n := 0
		for _, l := range strings.Split(dc("ps", "-a", "--format", "{{.State}}", "worker"), "\n") {
			if strings.TrimSpace(l) == etat {
				n++
			}
		}
		return n
	}
	for _, c := range []struct {
		action  string
		n       int
		running int
	}{{manifeste.ActionArreter, 0, 0}, {manifeste.ActionDemarrer, 0, 1}, {manifeste.ActionEchelle, 2, 2}, {manifeste.ActionEchelle, 1, 1}} {
		if _, err := x.Conteneurs(context.Background(), c.action, "worker", c.n, "ord-reel", (&journal{}).rapport); err != nil {
			t.Fatalf("%s : %v", c.action, err)
		}
		if got := compter("running"); got != c.running {
			t.Fatalf("%s %d : %d conteneur(s) en marche, %d attendu(s)", c.action, c.n, got, c.running)
		}
		t.Logf("%s %d : %d en marche", c.action, c.n, c.running)
	}
}

// Surcouche des variables Kantama : en DERNIER -f, avec l'env de l'ordre (recréation) ou le seul env du manifeste
// (mise à l'échelle, sans env) ; absente : rien n'est ajouté.
func TestSurcoucheEnDernier(t *testing.T) {
	x, f, compose := preparer(t)
	sc := filepath.Join(t.TempDir(), manifeste.NomSurcouche)
	envs := []string{}
	x.Surcouche = func(env string) string { envs = append(envs, env); return sc }
	attendu := []string{"compose", "--project-directory", filepath.Dir(compose), "-f", compose, "-f", sc}
	// Deux environnements : sans env d'ordre, aucune surcouche (on ne devine pas).
	if _, err := x.Conteneurs(context.Background(), manifeste.ActionDemarrer, "outil", 0, "ord-s0", (&journal{}).rapport); err != nil {
		t.Fatal(err)
	}
	if a := f.appels[len(f.appels)-1]; slices.Contains(a.args, sc) || len(envs) != 0 {
		t.Fatalf("surcouche devinée : %v %v", a.args, envs)
	}
	x.Manifeste.Environments = []string{"production"}
	if _, err := x.Conteneurs(context.Background(), manifeste.ActionDemarrer, "outil", 0, "ord-s1", (&journal{}).rapport); err != nil {
		t.Fatal(err)
	}
	if a := f.appels[len(f.appels)-1]; !slices.Equal(a.args[:len(attendu)], attendu) || a.args[len(attendu)] != "up" {
		t.Fatalf("mise en route : %v", a.args)
	}
	if _, _, err := x.Recreer(context.Background(), "production", "outil", "ord-s2", (&journal{}).rapport); err != nil {
		t.Fatal(err)
	}
	if a := f.appels[len(f.appels)-1]; !slices.Equal(a.args[:len(attendu)], attendu) || !slices.Contains(a.args, "--force-recreate") {
		t.Fatalf("recréation : %v", a.args)
	}
	if strings.Join(envs, ",") != x.Manifeste.EnvUnique()+",production" {
		t.Fatalf("environnements demandés : %v", envs)
	}
	// Sans variable Kantama : pas de -f en plus.
	x.Surcouche = func(string) string { return "" }
	if _, err := x.Redemarrer(context.Background(), "production", "outil", "ord-s3", (&journal{}).rapport); err != nil {
		t.Fatal(err)
	}
	if a := f.appels[len(f.appels)-1]; slices.Contains(a.args, sc) {
		t.Fatalf("surcouche absente ajoutée : %v", a.args)
	}
}
