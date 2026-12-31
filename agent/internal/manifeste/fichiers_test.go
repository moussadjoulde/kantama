package manifeste

import (
	"bytes"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

const manifesteFichiers = `version: 1
project: {name: kaloum-shop}
environments: [production, preproduction]
services:
  - {name: nginx, kind: compose, compose: /opt/kaloum-shop/docker-compose.yml}
config_files:
  - id: securite
    label: En-têtes de sécurité (nginx)
    path: /opt/kaloum-shop/infra/nginx/securite.conf
    test: {service: nginx, command: [nginx, -t], timeout: 30s}
    reload: {service: nginx, command: [nginx, -s, reload], timeout: 30s}
  - id: geo
    label: Plages Cloudflare (lecture seule)
    path: /opt/kaloum-shop/infra/nginx/cloudflare_geo.conf
    env: preproduction
`

func TestFichiersDeclares(t *testing.T) {
	m, err := Analyser([]byte(manifesteFichiers))
	if err != nil {
		t.Fatal(err)
	}
	if f := m.FichierNomme("securite"); f == nil || f.Env != "production" || !f.Modifiable() || f.Test.Delai().String() != "30s" {
		t.Fatalf("securite : %+v", f)
	}
	if f := m.FichierNomme("geo"); f == nil || f.Modifiable() || f.Env != "preproduction" {
		t.Fatalf("geo : %+v", f)
	}
	a := m.Catalogue()[ActionConfig]
	if a == nil || strings.Join(a.Params[0].Choices, ",") != "securite" || a.NiveauEn("production") != Double || a.NiveauEn("preproduction") != Single {
		t.Fatalf("core.config.apply : %+v", a)
	}
	e := strings.Repeat("a", 64)
	if _, err := a.ValiderParams(map[string]any{"file": "securite", "sha256": e, "previous_sha256": e}); err == nil {
		t.Fatal("contenu identique à l'actuel accepté")
	}
	if _, err := a.ValiderParams(map[string]any{"file": "geo", "sha256": e, "previous_sha256": strings.Repeat("b", 64)}); err == nil {
		t.Fatal("fichier sans test accepté")
	}
	if Differable(a) == nil || InterditeEnProcedure(a) == "" {
		t.Fatal("core.config.apply : jamais en différé, jamais dans une procédure")
	}
}

func TestFichiersRefus(t *testing.T) {
	r := func(ancien, nouveau string) string { return strings.Replace(manifesteFichiers, ancien, nouveau, 1) }
	cas := map[string]string{
		"chemin relatif":     r("path: /opt/kaloum-shop/infra/nginx/securite.conf", "path: infra/nginx/securite.conf"),
		"chemin avec ..":     r("path: /opt/kaloum-shop/infra/nginx/securite.conf", "path: /opt/kaloum-shop/../etc/shadow"),
		"dossier":            r("path: /opt/kaloum-shop/infra/nginx/securite.conf", "path: /opt/kaloum-shop/infra/nginx/"),
		"id en double":       r("id: geo", "id: securite"),
		"chemin en double":   r("cloudflare_geo.conf", "securite.conf"),
		"service inconnu":    r("test: {service: nginx", "test: {service: web"),
		"reload sans test":   r("    env: preproduction", "    env: preproduction\n    reload: {service: nginx, command: [nginx, -s, reload]}"),
		"environnement":      r("env: preproduction", "env: staging"),
		"commande partielle": r("command: [nginx, -t]", "command: [nginx, \"-t{x}\"]"),
	}
	for nom, y := range cas {
		if _, err := Analyser([]byte(y)); err == nil {
			t.Fatalf("%s : accepté", nom)
		}
	}
	sans := r("    test: {service: nginx, command: [nginx, -t], timeout: 30s}\n    reload: {service: nginx, command: [nginx, -s, reload], timeout: 30s}\n", "")
	m, err := Analyser([]byte(sans))
	if err != nil {
		t.Fatal(err)
	}
	if m.Catalogue()[ActionConfig] != nil {
		t.Fatal("core.config.apply sans aucun fichier modifiable")
	}
}

// Un agent d'avant ce lot décode kantama.yaml strictement : il REFUSE un manifeste qui déclare config_files.
func TestAncienAgentRefuseLesFichiers(t *testing.T) {
	type avant struct {
		Version      int       `yaml:"version"`
		Project      Projet    `yaml:"project"`
		Environments []string  `yaml:"environments"`
		Services     []Service `yaml:"services"`
		Databases    []*Base   `yaml:"databases"`
	}
	dec := yaml.NewDecoder(bytes.NewReader([]byte(manifesteFichiers)))
	dec.KnownFields(true)
	var m avant
	if err := dec.Decode(&m); err == nil || !strings.Contains(err.Error(), "field config_files not found") {
		t.Fatalf("un agent ancien aurait lu config_files : %v", err)
	}
}
