package manifeste

import (
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func manifesteCompose(compose string) string {
	return "version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nservices:\n  - name: api\n    kind: compose\n    compose: " + compose + "\n"
}

func TestComposeChaineOuListe(t *testing.T) {
	cas := map[string][]string{
		"/opt/kaloum-shop/docker-compose.prod.yml":                                       {"/opt/kaloum-shop/docker-compose.prod.yml"},
		"[/opt/kaloum-shop/docker-compose.yml, /opt/kaloum-shop/docker-compose.prod.yml]": {"/opt/kaloum-shop/docker-compose.yml", "/opt/kaloum-shop/docker-compose.prod.yml"},
		"\n      - infra/base.yml\n      - infra/prod.yml":                              {"infra/base.yml", "infra/prod.yml"},
		"[seul.yml]": {"seul.yml"},
		`"c.yml"`:    {"c.yml"},
		"''":         nil, // comme avant : aucun fichier déclaré
		"~":          nil,
		"[a.yml, b.yml, c.yml, d.yml, e.yml, f.yml, g.yml, h.yml]": {"a.yml", "b.yml", "c.yml", "d.yml", "e.yml", "f.yml", "g.yml", "h.yml"},
	}
	for texte, attendu := range cas {
		m, err := Analyser([]byte(manifesteCompose(texte)))
		if err != nil {
			t.Fatalf("%s : %v", texte, err)
		}
		if got := []string(m.Services[0].Compose); !slices.Equal(got, attendu) {
			t.Fatalf("%s : %q, attendu %q", texte, got, attendu)
		}
	}
	// Le manifeste d'exemple (forme chaîne) reste valable.
	if _, err := Charger(filepath.Join("..", "..", "..", "exemples", "kaloum-shop.kantama.yaml")); err != nil {
		t.Fatalf("exemple : %v", err)
	}
}

func TestComposeRefus(t *testing.T) {
	cas := map[string]string{
		"liste vide":       "[]",
		"trop longue":      "[a.yml, b.yml, c.yml, d.yml, e.yml, f.yml, g.yml, h.yml, i.yml]",
		"doublon":          "[a.yml, b.yml, a.yml]",
		"doublon nettoyé":  "[a.yml, ./a.yml]",
		"doublon absolu":   "[/opt/x/a.yml, /opt/x/../x/a.yml]",
		"élément vide":     "[a.yml, '']",
		"élément nul":      "[a.yml, ~]",
		"élément liste":    "[a.yml, [b.yml]]",
		"élément nombre":   "[a.yml, 12]",
		"table":            "{file: a.yml}",
		"nombre":           "12",
		"booléen":          "true",
		"clé inconnue":     "a.yml\n    composes: [b.yml]",
		"élément en table": "[{a: b}]",
	}
	for nom, texte := range cas {
		if _, err := Analyser([]byte(manifesteCompose(texte))); err == nil || !errors.Is(err, ErrManifeste) {
			t.Errorf("%s (%s) : refus attendu, err=%v", nom, texte, err)
		}
	}
}

func TestArgumentsCompose(t *testing.T) {
	tmp := t.TempDir()
	base := filepath.Join(tmp, "kantama")
	premier := filepath.Join(tmp, "kaloum-shop", "docker-compose.yml")
	f := FichiersCompose{premier, "infra/prod.yml"}
	abs := f.Absolus(base)
	if !slices.Equal(abs, []string{premier, filepath.Join(base, "infra", "prod.yml")}) {
		t.Fatalf("absolus %q", abs)
	}
	got := ArgumentsCompose(abs)
	attendu := []string{"compose", "--project-directory", filepath.Join(tmp, "kaloum-shop"), "-f", abs[0], "-f", abs[1]}
	if !slices.Equal(got, attendu) {
		t.Fatalf("argv\n  reçu    %q\n  attendu %q", got, attendu)
	}
	// Le nom de projet suit le dossier du PREMIER fichier, quel que soit l'override ou le dossier courant.
	if n := NomProjetCompose(got[2]); n != "kaloum-shop" {
		t.Fatalf("nom de projet %q", n)
	}
	for dossier, nom := range map[string]string{"/opt/kaloum-shop": "kaloum-shop", "/srv/Mon Projet.2": "monprojet2", "/x/_essai": "essai"} {
		if n := NomProjetCompose(filepath.FromSlash(dossier)); n != nom {
			t.Errorf("%s → %q, attendu %q", dossier, n, nom)
		}
	}
	if fmt.Sprint(ArgumentsCompose(nil)) != "[compose]" || strings.Contains(fmt.Sprint(got), "-f -f") {
		t.Fatal("argv sans fichier")
	}
}
