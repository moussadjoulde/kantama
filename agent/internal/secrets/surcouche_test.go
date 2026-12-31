package secrets

import (
	"context"
	"encoding/json"
	"os"
	"runtime"
	"strings"
	"testing"

	"kantama/agent/internal/manifeste"
)

// La surcouche : JSON lisible en YAML, `$` doublé (aucune interpolation Compose), guillemets et retours échappés.
func TestContenuSurcouche(t *testing.T) {
	data, err := ContenuSurcouche(map[string]map[string]string{
		"api": {"MOT": `p$ss"word`, "MULTI": "a\nb", "URL": "https://x.test/?a=1&b=<2>"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(data), "# ") {
		t.Fatalf("en-tête : %q", data)
	}
	corps := string(data)[strings.Index(string(data), "\n")+1:]
	var doc struct {
		Services map[string]struct {
			Environment map[string]string `json:"environment"`
		} `json:"services"`
	}
	if err := json.Unmarshal([]byte(corps), &doc); err != nil {
		t.Fatalf("JSON : %v\n%s", err, corps)
	}
	env := doc.Services["api"].Environment
	if env["MOT"] != `p$$ss"word` || env["MULTI"] != "a\nb" || env["URL"] != "https://x.test/?a=1&b=<2>" {
		t.Fatalf("valeurs : %#v", env)
	}
	if !strings.Contains(corps, "a=1&b=<2>") { // SetEscapeHTML(false) : « & » et « < » restent tels quels
		t.Fatalf("échappement HTML inutile : %s", corps)
	}
}

func manifesteSurcouche(t *testing.T) *manifeste.Manifeste {
	t.Helper()
	m, err := manifeste.Analyser([]byte(`version: 1
project: {name: kaloum-shop}
environments: [production]
services:
  - {name: api_payment, kind: compose, compose: compose.yml}
  - {name: api_core, kind: compose, compose: compose.yml}
`))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// Appliquer écrit la surcouche de l'environnement (0600), l'inventaire l'annonce, et elle disparaît sans variable.
func TestSurcoucheAppliqueeEtRetiree(t *testing.T) {
	dossier := t.TempDir()
	mag := &Magasin{Dossier: dossier, Manifeste: manifesteSurcouche(t), Base: dossier}
	if _, ok := mag.Surcouche("production"); ok {
		t.Fatal("surcouche avant tout lot")
	}
	if _, err := mag.Appliquer(&Prepare{Env: "production", Service: "api_payment", Valeurs: map[string]string{"LOG_LEVEL": "DEBUG", "CLE": "a$b"}}, "ord-1"); err != nil {
		t.Fatal(err)
	}
	chemin, ok := mag.Surcouche("production")
	if !ok || chemin != manifeste.CheminSurcouche(dossier, "production") {
		t.Fatalf("surcouche : %q %v", chemin, ok)
	}
	data, _ := os.ReadFile(chemin)
	if !strings.Contains(string(data), `"api_payment"`) || !strings.Contains(string(data), `"CLE": "a$$b"`) || strings.Contains(string(data), "api_core") {
		t.Fatalf("contenu :\n%s", data)
	}
	if runtime.GOOS != "windows" {
		if st, _ := os.Stat(chemin); st.Mode().Perm() != 0o600 {
			t.Fatalf("droits : %v", st.Mode().Perm())
		}
	}
	// Inventaire : chemin de la surcouche, et noms Kantama qui remplacent ceux du compose.
	mag.Externes = func(context.Context, *manifeste.Service) ([]string, error) {
		return []string{"DATABASE_URL", "LOG_LEVEL"}, nil
	}
	mag.ext = map[string]*externes{"api_payment": {noms: []string{"DATABASE_URL", "LOG_LEVEL"}, at: mag.maintenant()}}
	for _, i := range mag.Inventorier() {
		if i.Service == "api_payment" {
			if i.Overlay != chemin || strings.Join(i.Overridden, ",") != "LOG_LEVEL" || strings.Join(i.External, ",") != "DATABASE_URL" {
				t.Fatalf("inventaire : %+v", i)
			}
		}
	}
	// Dernière variable retirée : plus de surcouche (la recréation retire la valeur du conteneur).
	if _, err := mag.Appliquer(&Prepare{Env: "production", Service: "api_payment", Base: 1, Retraits: []string{"LOG_LEVEL", "CLE"}}, "ord-2"); err != nil {
		t.Fatal(err)
	}
	if _, ok := mag.Surcouche("production"); ok {
		t.Fatal("surcouche gardée sans variable")
	}
	// Au démarrage : réécrite depuis les fichiers de variables (ici, rien à écrire).
	if err := mag.EcrireSurcouches(); err != nil {
		t.Fatal(err)
	}
}
