package observation

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kantama/agent/internal/manifeste"
)

// Deux fichiers empilés : la carte fusionne les services comme Docker Compose, et les conteneurs créés avec la
// pile complète (étiquette config_files « base,prod ») sont reconnus.
func TestTopologieEtConteneursPlusieursFichiers(t *testing.T) {
	dir := t.TempDir()
	ecrire := func(nom, texte string) {
		if err := os.WriteFile(filepath.Join(dir, nom), []byte(texte), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ecrire("docker-compose.yml", "services:\n  api:\n    image: exemple/api:dev\n    depends_on: [db]\n  db:\n    image: postgres:16\n")
	ecrire("docker-compose.prod.yml", "services:\n  api:\n    image: exemple/api:1\n    depends_on: {cache: {condition: service_started}}\n  cache:\n    image: redis:7\n")
	ecrire("kantama.yaml", "version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nservices:\n"+
		"  - {name: api, kind: compose, compose: [docker-compose.yml, docker-compose.prod.yml]}\n"+
		"  - {name: db, kind: compose, compose: [docker-compose.yml, docker-compose.prod.yml]}\n")
	m, err := manifeste.Charger(filepath.Join(dir, "kantama.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(dir, "docker-compose.yml") + "," + filepath.Join(dir, "docker-compose.prod.yml")
	f := &faux{reponses: map[string][2]string{
		"info": {`{"NCPU":2,"MemTotal":1073741824,"OperatingSystem":"Ubuntu 24.04","ServerVersion":"27.3.1"}`, ""},
		"ps": {strings.ReplaceAll(psLigne("aaa111aaa111aaa1", "kaloum-shop-api-1", "exemple/api:1", "com.docker.compose.service=api,com.docker.compose.project.config_files="+config)+
			psLigne("ccc333ccc333ccc3", "autre-api-1", "exemple/api:1", "com.docker.compose.service=api,com.docker.compose.project.config_files=/ailleurs/compose.yml"), `\`, `\\`), ""},
	}}
	o := &Observateur{Manifeste: m, Base: dir, Docker: f}
	tp := o.Topologie(context.Background())
	if len(tp.Compose) != 3 {
		t.Fatalf("un nœud par service, fichiers fusionnés : %+v", tp.Compose)
	}
	api := tp.Compose[0]
	if api.Service != "api" || api.Image != "exemple/api:1" || strings.Join(api.Depend, ",") != "cache,db" || api.Fichier != "docker-compose.yml" ||
		strings.Join(api.Fichiers, ",") != "docker-compose.yml,docker-compose.prod.yml" || !api.Declare {
		t.Fatalf("api : %+v", api)
	}
	if tp.Compose[1].Service != "cache" || tp.Compose[1].Fichier != "docker-compose.prod.yml" || tp.Compose[1].Declare {
		t.Fatalf("cache : %+v", tp.Compose[1])
	}
	if len(tp.Conteneurs) != 1 || tp.Conteneurs[0].Nom != "kaloum-shop-api-1" {
		t.Fatalf("conteneurs : %+v", tp.Conteneurs)
	}
}

// `docker ps` ne protège pas les virgules des valeurs : la liste des fichiers d'un projet reste entière.
func TestEtiquettesValeurAVirgules(t *testing.T) {
	e := etiquettes("com.docker.compose.project.config_files=/opt/kaloum-shop/docker-compose.yml,/opt/kaloum-shop/docker-compose.prod.yml,com.docker.compose.service=api,vide=")
	if e["com.docker.compose.project.config_files"] != "/opt/kaloum-shop/docker-compose.yml,/opt/kaloum-shop/docker-compose.prod.yml" ||
		e["com.docker.compose.service"] != "api" || len(e) != 3 {
		t.Fatalf("étiquettes : %q", e)
	}
}
