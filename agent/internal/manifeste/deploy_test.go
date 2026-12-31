package manifeste

import (
	"errors"
	"strings"
	"testing"
)

const baseApp = `version: 1
project: {name: demo}
environments: [production, preproduction]
services:
  - name: web
    kind: app
    deploy:
      repo: git@github.com:ibrahima/demo.git
      branch: main
      port: 3000
      hosts: {production: [demo.exemple.com], preproduction: [pre.demo.exemple.com]}
`

func TestDeployValide(t *testing.T) {
	m, err := Analyser([]byte(baseApp))
	if err != nil {
		t.Fatal(err)
	}
	d := m.ServiceNomme("web").Deploy
	if d.Context != "." || d.Dockerfile != "Dockerfile" || d.Health != "/up" {
		t.Fatalf("valeurs par défaut : %+v", d)
	}
	cat := m.Catalogue()
	dep, rb := cat["core.deploy"], cat["core.rollback"]
	if dep == nil || rb == nil || dep.Level != Single || rb.Level != Single {
		t.Fatal("core.deploy et core.rollback (une passkey) attendus")
	}
	// Seul un SHA complet se signe : jamais une branche ni un SHA abrégé.
	for v, ok := range map[string]bool{strings.Repeat("a", 40): true, "main": false, "abc1234": false, strings.Repeat("A", 40): false} {
		_, err := dep.ValiderParams(map[string]any{"service": "web", "commit": v})
		if (err == nil) != ok {
			t.Errorf("commit %q : accepté=%v", v, err == nil)
		}
	}
	if _, err := rb.ValiderParams(map[string]any{"service": "autre"}); err == nil {
		t.Error("service non déployable accepté")
	}
}

func TestDeployInvalide(t *testing.T) {
	cas := map[string]string{
		"sans deploy":         strings.Replace(baseApp, "    deploy:\n", "    x:\n", 1),
		"branche ..":          strings.Replace(baseApp, "branch: main", "branch: a..b", 1),
		"branche option":      strings.Replace(baseApp, "branch: main", "branch: -x", 1),
		"repo option":         strings.Replace(baseApp, "repo: git@github.com:ibrahima/demo.git", "repo: --upload-pack=x", 1),
		"port":                strings.Replace(baseApp, "port: 3000", "port: 70000", 1),
		"contexte hors dépôt": strings.Replace(baseApp, "port: 3000", "port: 3000\n      context: ../x", 1),
		"dockerfile absolu":   strings.Replace(baseApp, "port: 3000", "port: 3000\n      dockerfile: /etc/passwd", 1),
		"santé sans /":        strings.Replace(baseApp, "port: 3000", "port: 3000\n      health: up", 1),
		"hôte invalide":       strings.Replace(baseApp, "demo.exemple.com]", "demo exemple]", 1),
		"env inconnu":         strings.Replace(baseApp, "preproduction: [", "staging: [", 1),
		"tls sans hôte":       strings.Replace(strings.Replace(baseApp, ", preproduction: [pre.demo.exemple.com]", "", 1), "port: 3000", "port: 3000\n      tls: true", 1),
		"env_file relatif":    strings.Replace(baseApp, "port: 3000", "port: 3000\n      env_file: web.env", 1),
		"deploy sur compose":  strings.Replace(baseApp, "kind: app", "kind: compose", 1),
		"clé inconnue":        strings.Replace(baseApp, "port: 3000", "port: 3000\n      script: x", 1),
	}
	for nom, y := range cas {
		if _, err := Analyser([]byte(y)); !errors.Is(err, ErrManifeste) {
			t.Errorf("%s : accepté (%v)", nom, err)
		}
	}
}
