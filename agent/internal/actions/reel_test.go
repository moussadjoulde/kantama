package actions

// Essai RÉEL (Docker requis) : KANTAMA_DOCKER=1 go test ./internal/actions/ -run Reel -v
//
// Crée son propre projet compose « kantama-essai-<KANTAMA_ESSAI>-actions » (busybox) et un conteneur
// « app » à part, puis les retire. Ne touche à aucun autre conteneur.

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

func docker(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s : %v\n%s", strings.Join(args, " "), err, out)
	}
	return string(out)
}

type sortieReelle struct {
	mu     sync.Mutex
	lignes [][2]string
}

func (s *sortieReelle) rapport(e, l string) {
	s.mu.Lock()
	s.lignes = append(s.lignes, [2]string{e, l})
	s.mu.Unlock()
}

func (s *sortieReelle) de(e string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var r []string
	for _, l := range s.lignes {
		if l[0] == e {
			r = append(r, l[1])
		}
	}
	return r
}

func TestActionsReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai réel : KANTAMA_DOCKER=1")
	}
	suffixe := os.Getenv("KANTAMA_ESSAI")
	if suffixe == "" {
		suffixe = "go"
	}
	projet := "kantama-essai-" + suffixe + "-actions"
	app := "kantama-essai-" + suffixe + "-app"
	dir := t.TempDir()
	compose := filepath.Join(dir, "compose.yml")
	contenu := fmt.Sprintf("name: %s\nservices:\n  outil:\n    image: %s\n    command: [sleep, \"86400\"]\n", projet, ImageArret)
	if err := os.WriteFile(compose, []byte(contenu), 0o600); err != nil {
		t.Fatal(err)
	}
	docker(t, "compose", "-f", compose, "up", "-d", "--quiet-pull")
	t.Cleanup(func() {
		_ = exec.Command("docker", "compose", "-f", compose, "down", "-t", "0", "--remove-orphans").Run()
	})
	_ = exec.Command("docker", "rm", "-f", app).Run()
	docker(t, "run", "-d", "--name", app, ImageArret, "sleep", "86400")
	t.Cleanup(func() { _ = exec.Command("docker", "rm", "-f", app).Run() })

	yaml := fmt.Sprintf(`version: 1
project: {name: essai}
environments: [production]
services:
  - {name: outil, kind: compose, compose: %q}
  - name: web
    kind: app
    deploy: {repo: /tmp/depot, branch: main, port: 3000}
actions:
  - id: outil.lister
    label: Lister
    level: single
    run: {service: outil, command: [ls, -1, /etc]}
  - id: outil.echouer
    label: Échouer
    level: single
    run: {service: outil, command: [ls, /nexistepas]}
  - id: outil.attendre
    label: Attendre
    level: single
    run: {service: outil, command: [sleep, "47"], timeout: 2s}
  - id: outil.tetu
    label: Ignorer SIGTERM
    level: single
    run: {service: outil, command: [sh, -c, "trap '' TERM; sleep 48"], timeout: 2s}
  - id: outil.repeter
    label: Répéter
    level: single
    params: [{name: texte, type: string, required: true, max_length: 200}]
    run: {service: outil, command: [printf, "[%%s]\n", "{texte}"]}
  - id: web.saluer
    label: Saluer
    level: single
    run: {service: web, command: [echo, bonjour, depuis, web]}
`, compose)
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	x := &Executant{Manifeste: m, Base: dir, Cmd: Systeme{}, Grace: 3 * time.Second,
		EnLigne: func(env, service string) string {
			if service == "web" {
				return app
			}
			return ""
		}}
	lancer := func(id string, valeurs map[string]string) (Bilan, error, *sortieReelle) {
		s := &sortieReelle{}
		b, err := x.Executer(context.Background(), Demande{OrdreID: "ord-reel-" + strings.ReplaceAll(id, ".", "-"), Env: "production",
			Action: m.Catalogue()[id], Valeurs: valeurs}, s.rapport)
		t.Logf("%s → code %s, %d ligne(s), %s, err=%v", id, CodeTexte(b.Code), b.Lignes, b.Duree.Round(time.Millisecond), err)
		return b, err, s
	}
	processus := func() string {
		return docker(t, "compose", "-f", compose, "exec", "-T", "outil", "ps", "-o", "pid,args")
	}

	t.Run("succès avec sortie", func(t *testing.T) {
		b, err, s := lancer("outil.lister", nil)
		if err != nil || b.Code == nil || *b.Code != 0 {
			t.Fatalf("err=%v", err)
		}
		if !strings.Contains(strings.Join(s.de(EtapeSortie), "\n"), "passwd") || b.Lignes < 3 {
			t.Fatalf("sortie %q", s.de(EtapeSortie))
		}
	})

	t.Run("échec code non nul", func(t *testing.T) {
		b, err, s := lancer("outil.echouer", nil)
		if err == nil || b.Code == nil || *b.Code == 0 || !strings.Contains(err.Error(), "code de sortie") {
			t.Fatalf("err=%v code=%v", err, b.Code)
		}
		if e := strings.Join(s.de(EtapeErreur), "\n"); !strings.Contains(e, "nexistepas") {
			t.Fatalf("stderr %q", e)
		}
	})

	t.Run("délai dépassé, arrêt propre", func(t *testing.T) {
		debut := time.Now()
		b, err, s := lancer("outil.attendre", nil)
		if err == nil || !b.DelaiDepasse || time.Since(debut) > 15*time.Second {
			t.Fatalf("err=%v délai=%v en %s", err, b.DelaiDepasse, time.Since(debut))
		}
		if a := strings.Join(s.de(EtapeArret), "\n"); !strings.Contains(a, "SIGTERM envoyé à 1 processus") || strings.Contains(a, "SIGKILL") {
			t.Fatalf("arrêt : %q", a)
		}
		if p := processus(); strings.Contains(p, "sleep 47") {
			t.Fatalf("le processus tourne encore dans le conteneur :\n%s", p)
		}
	})

	t.Run("délai dépassé, SIGTERM ignoré, arrêt forcé", func(t *testing.T) {
		b, err, s := lancer("outil.tetu", nil)
		if err == nil || !b.DelaiDepasse {
			t.Fatalf("err=%v", err)
		}
		if a := strings.Join(s.de(EtapeArret), "\n"); !strings.Contains(a, "SIGKILL envoyé à") {
			t.Fatalf("arrêt : %q", a)
		}
		if p := processus(); strings.Contains(p, "sleep 48") {
			t.Fatalf("le processus tourne encore dans le conteneur :\n%s", p)
		}
	})

	t.Run("injection : un seul argument littéral", func(t *testing.T) {
		injection := "x; rm -rf / $(id) `whoami` && echo PWNED | cat /etc/passwd"
		b, err, s := lancer("outil.repeter", map[string]string{"texte": injection})
		if err != nil {
			t.Fatal(err)
		}
		if out := s.de(EtapeSortie); len(out) != 1 || out[0] != "["+injection+"]" || b.Lignes != 1 {
			t.Fatalf("sortie %q", out)
		}
		docker(t, "compose", "-f", compose, "exec", "-T", "outil", "ls", "/bin/sh", "/etc/passwd") // rien n'a été effacé
	})

	t.Run("masquage", func(t *testing.T) {
		_, err, s := lancer("outil.repeter", map[string]string{"texte": "password=hunter2"})
		if err != nil {
			t.Fatal(err)
		}
		if out := s.de(EtapeSortie); len(out) != 1 || out[0] != "[password=••••]" {
			t.Fatalf("sortie %q", out)
		}
	})

	t.Run("service app : conteneur en ligne", func(t *testing.T) {
		b, err, s := lancer("web.saluer", nil)
		if err != nil || b.Cible != "conteneur "+app {
			t.Fatalf("err=%v cible=%s", err, b.Cible)
		}
		if out := s.de(EtapeSortie); len(out) != 1 || out[0] != "bonjour depuis web" {
			t.Fatalf("sortie %q", out)
		}
	})

	t.Run("core.service.restart", func(t *testing.T) {
		avant := docker(t, "inspect", "-f", "{{.State.StartedAt}}", app)
		for _, svc := range []string{"outil", "web"} {
			s := &sortieReelle{}
			if b, err := x.Redemarrer(context.Background(), "production", svc, "ord-reel-restart-"+svc, s.rapport); err != nil || *b.Code != 0 {
				t.Fatalf("%s : %v", svc, err)
			}
		}
		if apres := docker(t, "inspect", "-f", "{{.State.StartedAt}}", app); apres == avant {
			t.Fatal("le conteneur app n'a pas redémarré")
		}
	})
}
