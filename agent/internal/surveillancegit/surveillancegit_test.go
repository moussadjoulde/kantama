package surveillancegit

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/connecteurs"
	"kantama/agent/internal/manifeste"
)

const (
	deploye = "1111111111111111111111111111111111111111"
	tete    = "2222222222222222222222222222222222222222"
)

const manifesteTest = `version: 1
project: {name: kaloum-shop}
environments: [production]
source:
  path: /opt/kaloum-shop
  branch: develop
  after_deploy: [nginx.reload]
  watch: {github: github, procedure: mise-en-production}
services:
  - name: api_core
    kind: compose
    compose: [/opt/kaloum-shop/docker-compose.yml, /opt/kaloum-shop/docker-compose.prod.yml]
    build: true
  - name: web
    kind: compose
    compose: [/opt/kaloum-shop/docker-compose.yml, /opt/kaloum-shop/docker-compose.prod.yml]
    build: true
  - name: postgres
    kind: compose
    compose: [/opt/kaloum-shop/docker-compose.yml, /opt/kaloum-shop/docker-compose.prod.yml]
    build: true
  - name: nginx
    kind: compose
    compose: [/opt/kaloum-shop/docker-compose.yml, /opt/kaloum-shop/docker-compose.prod.yml]
actions:
  - id: nginx.reload
    label: Recharger nginx
    level: single
    run: {service: nginx, command: [nginx, -s, reload]}
connectors:
  - {name: github, provider: github, token: GITHUB_TOKEN, repo: exemple-org/kaloum-shop}
procedures:
  - id: mise-en-production
    label: Mettre en production
    steps:
      - action: core.compose.deploy
`

// Les fichiers compose de KALOUM-SHOP (abrégés) : API dans son sous-dossier, site construit depuis la racine du
// monorepo, image dérivée de postgres dans infra/images/postgres (posée par le second fichier).
var composes = map[string]string{
	"/opt/kaloum-shop/docker-compose.yml": `services:
  api_core:
    build:
      context: ./services/api_core
  web:
    build:
      context: .
      dockerfile: apps/web/Dockerfile.dev
  postgres:
    image: postgres:16.16-alpine
`,
	"/opt/kaloum-shop/docker-compose.prod.yml": `services:
  web:
    build:
      context: .
      dockerfile: apps/web/Dockerfile
  postgres:
    build: ./infra/images/postgres
`,
}

func lireCompose(f string) ([]byte, error) {
	if c, ok := composes[f]; ok {
		return []byte(c), nil
	}
	return nil, errors.New("introuvable")
}

// faux : un GitHub d'essai. ci : check runs ; statuts : statuts combinés ; fichiers : fichiers modifiés.
type faux struct {
	mu       sync.Mutex
	tete     string
	runs     []map[string]any
	statuts  []map[string]any
	notes    []map[string]any
	fichiers []string
	panne    bool
	appels   int
}

func (f *faux) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.appels++
	if r.Header.Get("Authorization") != "Bearer jeton-secret" {
		w.WriteHeader(401)
		return
	}
	if f.panne {
		w.WriteHeader(502)
		return
	}
	p := strings.TrimPrefix(r.URL.Path, "/repos/exemple-org/kaloum-shop")
	ecrire := func(v any) { _ = json.NewEncoder(w).Encode(v) }
	switch {
	case p == "/commits/develop":
		ecrire(map[string]any{"sha": f.tete, "html_url": "https://github.com/x/c/" + f.tete,
			"commit": map[string]any{"message": "fix(api): titre du commit\n\ncorps", "author": map[string]any{"name": "Ibrahima"}}})
	case strings.HasSuffix(p, "/check-runs"):
		ecrire(map[string]any{"total_count": len(f.runs), "check_runs": f.runs})
	case strings.HasSuffix(p, "/status"):
		ecrire(map[string]any{"state": "pending", "total_count": len(f.statuts), "statuses": f.statuts})
	case strings.HasSuffix(p, "/annotations"):
		ecrire(f.notes)
	case strings.HasPrefix(p, "/compare/"+deploye+"..."):
		var fs []map[string]any
		for _, x := range f.fichiers {
			fs = append(fs, map[string]any{"filename": x})
		}
		ecrire(map[string]any{"status": "ahead", "files": fs})
	default:
		http.NotFound(w, r)
	}
}

func run(nom, conclusion string, notes int) map[string]any {
	st := "completed"
	if conclusion == "" {
		st = "in_progress"
	}
	return map[string]any{"id": 7, "name": nom, "status": st, "conclusion": conclusion, "html_url": "https://github.com/run/7",
		"output": map[string]any{"annotations_count": notes}}
}

func nouveau(t *testing.T, f *faux) (*Suivi, *[]map[string]any) {
	t.Helper()
	m, err := manifeste.Analyser([]byte(manifesteTest))
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	envoyes := &[]map[string]any{}
	s := &Suivi{
		Manifeste: m, Base: "/opt/kantama",
		Client: &connecteurs.Client{Bases: map[string]string{manifeste.GitHub: srv.URL}, Essais: 1,
			Dormir: func(context.Context, time.Duration) error { return nil }},
		Jeton: func(env, c, n string) (string, bool) {
			return "jeton-secret", env == "production" && c == "github" && n == "GITHUB_TOKEN"
		},
		Deploye:     func(context.Context) (string, error) { return deploye, nil },
		LireFichier: lireCompose,
		Envoyer:     func(m map[string]any) { *envoyes = append(*envoyes, m) },
	}
	return s, envoyes
}

func ci(m map[string]any) CI { return m["ci"].(CI) }

func TestTeteDejaDeployee(t *testing.T) {
	f := &faux{tete: deploye}
	s, envoyes := nouveau(t, f)
	for i := 0; i < 3; i++ {
		if err := s.Passage(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if len(*envoyes) != 1 || (*envoyes)[0]["deployed"] != true || (*envoyes)[0]["type"] != "git_update" {
		t.Fatalf("tête déjà déployée : une seule annonce « deployed » attendue, %v", *envoyes)
	}
}

func TestNouveauCommitCIVerte(t *testing.T) {
	f := &faux{tete: tete, runs: []map[string]any{run("backend (api_core)", "success", 0), run("frontend (web)", "success", 0)},
		fichiers: []string{"services/api_core/app/main.py", "docs/notes.md"}}
	s, envoyes := nouveau(t, f)
	if err := s.Passage(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := s.Passage(context.Background()); err != nil { // même état : aucune nouvelle annonce
		t.Fatal(err)
	}
	if len(*envoyes) != 1 {
		t.Fatalf("une annonce attendue, %d", len(*envoyes))
	}
	m := (*envoyes)[0]
	if m["commit"] != tete || m["previous"] != deploye || m["title"] != "fix(api): titre du commit" || m["author"] != "Ibrahima" ||
		m["procedure"] != "mise-en-production" || m["env"] != "production" || m["after_deploy"] != "nginx.reload" || m["branch"] != "develop" {
		t.Fatalf("message : %v", m)
	}
	if ci(m).Etat != CISucces || strings.Join(m["services"].([]string), ",") != "api_core" {
		t.Fatalf("CI ou services : %v %v", ci(m), m["services"])
	}
	brut, _ := json.Marshal(m)
	if strings.Contains(string(brut), "jeton-secret") {
		t.Fatal("le jeton ne doit jamais partir vers le central")
	}
}

func TestCIRouge(t *testing.T) {
	f := &faux{tete: tete, runs: []map[string]any{run("backend (api_core)", "failure", 0), run("frontend (web)", "success", 0)},
		fichiers: []string{"services/api_core/app/main.py"}}
	s, envoyes := nouveau(t, f)
	if err := s.Passage(context.Background()); err != nil {
		t.Fatal(err)
	}
	c := ci((*envoyes)[0])
	if c.Etat != CIEchec || !strings.Contains(c.Details, "backend (api_core)") || c.URL != "https://github.com/run/7" {
		t.Fatalf("CI rouge : %+v", c)
	}
}

func TestCIAbsenteEtEnCours(t *testing.T) {
	f := &faux{tete: tete, fichiers: []string{"services/api_core/x.py"}}
	s, envoyes := nouveau(t, f)
	if err := s.Passage(context.Background()); err != nil {
		t.Fatal(err)
	}
	if ci((*envoyes)[0]).Etat != CIAbsente {
		t.Fatalf("CI absente : %+v", ci((*envoyes)[0]))
	}
	// Puis une vérification démarre : nouvel état, nouvelle annonce (et une seule).
	f.runs = []map[string]any{run("backend (api_core)", "", 0)}
	_ = s.Passage(context.Background())
	_ = s.Passage(context.Background())
	if len(*envoyes) != 2 || ci((*envoyes)[1]).Etat != CIEnCours {
		t.Fatalf("CI en cours : %v", *envoyes)
	}
}

func TestFacturationBloquee(t *testing.T) {
	f := &faux{tete: tete, runs: []map[string]any{run("backend (api_core)", "failure", 1)},
		notes:    []map[string]any{{"message": "The job was not started because recent account payments have failed or your spending limit needs to be increased."}},
		fichiers: []string{"services/api_core/x.py"}}
	s, envoyes := nouveau(t, f)
	if err := s.Passage(context.Background()); err != nil {
		t.Fatal(err)
	}
	if c := ci((*envoyes)[0]); c.Etat != CIBloquee || !strings.Contains(c.Details, "facturation") {
		t.Fatalf("facturation : %+v", c)
	}
}

func TestServicesDeduits(t *testing.T) {
	m, err := manifeste.Analyser([]byte(manifesteTest))
	if err != nil {
		t.Fatal(err)
	}
	cas := map[string]struct {
		fichiers []string
		attendus string
		raison   string
	}{
		"sous-dossier de l'API":     {[]string{"services/api_core/app/x.py"}, "api_core", "fichier"},
		"dossier du Dockerfile web": {[]string{"apps/web/app/page.tsx"}, "web", "fichier"},
		"fichier commun (lockfile)": {[]string{"pnpm-lock.yaml"}, "web", "fichier"},
		"image dérivée postgres":    {[]string{"infra/images/postgres/Dockerfile"}, "postgres", "fichier"},
		"documentation seule":       {[]string{"docs/a.md", "README.md", ".github/workflows/ci.yml"}, "", "documentation"},
		"fichier compose modifié":   {[]string{"docker-compose.prod.yml"}, "api_core,web,postgres", "compose"},
	}
	for nom, c := range cas {
		got, raison := Deduire(m, "/opt/kantama", lireCompose, c.fichiers)
		if strings.Join(got, ",") != c.attendus || !strings.Contains(raison, c.raison) {
			t.Fatalf("%s : %v (%s)", nom, got, raison)
		}
	}
	// Compose illisible : tous, avec la raison.
	got, raison := Deduire(m, "/opt/kantama", func(string) ([]byte, error) { return nil, errors.New("absent") }, []string{"apps/web/x"})
	if strings.Join(got, ",") != "api_core,web,postgres" || !strings.Contains(raison, "illisibles") {
		t.Fatalf("compose illisible : %v %s", got, raison)
	}
}

func TestErreursSansDoublon(t *testing.T) {
	f := &faux{tete: tete, panne: true, runs: []map[string]any{run("b", "success", 0)}, fichiers: []string{"services/api_core/x.py"}}
	s, envoyes := nouveau(t, f)
	for i := 0; i < 3; i++ {
		if err := s.Passage(context.Background()); err == nil {
			t.Fatal("panne de GitHub : erreur attendue")
		}
	}
	if len(*envoyes) != 0 {
		t.Fatalf("rien ne part pendant la panne : %v", *envoyes)
	}
	f.mu.Lock()
	f.panne = false
	f.mu.Unlock()
	_ = s.Passage(context.Background())
	_ = s.Passage(context.Background())
	if len(*envoyes) != 1 {
		t.Fatalf("une seule annonce après le retour : %d", len(*envoyes))
	}
	// Jeton absent : erreur claire, aucun appel.
	s.Jeton = func(string, string, string) (string, bool) { return "", false }
	if err := s.Passage(context.Background()); err == nil || !strings.Contains(err.Error(), "GITHUB_TOKEN") {
		t.Fatalf("jeton absent : %v", err)
	}
}
