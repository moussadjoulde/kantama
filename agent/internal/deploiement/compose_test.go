package deploiement

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// Déploiement compose avec un VRAI Git (dépôt « distant » nu, clone de travail sur develop) et un Docker simulé :
// chaque refus laisse l'arbre intact, le placement passe par `git reset --keep`, rien d'autre que les services signés
// n'est reconstruit, l'échec après la reconstruction ne revient pas en arrière seul.

// dockerFactice : git passe au vrai système ; docker est simulé (up et ps).
type dockerFactice struct {
	mu      sync.Mutex
	vrai    Systeme
	appels  [][]string
	echecUp error
	etats   map[string]string // service → sortie de « compose ps --format json »
	gestes  []string
}

func (f *dockerFactice) Lancer(ctx context.Context, ligne func(string), nom string, args ...string) error {
	if nom != "docker" {
		return f.vrai.Lancer(ctx, ligne, nom, args...)
	}
	f.mu.Lock()
	f.appels = append(f.appels, args)
	f.mu.Unlock()
	for i := range 3 {
		ligne(fmt.Sprintf("#%d construction", i))
	}
	return f.echecUp
}

func (f *dockerFactice) Sortie(ctx context.Context, nom string, args ...string) ([]byte, error) {
	if nom != "docker" {
		return f.vrai.Sortie(ctx, nom, args...)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.appels = append(f.appels, args)
	if slices.Contains(args, "ps") {
		return []byte(f.etats[args[len(args)-1]]), nil
	}
	return nil, nil
}

type pileEssai struct {
	t                      *testing.T
	distant, travail       string
	p                      *Pile
	cmd                    *dockerFactice
	v1, v2, horsBranche    string
	lignes                 []string
	compose, prod, envProd string
}

func gitDans(t *testing.T, dir string, args ...string) string {
	t.Helper()
	// Même configuration que le git de l'agent (sans -c core.autocrlf) : sinon, sous Windows, les deux verraient des
	// fins de ligne différentes.
	c := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=Essai", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false"}, args...)...)
	out, err := c.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v : %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func nouvellePileEssai(t *testing.T, apres ...string) *pileEssai {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git absent")
	}
	racine := t.TempDir()
	e := &pileEssai{t: t, distant: filepath.Join(racine, "distant.git"), travail: filepath.Join(racine, "pile")}
	gitDans(t, racine, "init", "--quiet", "--bare", "--initial-branch", "develop", e.distant)
	gitDans(t, racine, "clone", "--quiet", e.distant, e.travail)
	ecrire := func(nom, texte string) {
		if err := os.WriteFile(filepath.Join(e.travail, nom), []byte(texte), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	ecrire(".gitignore", ".env.prod\n")
	ecrire("docker-compose.yml", "services:\n  api: {build: ./api}\n  web: {build: ./web}\n  nginx: {image: nginx}\n")
	ecrire("docker-compose.prod.yml", "services:\n  api: {environment: {PROD: \"1\"}}\n")
	ecrire("version", "v1\n")
	gitDans(t, e.travail, "checkout", "--quiet", "-b", "develop")
	gitDans(t, e.travail, "add", ".")
	gitDans(t, e.travail, "commit", "--quiet", "-m", "v1 : première version")
	e.v1 = gitDans(t, e.travail, "rev-parse", "HEAD")
	gitDans(t, e.travail, "push", "--quiet", "-u", "origin", "develop")
	e.envProd = filepath.Join(e.travail, ".env.prod")
	ecrire(".env.prod", "SECRET=1\n")
	// v2 poussée sur origin/develop depuis un autre clone (le serveur ne l'a pas encore).
	autre := filepath.Join(racine, "poste")
	gitDans(t, racine, "clone", "--quiet", "--branch", "develop", e.distant, autre)
	_ = os.WriteFile(filepath.Join(autre, "version"), []byte("v2\n"), 0o644)
	gitDans(t, autre, "commit", "--quiet", "-am", "v2 : nouvelle version")
	e.v2 = gitDans(t, autre, "rev-parse", "HEAD")
	gitDans(t, autre, "push", "--quiet", "origin", "develop")
	// Un commit poussé sur une autre branche : jamais déployable.
	gitDans(t, autre, "checkout", "--quiet", "-b", "essai")
	_ = os.WriteFile(filepath.Join(autre, "version"), []byte("essai\n"), 0o644)
	gitDans(t, autre, "commit", "--quiet", "-am", "branche d'essai")
	e.horsBranche = gitDans(t, autre, "rev-parse", "HEAD")
	gitDans(t, autre, "push", "--quiet", "origin", "essai")

	e.compose, e.prod = filepath.Join(e.travail, "docker-compose.yml"), filepath.Join(e.travail, "docker-compose.prod.yml")
	pile := fmt.Sprintf("compose: [%q, %q]\n    env_file: %q", filepath.ToSlash(e.compose), filepath.ToSlash(e.prod), filepath.ToSlash(e.envProd))
	yaml := fmt.Sprintf(`version: 1
project: {name: kaloum-shop}
environments: [production]
source: {path: %q, branch: develop, after_deploy: [%s]}
services:
  - name: api
    kind: compose
    %s
    build: true
  - name: web
    kind: compose
    %s
    build: true
  - name: nginx
    kind: compose
    %s
actions:
  - id: nginx.reload
    label: Recharger nginx
    level: single
    run: {service: nginx, command: [nginx, -s, reload]}
`, filepath.ToSlash(e.travail), strings.Join(apres, ", "), pile, pile, pile)
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	sain := `{"Name":"pile-%s-1","Service":"%s","State":"running","Health":"healthy"}`
	e.cmd = &dockerFactice{etats: map[string]string{"api": fmt.Sprintf(sain, "api", "api"), "web": fmt.Sprintf(sain, "web", "web")}}
	e.p = &Pile{Manifeste: m, Base: racine, Dossier: filepath.Join(racine, "etat"), Cmd: e.cmd, Pas: 10 * time.Millisecond, LignesMax: 2}
	e.p.Geste = func(_ context.Context, env, action, ordreID string, rapport Rapport) error {
		e.cmd.gestes = append(e.cmd.gestes, action+"@"+ordreID)
		rapport("sortie", "signal process started")
		return nil
	}
	return e
}

func (e *pileEssai) deployer(commit string, retour bool, services ...string) (BilanCompose, error) {
	e.lignes = nil
	return e.p.Deployer(context.Background(), DemandeCompose{Env: "production", Commit: commit, Services: services, Retour: retour, OrdreID: "ord_" + commit[:6]},
		func(etape, l string) { e.lignes = append(e.lignes, etape+"|"+l) })
}

func (e *pileEssai) head() string { return gitDans(e.t, e.travail, "rev-parse", "HEAD") }

func (e *pileEssai) ups() [][]string {
	var l [][]string
	for _, a := range e.cmd.appels {
		if slices.Contains(a, "up") {
			l = append(l, a)
		}
	}
	return l
}

func TestComposeDeploieUnCommitDeLaBranche(t *testing.T) {
	e := nouvellePileEssai(t, "nginx.reload")
	// L'inventaire avant tout fetch : l'arbre sur v1, propre, sur develop.
	st := e.p.Etat(context.Background(), false)
	if st.Head == nil || st.Head.SHA != e.v1 || !st.OnBranch || st.Modified != 0 || st.Env != "production" || strings.Join(st.Services, ",") != "api,web" {
		t.Fatalf("état initial : %+v", st)
	}
	// Commits proposés : après un fetch, v2 est en tête de origin/develop.
	st = e.p.Etat(context.Background(), true)
	if len(st.Commits) != 2 || st.Commits[0].SHA != e.v2 || st.Commits[0].Sujet != "v2 : nouvelle version" || st.FetchedAt == 0 || st.Error != "" {
		t.Fatalf("commits proposés : %+v", st)
	}
	_ = os.WriteFile(filepath.Join(e.travail, "non-suivi.txt"), []byte("garde-moi\n"), 0o644)

	b, err := e.deployer(e.v2, false, "api")
	if err != nil {
		t.Fatalf("déploiement : %v\n%s", err, strings.Join(e.lignes, "\n"))
	}
	if e.head() != e.v2 || gitDans(t, e.travail, "symbolic-ref", "HEAD") != "refs/heads/develop" {
		t.Fatalf("arbre sur %s, attendu %s sur develop", e.head(), e.v2)
	}
	if data, _ := os.ReadFile(filepath.Join(e.travail, "non-suivi.txt")); string(data) != "garde-moi\n" {
		t.Fatal("un fichier non suivi a été touché")
	}
	if data, _ := os.ReadFile(e.envProd); string(data) != "SECRET=1\n" {
		t.Fatal(".env.prod (ignoré par git) a été touché")
	}
	// Une seule reconstruction, des seuls services signés, avec les deux fichiers compose et .env.prod.
	ups := e.ups()
	if len(ups) != 1 {
		t.Fatalf("reconstructions : %v", ups)
	}
	attendu := []string{"compose", "--project-directory", filepath.Dir(e.compose), "-f", e.compose, "-f", e.prod, "--env-file", e.envProd, "up", "--detach", "--build", "--no-deps", "api"}
	if !slices.Equal(ups[0], attendu) {
		t.Fatalf("argv : %q\nattendu %q", ups[0], attendu)
	}
	if b.Phase != PhaseTermine || !b.Moved || b.Previous != e.v1 || len(b.Health) != 1 || !b.Health[0].Healthy || len(b.After) != 1 || b.After[0].Status != "succeeded" {
		t.Fatalf("bilan : %+v", b)
	}
	if strings.Join(e.cmd.gestes, ",") != "nginx.reload@ord_"+e.v2[:6] {
		t.Fatalf("gestes : %v", e.cmd.gestes)
	}
	tronque := false
	for _, l := range e.lignes {
		tronque = tronque || strings.Contains(l, "sortie tronquée")
	}
	if !tronque || len(b.Fin) != 3 {
		t.Fatalf("sortie de la reconstruction : %v / fin %v", e.lignes, b.Fin)
	}
	// Enregistré : v2 réussi, v1 trouvé avant ; les deux sont des cibles de retour arrière.
	h := e.p.Historique()
	if len(h) != 1 || h[0].Commit != e.v2 || h[0].Previous != e.v1 || h[0].Status != "succeeded" || h[0].Subject != "v2 : nouvelle version" {
		t.Fatalf("historique : %+v", h)
	}
	if c := CiblesRetour(h); !slices.Equal(c, []string{e.v2, e.v1}) {
		t.Fatalf("cibles de retour : %v", c)
	}
	// Retour arrière vers v1 (déjà déployé avant) : permis ; un `git pull` à la main reste possible ensuite.
	if _, err := e.deployer(e.v1, true, "api", "web"); err != nil {
		t.Fatalf("retour arrière : %v", err)
	}
	if e.head() != e.v1 {
		t.Fatal("le retour arrière n'a pas replacé l'arbre")
	}
	gitDans(t, e.travail, "pull", "--quiet", "--ff-only")
	if e.head() != e.v2 {
		t.Fatal("git pull à la main impossible après le retour arrière")
	}
}

func TestComposeRefusSansRienToucher(t *testing.T) {
	e := nouvellePileEssai(t)
	cas := []struct {
		nom      string
		avant    func()
		commit   func() string
		retour   bool
		services []string
		contient string
	}{
		{"commit hors de la branche", func() { gitDans(t, e.travail, "fetch", "--quiet", "origin", "essai") }, func() string { return e.horsBranche }, false, []string{"api"}, "n'est pas sur origin/develop"},
		{"retour vers un commit jamais déployé", nil, func() string { return e.v2 }, true, []string{"api"}, "n'est pas un déploiement enregistré"},
		{"service sans build", nil, func() string { return e.v2 }, false, []string{"nginx"}, "absent de la liste build"},
		{"arbre modifié", func() { _ = os.WriteFile(filepath.Join(e.travail, "version"), []byte("modifié à la main\n"), 0o644) },
			func() string { return e.v2 }, false, []string{"api"}, "arbre modifié"},
		{"autre branche", func() {
			if data, _ := os.ReadFile(filepath.Join(e.travail, "version")); string(data) != "modifié à la main\n" {
				t.Fatalf("modification locale perdue : %q", data)
			}
			gitDans(t, e.travail, "checkout", "--quiet", "--", "version")
			gitDans(t, e.travail, "checkout", "--quiet", "-b", "correctif")
		}, func() string { return e.v2 }, false, []string{"api"}, "n'est pas sur la branche develop (sur correctif)"},
	}
	for _, c := range cas {
		if c.avant != nil {
			c.avant()
		}
		head := e.head()
		b, err := e.deployer(c.commit(), c.retour, c.services...)
		if err == nil || !strings.Contains(err.Error(), c.contient) {
			t.Fatalf("%s : %v", c.nom, err)
		}
		if e.head() != head || len(e.ups()) != 0 || b.Touche() {
			t.Fatalf("%s : quelque chose a été touché (HEAD %s, up %v, phase %s)", c.nom, e.head(), e.ups(), b.Phase)
		}
	}
	if len(e.p.Historique()) != 0 {
		t.Fatal("un refus a été enregistré comme un déploiement")
	}
}

func TestComposeEchecApresReconstructionSansRetourSeul(t *testing.T) {
	e := nouvellePileEssai(t, "nginx.reload")
	e.cmd.etats["api"] = `[{"Name":"pile-api-1","Service":"api","State":"running","Health":"unhealthy"}]` // ancien format : un tableau
	_, err := e.deployer(e.v2, false, "api")
	if err == nil || !strings.Contains(err.Error(), "unhealthy") || !strings.Contains(err.Error(), "revenir à "+e.v1[:12]) {
		t.Fatalf("échec attendu : %v", err)
	}
	if e.head() != e.v2 || len(e.cmd.gestes) != 0 {
		t.Fatalf("l'agent a reculé seul ou lancé un geste : HEAD %s, gestes %v", e.head(), e.cmd.gestes)
	}
	h := e.p.Historique()
	if len(h) != 1 || h[0].Status != "failed" || h[0].Phase != PhaseSante || h[0].Previous != e.v1 {
		t.Fatalf("historique : %+v", h)
	}
	// v1 (trouvé avant) est une cible de retour ; v2 (en échec) n'en est pas une.
	if c := CiblesRetour(h); !slices.Equal(c, []string{e.v1}) {
		t.Fatalf("cibles : %v", c)
	}
	// La reconstruction elle-même en échec : même règle.
	e.cmd.echecUp = errors.New("docker up : exit status 1")
	e.cmd.etats["api"] = `{"Name":"pile-api-1","Service":"api","State":"running","Health":"healthy"}`
	if _, err := e.deployer(e.v1, true, "api"); err == nil || !strings.Contains(err.Error(), "reconstruction en échec") {
		t.Fatalf("échec de reconstruction : %v", err)
	}
}

func TestComposeAttenteBorneeEtStarting(t *testing.T) {
	e := nouvellePileEssai(t)
	e.cmd.etats["api"] = `{"Name":"pile-api-1","Service":"api","State":"running","Health":"starting"}`
	f, v, err := e.p.pile("production")
	if err != nil {
		t.Fatal(err)
	}
	_, err = e.p.attendreSante(context.Background(), f, v, []string{"api"}, 50*time.Millisecond, func(string) {})
	if err == nil || !strings.Contains(err.Error(), "toujours pas sains") {
		t.Fatalf("attente bornée : %v", err)
	}
	// Sans healthcheck : « running » suffit.
	e.cmd.etats["api"] = `{"Name":"pile-api-1","Service":"api","State":"running","Health":""}`
	if s, err := e.p.attendreSante(context.Background(), f, v, []string{"api"}, time.Second, func(string) {}); err != nil || !s[0].Healthy {
		t.Fatalf("sans healthcheck : %v %+v", err, s)
	}
}

// Surcouche des variables Kantama : la reconstruction et les relevés d'état la passent en DERNIER -f (env de l'ordre).
func TestComposeSurcoucheEnDernier(t *testing.T) {
	e := nouvellePileEssai(t)
	sc := filepath.Join(t.TempDir(), manifeste.NomSurcouche)
	demande := ""
	e.p.Surcouche = func(env string) string { demande = env; return sc }
	e.cmd.etats["api"] = `{"Name":"pile-api-1","Service":"api","State":"running","Health":"healthy"}`
	if _, err := e.deployer(e.v1, false, "api"); err != nil {
		t.Fatal(err)
	}
	ups := e.ups()
	if len(ups) != 1 || demande != "production" {
		t.Fatalf("up : %v (env %q)", ups, demande)
	}
	dernier := ""
	for i, a := range ups[0] {
		if a == "-f" && i+1 < len(ups[0]) {
			dernier = ups[0][i+1]
		}
	}
	if dernier != sc {
		t.Fatalf("surcouche pas en dernier -f : %v", ups[0])
	}
}
