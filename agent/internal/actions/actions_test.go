package actions

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// ── Commandeur factice ──────────────────────────────────────────────────────────

type appel struct {
	nom  string
	args []string
}

type faux struct {
	mu      sync.Mutex
	appels  []appel
	ps      string // réponse de « docker compose ps -q »
	lancer  func(ctx context.Context, ligne func(string, string), argv []string, signaux <-chan string) (int, error)
	signaux chan string
}

func nouveauFaux() *faux { return &faux{ps: "c0ffee\n", signaux: make(chan string, 4)} }

func (f *faux) Executer(ctx context.Context, ligne func(string, string), nom string, args ...string) (int, error) {
	f.mu.Lock()
	f.appels = append(f.appels, appel{nom, args})
	f.mu.Unlock()
	if f.lancer == nil {
		return 0, nil
	}
	return f.lancer(ctx, ligne, append([]string{nom}, args...), f.signaux)
}

func (f *faux) Sortie(_ context.Context, nom string, args ...string) ([]byte, error) {
	f.mu.Lock()
	f.appels = append(f.appels, appel{nom, args})
	f.mu.Unlock()
	switch {
	case slices.Contains(args, "ps"):
		return []byte(f.ps), nil
	case slices.Contains(args, "kantama-arret"):
		f.signaux <- args[len(args)-1]
		return []byte("1\n"), nil
	}
	return nil, nil
}

func (f *faux) executes() []appel {
	f.mu.Lock()
	defer f.mu.Unlock()
	var r []appel
	for _, a := range f.appels {
		if slices.Contains(a.args, "exec") || slices.Contains(a.args, "restart") {
			r = append(r, a)
		}
	}
	return r
}

func (f *faux) arrets() []appel {
	f.mu.Lock()
	defer f.mu.Unlock()
	var r []appel
	for _, a := range f.appels {
		if slices.Contains(a.args, "kantama-arret") {
			r = append(r, a)
		}
	}
	return r
}

// ── Manifeste d'essai ───────────────────────────────────────────────────────────

const yamlEssai = `version: 1
project: {name: essai}
environments: [production, preproduction]
services:
  - {name: outil, kind: compose, compose: compose.yml}
  - {name: sans_fichier, kind: compose, compose: absent.yml}
  - name: web
    kind: app
    deploy: {repo: /tmp/depot, branch: main, port: 3000}
actions:
  - id: outil.repeter
    label: Répéter
    level: single
    params: [{name: texte, type: string, required: true, max_length: 200}]
    run: {service: outil, command: [printf, "[%s]\n", "{texte}"], timeout: 2s}
  - id: outil.attendre
    label: Attendre
    level: single
    run: {service: outil, command: [sleep, "60"], timeout: 50ms}
  - id: web.purger
    label: Purger le cache
    level: single
    run: {service: web, command: [node, scripts/purge.js]}
  - id: perdu.lancer
    label: Sans fichier
    level: single
    run: {service: sans_fichier, command: ["true"]}
`

func preparer(t *testing.T) (*Executant, *faux, string) {
	t.Helper()
	m, err := manifeste.Analyser([]byte(yamlEssai))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "compose.yml"), []byte("services: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f := nouveauFaux()
	x := &Executant{Manifeste: m, Base: dir, Cmd: f, Grace: 50 * time.Millisecond,
		EnLigne: func(env, service string) string {
			if env == "production" && service == "web" {
				return "kantama-essai-production-web-abc"
			}
			return ""
		}}
	return x, f, filepath.Join(dir, "compose.yml")
}

type journal struct {
	mu     sync.Mutex
	lignes [][2]string
}

func (j *journal) rapport(etape, ligne string) {
	j.mu.Lock()
	j.lignes = append(j.lignes, [2]string{etape, ligne})
	j.mu.Unlock()
}

func (j *journal) etape(e string) []string {
	j.mu.Lock()
	defer j.mu.Unlock()
	var r []string
	for _, l := range j.lignes {
		if l[0] == e {
			r = append(r, l[1])
		}
	}
	return r
}

func action(x *Executant, id string) *manifeste.Action { return x.Manifeste.Catalogue()[id] }

// ── Essais ──────────────────────────────────────────────────────────────────────

func TestComposeArgvSansShellEtSortie(t *testing.T) {
	x, f, compose := preparer(t)
	f.lancer = func(_ context.Context, ligne func(string, string), argv []string, _ <-chan string) (int, error) {
		ligne(FluxSortie, "["+argv[len(argv)-1]+"]")
		ligne(FluxErreur, "avertissement")
		return 0, nil
	}
	injection := "x; rm -rf / $(id) `whoami` && echo pwn"
	j := &journal{}
	b, err := x.Executer(context.Background(), Demande{OrdreID: "ord-1", Env: "production", Action: action(x, "outil.repeter"),
		Valeurs: map[string]string{"texte": injection}}, j.rapport)
	if err != nil {
		t.Fatal(err)
	}
	ex := f.executes()
	if len(ex) != 1 {
		t.Fatalf("une exécution attendue, %d", len(ex))
	}
	attendu := []string{"compose", "--project-directory", filepath.Dir(compose), "-f", compose, "exec", "-T", "-e", "KANTAMA_ORDRE=ord-1", "outil", "printf", "[%s]\n", injection}
	if ex[0].nom != "docker" || !slices.Equal(ex[0].args, attendu) {
		t.Fatalf("argv\n  reçu    %q\n  attendu %q", ex[0].args, attendu)
	}
	if b.Code == nil || *b.Code != 0 || b.Lignes != 2 || b.Cible != "compose outil" {
		t.Fatalf("bilan %+v", b)
	}
	if !slices.Equal(b.Commande, []string{"printf", "[%s]\n", injection}) {
		t.Fatalf("commande %q", b.Commande)
	}
	if s := j.etape(EtapeSortie); len(s) != 1 || s[0] != "["+injection+"]" {
		t.Fatalf("sortie %q", s)
	}
	if e := j.etape(EtapeErreur); len(e) != 1 || e[0] != "avertissement" {
		t.Fatalf("erreurs %q", e)
	}
	// La commande affichée garde le paramètre en UN élément entre guillemets.
	if d := j.etape(EtapeDebut); len(d) != 2 || !strings.Contains(d[1], `'x; rm -rf / $(id) `+"`whoami`"+` && echo pwn'`) {
		t.Fatalf("début %q", d)
	}
}

func TestCodeDeSortieNonNul(t *testing.T) {
	x, f, _ := preparer(t)
	f.lancer = func(_ context.Context, ligne func(string, string), _ []string, _ <-chan string) (int, error) {
		ligne(FluxErreur, "printf: erreur")
		return 3, nil
	}
	b, err := x.Executer(context.Background(), Demande{OrdreID: "ord-2", Env: "production", Action: action(x, "outil.repeter"),
		Valeurs: map[string]string{"texte": "a"}}, (&journal{}).rapport)
	if err == nil || err.Error() != "code de sortie 3" || b.Code == nil || *b.Code != 3 {
		t.Fatalf("err=%v bilan=%+v", err, b)
	}
}

func TestDelaiArretPropre(t *testing.T) {
	x, f, _ := preparer(t)
	f.lancer = func(ctx context.Context, _ func(string, string), _ []string, signaux <-chan string) (int, error) {
		select {
		case s := <-signaux: // le processus s'arrête au premier signal
			if s != "TERM" {
				return -1, fmt.Errorf("signal %s", s)
			}
			return 143, nil
		case <-ctx.Done():
			return -1, ctx.Err()
		}
	}
	j := &journal{}
	b, err := x.Executer(context.Background(), Demande{OrdreID: "ord-3", Env: "production", Action: action(x, "outil.attendre")}, j.rapport)
	if err == nil || !strings.Contains(err.Error(), "délai d'exécution dépassé") || !b.DelaiDepasse {
		t.Fatalf("err=%v bilan=%+v", err, b)
	}
	a := f.arrets()
	if len(a) != 1 || a[0].args[len(a[0].args)-1] != "TERM" || !slices.Contains(a[0].args, "container:c0ffee") || !slices.Contains(a[0].args, "KANTAMA_ORDRE=ord-3") {
		t.Fatalf("arrêts %v", a)
	}
	// Le script d'arrêt est fixe : rien de l'ordre n'y est interpolé.
	if !slices.Contains(a[0].args, scriptArret) {
		t.Fatal("script d'arrêt modifié")
	}
	if b.Code == nil || *b.Code != 143 {
		t.Fatalf("code %v", b.Code)
	}
	if len(j.etape(EtapeArret)) < 2 {
		t.Fatalf("arrêt non rapporté : %q", j.etape(EtapeArret))
	}
}

func TestDelaiArretForce(t *testing.T) {
	x, f, _ := preparer(t)
	f.lancer = func(ctx context.Context, _ func(string, string), _ []string, signaux <-chan string) (int, error) {
		for {
			select {
			case s := <-signaux:
				if s == "KILL" {
					return 137, nil
				} // SIGTERM ignoré
			case <-ctx.Done():
				return -1, ctx.Err()
			}
		}
	}
	b, err := x.Executer(context.Background(), Demande{OrdreID: "ord-4", Env: "production", Action: action(x, "outil.attendre")}, (&journal{}).rapport)
	if err == nil || !b.DelaiDepasse {
		t.Fatalf("err=%v", err)
	}
	a := f.arrets()
	if len(a) != 2 || a[0].args[len(a[0].args)-1] != "TERM" || a[1].args[len(a[1].args)-1] != "KILL" {
		t.Fatalf("arrêts %v", a)
	}
	if *b.Code != 137 {
		t.Fatalf("code %d", *b.Code)
	}
}

func TestServiceAppConteneurEnLigne(t *testing.T) {
	x, f, _ := preparer(t)
	b, err := x.Executer(context.Background(), Demande{OrdreID: "ord-5", Env: "production", Action: action(x, "web.purger")}, (&journal{}).rapport)
	if err != nil {
		t.Fatal(err)
	}
	ex := f.executes()
	attendu := []string{"exec", "-e", "KANTAMA_ORDRE=ord-5", "kantama-essai-production-web-abc", "node", "scripts/purge.js"}
	if !slices.Equal(ex[0].args, attendu) || b.Cible != "conteneur kantama-essai-production-web-abc" {
		t.Fatalf("argv %q cible %q", ex[0].args, b.Cible)
	}
	// Rien en ligne en préproduction : impossible, et rien n'est lancé.
	_, err = x.Executer(context.Background(), Demande{OrdreID: "ord-6", Env: "preproduction", Action: action(x, "web.purger")}, (&journal{}).rapport)
	if !errors.Is(err, ErrImpossible) || len(f.executes()) != 1 {
		t.Fatalf("err=%v", err)
	}
}

func TestImpossibleSansFichierOuServiceArrete(t *testing.T) {
	x, f, _ := preparer(t)
	_, err := x.Executer(context.Background(), Demande{OrdreID: "ord-7", Env: "production", Action: action(x, "perdu.lancer")}, (&journal{}).rapport)
	if !errors.Is(err, ErrImpossible) || !strings.Contains(err.Error(), "fichier compose introuvable") {
		t.Fatalf("err=%v", err)
	}
	f.ps = ""
	_, err = x.Executer(context.Background(), Demande{OrdreID: "ord-8", Env: "production", Action: action(x, "outil.repeter"), Valeurs: map[string]string{"texte": "a"}}, (&journal{}).rapport)
	if !errors.Is(err, ErrImpossible) || !strings.Contains(err.Error(), "n'est pas démarré") {
		t.Fatalf("err=%v", err)
	}
	if len(f.executes()) != 0 {
		t.Fatal("rien ne devait être lancé")
	}
}

func TestLignesLimiteesEtFin(t *testing.T) {
	x, f, _ := preparer(t)
	x.LignesMax, x.FinMax = 3, 4
	f.lancer = func(_ context.Context, ligne func(string, string), _ []string, _ <-chan string) (int, error) {
		for i := 1; i <= 10; i++ {
			ligne(FluxSortie, fmt.Sprintf("ligne %d %s", i, strings.Repeat("é", 3000)))
		}
		return 0, nil
	}
	j := &journal{}
	b, err := x.Executer(context.Background(), Demande{OrdreID: "ord-9", Env: "production", Action: action(x, "outil.repeter"), Valeurs: map[string]string{"texte": "a"}}, j.rapport)
	if err != nil {
		t.Fatal(err)
	}
	s := j.etape(EtapeSortie)
	if len(s) != 4 || !strings.Contains(s[3], "sortie tronquée") {
		t.Fatalf("%d lignes transmises", len(s))
	}
	if len(s[0]) > ligneMax+len("…") || !strings.HasSuffix(s[0], "…") {
		t.Fatalf("ligne non coupée : %d octets", len(s[0]))
	}
	if b.Lignes != 10 || len(b.Fin) != 4 || !strings.HasPrefix(b.Fin[3], "ligne 10 ") || len(b.Fin[3]) > ligneFinMax+len("…") {
		t.Fatalf("bilan lignes=%d fin=%d", b.Lignes, len(b.Fin))
	}
}

func TestMasquage(t *testing.T) {
	x, f, _ := preparer(t)
	f.lancer = func(_ context.Context, ligne func(string, string), _ []string, _ <-chan string) (int, error) {
		for _, l := range []string{
			"connexion postgresql://app:Sup3rS3cret@db:5432/app",
			`{"password": "hunter2", "user": "ibrahima"}`,
			"API_KEY=abc123def TOKEN: xyz",
			"Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlZmF1c3Nl",
			"-----BEGIN PRIVATE KEY-----",
			"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
			"-----END PRIVATE KEY-----",
			"ligne ordinaire : 42 paiements rapprochés",
		} {
			ligne(FluxSortie, l)
		}
		return 0, nil
	}
	j := &journal{}
	b, err := x.Executer(context.Background(), Demande{OrdreID: "ord-10", Env: "production", Action: action(x, "outil.repeter"), Valeurs: map[string]string{"texte": "a"}}, j.rapport)
	if err != nil {
		t.Fatal(err)
	}
	tout := strings.Join(j.etape(EtapeSortie), "\n") + strings.Join(b.Fin, "\n")
	for _, secret := range []string{"Sup3rS3cret", "hunter2", "abc123def", "xyz", "eyJhbGci", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"} {
		if strings.Contains(tout, secret) {
			t.Errorf("secret %q transmis", secret)
		}
	}
	for _, garde := range []string{"postgresql://app:••••@db:5432/app", "ibrahima", "ligne ordinaire : 42 paiements rapprochés"} {
		if !strings.Contains(tout, garde) {
			t.Errorf("%q devait rester lisible :\n%s", garde, tout)
		}
	}
}

func TestRedemarrer(t *testing.T) {
	x, f, compose := preparer(t)
	if _, err := x.Redemarrer(context.Background(), "production", "outil", "ord-11", (&journal{}).rapport); err != nil {
		t.Fatal(err)
	}
	if _, err := x.Redemarrer(context.Background(), "production", "web", "ord-12", (&journal{}).rapport); err != nil {
		t.Fatal(err)
	}
	ex := f.executes()
	if !slices.Equal(ex[0].args, []string{"compose", "--project-directory", filepath.Dir(compose), "-f", compose, "restart", "outil"}) || !slices.Equal(ex[1].args, []string{"restart", "kantama-essai-production-web-abc"}) {
		t.Fatalf("%v", ex)
	}
	if _, err := x.Redemarrer(context.Background(), "preproduction", "web", "ord-13", (&journal{}).rapport); !errors.Is(err, ErrImpossible) {
		t.Fatalf("err=%v", err)
	}
}

func TestAfficher(t *testing.T) {
	got := Afficher([]string{"python", "-m", "app.ops", "--ref", "PAY-1", "a b", "it's", "; rm -rf /"})
	want := `python -m app.ops --ref PAY-1 'a b' 'it'\''s' '; rm -rf /'`
	if got != want {
		t.Fatalf("%s", got)
	}
}
