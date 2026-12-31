package manifeste

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// Le manifeste de KALOUM-SHOP tel qu'il s'écrira (déploiement compose) : bloc source, build sur les services qui se
// reconstruisent, nginx.reload après le déploiement, sonde « santé Docker » des API internes.
const manifesteSource = `version: 1
project: {name: kaloum-shop}
environments: [production]
source:
  path: /opt/kaloum-shop
  branch: develop
  after_deploy: [nginx.reload]
services:
  - name: api_core
    kind: compose
    compose: [/opt/kaloum-shop/docker-compose.yml, /opt/kaloum-shop/docker-compose.prod.yml]
    env_file: /opt/kaloum-shop/.env.prod
    build: true
    health: {docker: true}
  - name: celery_worker
    kind: compose
    compose: [/opt/kaloum-shop/docker-compose.yml, /opt/kaloum-shop/docker-compose.prod.yml]
    env_file: /opt/kaloum-shop/.env.prod
    build: true
  - name: nginx
    kind: compose
    compose: [/opt/kaloum-shop/docker-compose.yml, /opt/kaloum-shop/docker-compose.prod.yml]
    env_file: /opt/kaloum-shop/.env.prod
actions:
  - id: nginx.reload
    label: Recharger nginx
    level: single
    run: {service: nginx, command: [nginx, -s, reload]}
`

const v2 = "0123456789abcdef0123456789abcdef01234567"

func TestSourceCompose(t *testing.T) {
	m, err := Analyser([]byte(manifesteSource))
	if err != nil {
		t.Fatal(err)
	}
	s := m.Source
	if s.Remote != "origin" || s.Env != "production" || s.Fetch().Minutes() != 5 || s.Sante().Minutes() != 5 {
		t.Fatalf("valeurs par défaut : %+v", s)
	}
	if strings.Join(m.ServicesBuild(), ",") != "api_core,celery_worker" {
		t.Fatalf("services build : %v", m.ServicesBuild())
	}
	if strings.Join(m.ServicesSondables(), ",") != "api_core" {
		t.Fatalf("sondables : %v", m.ServicesSondables())
	}
	cat := m.Catalogue()
	for _, id := range []string{ActionComposeDeploy, ActionComposeRollback} {
		a := cat[id]
		if a == nil || a.Level != Single || !a.DisponibleEn("production") || Differable(a) != nil || InterditeEnProcedure(a) != "" {
			t.Fatalf("%s : %+v", id, a)
		}
	}
	a := cat[ActionComposeDeploy]
	ok := map[string]any{"commit": v2, "services": "api_core,celery_worker", "after_deploy": "nginx.reload"}
	if v, err := a.ValiderParams(ok); err != nil || v["services"] != "api_core,celery_worker" {
		t.Fatalf("paramètres valides refusés : %v %v", v, err)
	}
	for nom, p := range map[string]map[string]any{
		"service sans build":      {"commit": v2, "services": "nginx", "after_deploy": "nginx.reload"},
		"service en double":       {"commit": v2, "services": "api_core,api_core", "after_deploy": "nginx.reload"},
		"liste vide":              {"commit": v2, "services": "", "after_deploy": "nginx.reload"},
		"gestes absents":          {"commit": v2, "services": "api_core"},
		"gestes différents":       {"commit": v2, "services": "api_core", "after_deploy": "nginx.restart"},
		"branche au lieu du SHA":  {"commit": "develop", "services": "api_core", "after_deploy": "nginx.reload"},
		"SHA court":               {"commit": v2[:12], "services": "api_core", "after_deploy": "nginx.reload"},
		"injection dans la liste": {"commit": v2, "services": "api_core;rm -rf /", "after_deploy": "nginx.reload"},
		"paramètre inconnu":       {"commit": v2, "services": "api_core", "after_deploy": "nginx.reload", "branch": "develop"},
		"faute de frappe":         {"commit": v2, "services": "api_core", "after_deploy": "ngnix.reload"},
	} {
		if _, err := a.ValiderParams(p); !errors.Is(err, ErrParams) {
			t.Fatalf("%s : %v", nom, err)
		}
	}
	// « Après le déploiement » : un choix unique et obligatoire (la console le pré-remplit), jamais un texte libre.
	var apres *Param
	for _, p := range a.Params {
		if p.Name == "after_deploy" {
			apres = p
		}
	}
	if apres == nil || apres.Type != TypeChoice || !apres.Required || strings.Join(apres.Choices, "|") != "nginx.reload" {
		t.Fatalf("after_deploy doit être le choix unique déclaré : %+v", apres)
	}
	// Sans bloc source : aucune action compose (un agent ne déploie que ce que son manifeste déclare).
	sans, err := Analyser([]byte(strings.Replace(strings.Replace(manifesteSource, "    build: true\n", "", -1), "source:\n  path: /opt/kaloum-shop\n  branch: develop\n  after_deploy: [nginx.reload]\n", "", 1)))
	if err != nil {
		t.Fatal(err)
	}
	if sans.Catalogue()[ActionComposeDeploy] != nil {
		t.Fatal("core.compose.deploy sans bloc source")
	}
}

func TestSourceRefus(t *testing.T) {
	remplacer := func(ancien, nouveau string) string { return strings.Replace(manifesteSource, ancien, nouveau, 1) }
	for nom, c := range map[string]struct{ yaml, contient string }{
		"build sans source":     {strings.Replace(manifesteSource, "source:\n  path: /opt/kaloum-shop\n  branch: develop\n  after_deploy: [nginx.reload]\n", "", 1), "build demande un bloc source"},
		"chemin relatif":        {remplacer("path: /opt/kaloum-shop", "path: kaloum-shop"), "chemin absolu"},
		"branche invalide":      {remplacer("branch: develop", "branch: ../main"), "source.branch"},
		"remote invalide":       {remplacer("branch: develop", "branch: develop\n  remote: -oProxyCommand"), "source.remote"},
		"geste inconnu":         {remplacer("after_deploy: [nginx.reload]", "after_deploy: [nginx.restart]"), "n'est pas une action déclarée"},
		"geste à deux":          {remplacer("    level: single\n", "    level: double\n"), "exige plus d'une signature"},
		"geste à paramètre":     {remplacer("    run: {service: nginx", "    params: [{name: x, type: string, required: true}]\n    run: {service: nginx"), "a des paramètres"},
		"fetch trop court":      {remplacer("branch: develop", "branch: develop\n  fetch_every: 10s"), "fetch_every"},
		"santé trop longue":     {remplacer("branch: develop", "branch: develop\n  health_timeout: 2h"), "health_timeout"},
		"env inconnu":           {remplacer("branch: develop", "branch: develop\n  env: preproduction"), "source.env"},
		"health docker et http": {remplacer("health: {docker: true}", "health: {docker: true, http: \"http://x/\"}"), "pas les deux"},
		"piles différentes":     {remplacer("    env_file: /opt/kaloum-shop/.env.prod\n    build: true\n  - name: nginx", "    build: true\n  - name: nginx"), "mêmes fichiers compose"},
		"clé inconnue":          {remplacer("branch: develop", "branch: develop\n  tag: v1"), "field tag not found"},
	} {
		_, err := Analyser([]byte(c.yaml))
		if !errors.Is(err, ErrManifeste) || !strings.Contains(err.Error(), c.contient) {
			t.Fatalf("%s : %v", nom, err)
		}
	}
	// Plusieurs environnements : source.env obligatoire (il dit où le déploiement se signe, et où un gel l'arrête).
	plusieurs := strings.Replace(manifesteSource, "environments: [production]", "environments: [production, preproduction]", 1)
	if _, err := Analyser([]byte(plusieurs)); err == nil || !strings.Contains(err.Error(), "source.env obligatoire") {
		t.Fatalf("plusieurs environnements : %v", err)
	}
	m, err := Analyser([]byte(strings.Replace(plusieurs, "branch: develop", "branch: develop\n  env: production", 1)))
	if err != nil || m.Catalogue()[ActionComposeDeploy].DisponibleEn("preproduction") {
		t.Fatalf("env déclaré : %v", err)
	}
}

// Un agent d'avant ce lot décode kantama.yaml strictement (clés inconnues refusées) : il REFUSE un manifeste qui
// déclare source, build ou health.docker, au lieu d'en ignorer une partie. Et son catalogue n'a pas
// core.compose.deploy : un ordre de déploiement compose lui arrive « hors de la liste fermée » (voir ordre).
func TestAncienAgentRefuseLeManifesteCompose(t *testing.T) {
	type serviceAvant struct {
		Name    string          `yaml:"name"`
		Kind    string          `yaml:"kind"`
		Compose FichiersCompose `yaml:"compose"`
		EnvFile FichiersCompose `yaml:"env_file"`
		Health  *struct {
			HTTP   string `yaml:"http"`
			Expect int    `yaml:"expect"`
		} `yaml:"health"`
		Deploy *Deploy `yaml:"deploy"`
	}
	type manifesteAvant struct {
		Version      int            `yaml:"version"`
		Project      Projet         `yaml:"project"`
		Environments []string       `yaml:"environments"`
		Services     []serviceAvant `yaml:"services"`
		Actions      []*Action      `yaml:"actions"`
	}
	for _, cle := range []string{"source", "build", "docker"} {
		dec := yaml.NewDecoder(bytes.NewReader([]byte(manifesteSource)))
		dec.KnownFields(true)
		var m manifesteAvant
		if err := dec.Decode(&m); err == nil || !strings.Contains(err.Error(), "field "+cle+" not found") {
			t.Fatalf("un agent ancien aurait lu %q : %v", cle, err)
		}
	}
}
