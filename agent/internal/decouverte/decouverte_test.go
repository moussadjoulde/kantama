package decouverte

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// faux : réponses de docker et git selon la commande (clé = arguments joints par des espaces).
type faux map[string]string

func (f faux) executer(_ context.Context, nom string, args ...string) ([]byte, error) {
	cle := nom + " " + strings.Join(args, " ")
	for k, v := range f {
		if strings.HasPrefix(cle, k) {
			if v == "ERREUR" {
				return nil, errors.New("échec simulé")
			}
			if v == "ERREUR-PROPRIO" {
				return nil, errors.New("exit status 128 : fatal: detected dubious ownership in repository at '/srv/boutique'")
			}
			return []byte(v), nil
		}
	}
	return nil, errors.New("commande inattendue : " + cle)
}

const unProjet = `[{"Name":"boutique","Status":"running(3)","ConfigFiles":"/srv/boutique/compose.yml"}]`

const inspectBoutique = `[
 {"Id":"a1","Image":"sha256:web","Config":{"Image":"boutique-web","Labels":{
   "com.docker.compose.project":"boutique","com.docker.compose.service":"web",
   "com.docker.compose.project.working_dir":"/srv/boutique",
   "com.docker.compose.project.config_files":"/srv/boutique/compose.yml,/srv/boutique/compose.prod.yml",
   "com.docker.compose.project.environment_file":"/srv/boutique/.env.prod"},
   "Env":["SECRET_KEY=tres-secret-123","PATH=/usr/bin"],"Healthcheck":{"Test":["CMD","curl","-f","http://localhost/"]}},
  "State":{"Status":"running"}},
 {"Id":"a2","Image":"sha256:cache","Config":{"Image":"redis:7-alpine","Labels":{
   "com.docker.compose.project":"boutique","com.docker.compose.service":"cache",
   "com.docker.compose.project.working_dir":"/srv/boutique"},"Env":["REDIS_PASSWORD=motdepasse"]},
  "State":{"Status":"running"}},
 {"Id":"a3","Image":"sha256:pg","Config":{"Image":"postgres:16-alpine","Labels":{
   "com.docker.compose.project":"boutique","com.docker.compose.service":"base",
   "com.docker.compose.project.working_dir":"/srv/boutique"},
   "Env":["POSTGRES_USER=boutique","POSTGRES_PASSWORD=pg-secret-456","POSTGRES_DB=boutique_db"],
   "Healthcheck":{"Test":["CMD-SHELL","pg_isready"]}},
  "State":{"Status":"running"}}
]`

func lecteurBoutique(git map[string]string) *Lecteur {
	f := faux{
		"docker compose ls": unProjet,
		"docker ps -a -q --no-trunc --filter label=com.docker.compose.project=boutique": "a1\na2\na3\n",
		"docker inspect a1 a2 a3": inspectBoutique,
		"docker image inspect --format {{json .RepoDigests}} sha256:web":   "[]",
		"docker image inspect --format {{json .RepoDigests}} sha256:cache": `["redis@sha256:aa"]`,
		"docker image inspect --format {{json .RepoDigests}} sha256:pg":    `["postgres@sha256:bb"]`,
		// Configuration compose : la clé build fait foi (web construit ; cache et base tirés d'un registre).
		"docker compose -p boutique -f /srv/boutique/compose.yml -f /srv/boutique/compose.prod.yml --project-directory /srv/boutique config --no-interpolate --format json": `{"services":{"web":{"build":{"context":"/srv/boutique"}},"cache":{"image":"redis:7-alpine"},"base":{"image":"postgres:16-alpine"}}}`,
	}
	for k, v := range git {
		f[k] = v
	}
	return &Lecteur{Executer: f.executer}
}

var gitPropre = map[string]string{
	"git -C /srv/boutique rev-parse": "main\n",
	"git -C /srv/boutique status":    "",
	"git -C /srv/boutique remote":    "origin\n",
}

func TestUnProjetAvecSourceEtSauvegarde(t *testing.T) {
	pr, ps, err := lecteurBoutique(gitPropre).Decouvrir(context.Background(), "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(ps) != 1 || pr.Projet != "boutique" || pr.Compose != "boutique" || !pr.Source {
		t.Fatalf("proposition : %+v", pr)
	}
	m, err := manifeste.Analyser([]byte(pr.YAML))
	if err != nil {
		t.Fatalf("manifeste invalide : %v\n%s", err, pr.YAML)
	}
	if m.Source == nil || m.Source.Path != "/srv/boutique" || m.Source.Branch != "main" {
		t.Fatalf("source : %+v", m.Source)
	}
	web := m.ServiceNomme("web")
	if web == nil || !web.Build || len(web.Compose) != 2 || web.Compose[1] != "/srv/boutique/compose.prod.yml" || len(web.EnvFile) != 1 {
		t.Fatalf("web : %+v", web)
	}
	if c := m.ServiceNomme("cache"); c == nil || c.Build || c.Health == nil || !c.Health.Docker {
		t.Fatalf("cache : %+v", c)
	}
	if len(m.Backups) != 1 || m.Backups[0].Database != "boutique_db" || m.Backups[0].User != "boutique" || m.Backups[0].Service != "base" {
		t.Fatalf("sauvegardes : %+v", m.Backups)
	}
	// Aucune valeur de variable, à part les noms POSTGRES_DB / POSTGRES_USER.
	for _, secret := range []string{"tres-secret-123", "motdepasse", "pg-secret-456", "SECRET_KEY", "PASSWORD"} {
		if strings.Contains(pr.YAML, secret) {
			t.Fatalf("valeur ou nom de variable %q dans le manifeste proposé", secret)
		}
	}
	if !strings.Contains(pr.YAML, "pas de healthcheck") {
		t.Fatal("service sans healthcheck non signalé")
	}
}

func TestSansDepotPropreNiSource(t *testing.T) {
	sale := map[string]string{
		"git -C /srv/boutique rev-parse": "main\n",
		"git -C /srv/boutique status":    " M compose.yml\n",
		"git -C /srv/boutique remote":    "origin\n",
	}
	pr, _, err := lecteurBoutique(sale).Decouvrir(context.Background(), "", "boutique-prod", "prod")
	if err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Analyser([]byte(pr.YAML))
	if err != nil {
		t.Fatalf("%v\n%s", err, pr.YAML)
	}
	if pr.Source || m.Source != nil || m.ServiceNomme("web").Build || m.Project.Name != "boutique-prod" || m.Environments[0] != "prod" {
		t.Fatalf("sans source attendu : %+v", pr)
	}
	if !strings.Contains(pr.YAML, "modifications non commitées") {
		t.Fatal("raison de l'absence de source manquante")
	}
	// Dépôt d'un autre compte : git refuse, la raison le dit.
	pr, _, err = lecteurBoutique(map[string]string{"git -C /srv/boutique rev-parse": "ERREUR-PROPRIO"}).Decouvrir(context.Background(), "", "", "")
	if err != nil || pr.Source || !strings.Contains(pr.YAML, "autre compte") {
		t.Fatalf("autre compte : %v %s", err, pr.YAML)
	}
	// Pas de git du tout : même résultat, autre raison.
	pr, _, err = lecteurBoutique(map[string]string{"git ": "ERREUR"}).Decouvrir(context.Background(), "", "", "")
	if err != nil || pr.Source || !strings.Contains(pr.YAML, "n'est pas un dépôt git") {
		t.Fatalf("sans git : %v %+v", err, pr.Source)
	}
}

func TestPlusieursProjets(t *testing.T) {
	f := faux{"docker compose ls": `[{"Name":"b","Status":"running(1)","ConfigFiles":"/b/c.yml"},{"Name":"a","Status":"exited(1)","ConfigFiles":"/a/c.yml"}]`}
	_, ps, err := (&Lecteur{Executer: f.executer}).Decouvrir(context.Background(), "", "", "")
	if !errors.Is(err, ErrPlusieurs) || len(ps) != 2 || ps[0].Nom != "a" {
		t.Fatalf("plusieurs : %v %+v", err, ps)
	}
	_, _, err = (&Lecteur{Executer: f.executer}).Decouvrir(context.Background(), "inconnu", "", "")
	if err == nil || !strings.Contains(err.Error(), "introuvable") {
		t.Fatalf("projet inconnu : %v", err)
	}
	f2 := faux{"docker compose ls": `[]`}
	if _, _, err := (&Lecteur{Executer: f2.executer}).Decouvrir(context.Background(), "", "", ""); !errors.Is(err, ErrAucun) {
		t.Fatalf("aucun : %v", err)
	}
}

func TestPostgresSansVariables(t *testing.T) {
	p := Projet{Nom: "x", Fichiers: []string{"/x/compose.yml"}, Services: []Service{
		{Nom: "db", Image: "postgis/postgis:16-3.4", Postgres: true, Healthcheck: true},
		{Nom: "db2", Image: "postgres:16", Postgres: true, Utilisateur: "app"},
	}}
	pr, err := Proposer(p, Git{}, "", "")
	if err != nil {
		t.Fatalf("%v\n%s", err, pr.YAML)
	}
	m, _ := manifeste.Analyser([]byte(pr.YAML))
	if len(m.Backups) != 2 || m.Backups[0].User != "postgres" || m.Backups[0].Database != "postgres" || m.Backups[1].Database != "app" {
		t.Fatalf("défauts de l'image : %+v", m.Backups)
	}
	if !strings.Contains(pr.YAML, "POSTGRES_USER absent") || !strings.Contains(pr.YAML, "POSTGRES_DB absent") {
		t.Fatal("défauts non signalés")
	}
}

func TestInventaireServicesNonSuivis(t *testing.T) {
	m, err := manifeste.Analyser([]byte("version: 1\nproject: {name: boutique}\nenvironments: [production]\nservices:\n  - {name: web, kind: compose, compose: [/srv/boutique/compose.yml, /srv/boutique/compose.prod.yml], health: {docker: true}}\n"))
	if err != nil {
		t.Fatal(err)
	}
	s := &Suivi{Lecteur: lecteurBoutique(gitPropre), Manifeste: m, Base: "/srv/boutique"}
	d := s.Lire(context.Background())
	ns := d["untracked"].([]map[string]any)
	if len(ns) != 2 || ns[0]["service"] != "base" || ns[1]["service"] != "cache" {
		t.Fatalf("non suivis : %+v", ns)
	}
	p := d["proposal"].(map[string]any)
	if !strings.Contains(p["yaml"].(string), "name: boutique") {
		t.Fatalf("proposition : %+v", p)
	}
	for _, secret := range []string{"tres-secret-123", "motdepasse", "pg-secret-456"} {
		if strings.Contains(p["yaml"].(string), secret) {
			t.Fatal("valeur de variable dans l'inventaire")
		}
	}
}

func TestNoms(t *testing.T) {
	if NomProjet("Ma Boutique_2026") != "ma-boutique-2026" || NomProjet("x") != "projet" {
		t.Fatal(NomProjet("Ma Boutique_2026"), NomProjet("x"))
	}
	if NomSauvegarde("base-2db") != "base-2db" || NomSauvegarde("9x") != "b9x" {
		t.Fatal(NomSauvegarde("9x"))
	}
}

// La découverte se lit en arrière-plan, après l'inventaire de connexion : la première lecture aboutie (et toute
// lecture différente) doit le signaler, sinon le central ne la reçoit qu'à la reconnexion suivante.
func TestChangeeSignaleLaPremiereLectureSeulement(t *testing.T) {
	m, err := manifeste.Analyser([]byte("version: 1\nproject: {name: boutique}\nenvironments: [production]\n"))
	if err != nil {
		t.Fatal(err)
	}
	signaux := make(chan struct{}, 4)
	s := &Suivi{Lecteur: lecteurBoutique(gitPropre), Manifeste: m, Base: "/srv/boutique", Changee: func() { signaux <- struct{}{} }}
	if s.Inventaire() != nil {
		t.Fatal("avant la première lecture : rien à annoncer")
	}
	select {
	case <-signaux:
	case <-time.After(5 * time.Second):
		t.Fatal("première lecture aboutie sans signal")
	}
	if s.Inventaire() == nil {
		t.Fatal("après le signal, la découverte doit être annoncée")
	}
	s.relire() // même résultat (seule la date change) : aucun nouveau signal
	if len(signaux) != 0 {
		t.Fatal("lecture identique signalée")
	}
}
