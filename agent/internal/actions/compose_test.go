package actions

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// Un service défini par deux fichiers (base + override de production), comme /opt/kaloum-shop.
func preparerPile(t *testing.T) (*Executant, *faux, []string, string) {
	t.Helper()
	dir := t.TempDir()
	projet := filepath.Join(dir, "kaloum-shop")
	if err := os.MkdirAll(projet, 0o700); err != nil {
		t.Fatal(err)
	}
	base := filepath.Join(projet, "docker-compose.yml")
	prod := filepath.Join(projet, "docker-compose.prod.yml")
	variables := filepath.Join(dir, "variables", "production", "api.env")
	if err := os.WriteFile(base, []byte("services:\n  api:\n    image: busybox\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(prod, []byte("services:\n  api:\n    env_file: [{path: "+filepath.ToSlash(variables)+", format: raw}]\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	yaml := "version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nservices:\n  - name: api\n    kind: compose\n    compose: [" +
		filepath.ToSlash(base) + ", " + filepath.ToSlash(prod) + "]\nactions:\n  - id: api.lister\n    label: Lister\n    level: single\n    run: {service: api, command: [ls]}\n"
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	f := nouveauFaux()
	// Kantama tourne ailleurs (dossier de kantama.yaml ≠ dossier du projet compose).
	x := &Executant{Manifeste: m, Base: filepath.Join(dir, "kantama"), Cmd: f, Grace: 50 * time.Millisecond,
		FichierVariables: func(env, service string) string { return variables }}
	return x, f, []string{base, prod}, projet
}

func TestComposePlusieursFichiers(t *testing.T) {
	x, f, fichiers, projet := preparerPile(t)
	prefixe := []string{"compose", "--project-directory", projet, "-f", fichiers[0], "-f", fichiers[1]}
	if manifeste.NomProjetCompose(projet) != "kaloum-shop" {
		t.Fatalf("nom de projet %q", manifeste.NomProjetCompose(projet))
	}

	if _, err := x.Executer(context.Background(), Demande{OrdreID: "ord-p1", Env: "production", Action: action(x, "api.lister")}, (&journal{}).rapport); err != nil {
		t.Fatal(err)
	}
	if _, err := x.Redemarrer(context.Background(), "production", "api", "ord-p2", (&journal{}).rapport); err != nil {
		t.Fatal(err)
	}
	b, reference, err := x.Recreer(context.Background(), "production", "api", "ord-p3", (&journal{}).rapport)
	if err != nil || !reference {
		t.Fatalf("recréation : référence=%v (l'override cite le fichier de variables) err=%v", reference, err)
	}
	attendus := [][]string{
		append(slices.Clone(prefixe), "ps", "-q", "api"),
		append(slices.Clone(prefixe), "exec", "-T", "-e", "KANTAMA_ORDRE=ord-p1", "api", "ls"),
		append(slices.Clone(prefixe), "restart", "api"),
		append(slices.Clone(prefixe), "up", "--detach", "--no-deps", "--no-build", "--force-recreate", "api"),
	}
	if len(f.appels) != len(attendus) {
		t.Fatalf("appels : %v", f.appels)
	}
	for i, a := range attendus {
		if f.appels[i].nom != "docker" || !slices.Equal(f.appels[i].args, a) {
			t.Fatalf("appel %d\n  reçu    %q\n  attendu %q", i, f.appels[i].args, a)
		}
	}
	if !slices.Equal(b.Commande, append([]string{"docker"}, attendus[3]...)) {
		t.Fatalf("commande du bilan %q", b.Commande)
	}

	// Un fichier de la pile manquant : rien n'est lancé (jamais de configuration incomplète).
	if err := os.Remove(fichiers[1]); err != nil {
		t.Fatal(err)
	}
	n := len(f.appels)
	if _, err := x.Redemarrer(context.Background(), "production", "api", "ord-p4", (&journal{}).rapport); !errors.Is(err, ErrImpossible) {
		t.Fatalf("err=%v", err)
	}
	if _, _, err := x.Recreer(context.Background(), "production", "api", "ord-p5", (&journal{}).rapport); !errors.Is(err, ErrImpossible) {
		t.Fatalf("err=%v", err)
	}
	if len(f.appels) != n {
		t.Fatalf("une commande est partie : %v", f.appels[n:])
	}
}

// env_file : comme `docker compose --env-file .env.prod` en production (variables « obligatoires » de
// l'override). Chaque commande compose reçoit les fichiers de variables dans l'ordre ; un fichier absent
// et rien n'est lancé.
func TestComposeFichiersDeVariables(t *testing.T) {
	dir := t.TempDir()
	projet := filepath.Join(dir, "kaloum-shop")
	if err := os.MkdirAll(projet, 0o700); err != nil {
		t.Fatal(err)
	}
	base := filepath.Join(projet, "docker-compose.yml")
	prod := filepath.Join(projet, "docker-compose.prod.yml")
	envProd := filepath.Join(projet, ".env.prod")
	envPlus := filepath.Join(projet, ".env.local")
	for _, c := range []string{base, prod, envProd, envPlus} {
		if err := os.WriteFile(c, []byte("services: {}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	yaml := "version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nservices:\n  - name: api\n    kind: compose\n    compose: [" +
		filepath.ToSlash(base) + ", " + filepath.ToSlash(prod) + "]\n    env_file: [" + filepath.ToSlash(envProd) + ", " + filepath.ToSlash(envPlus) + "]\n"
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	f := nouveauFaux()
	x := &Executant{Manifeste: m, Base: filepath.Join(dir, "kantama"), Cmd: f, Grace: 50 * time.Millisecond}
	if _, err := x.Redemarrer(context.Background(), "production", "api", "ord-v1", (&journal{}).rapport); err != nil {
		t.Fatal(err)
	}
	attendu := []string{"compose", "--project-directory", projet, "-f", base, "-f", prod, "--env-file", envProd, "--env-file", envPlus, "restart", "api"}
	if len(f.appels) != 1 || !slices.Equal(f.appels[0].args, attendu) {
		t.Fatalf("appels %q\nattendu %q", f.appels, attendu)
	}
	// Fichier de variables absent : aucune commande (jamais d'interpolation avec des variables vides).
	if err := os.Remove(envPlus); err != nil {
		t.Fatal(err)
	}
	if _, err := x.Redemarrer(context.Background(), "production", "api", "ord-v2", (&journal{}).rapport); !errors.Is(err, ErrImpossible) {
		t.Fatalf("err=%v", err)
	}
	if len(f.appels) != 1 {
		t.Fatalf("une commande est partie : %v", f.appels[1:])
	}
	// env_file réservé aux services compose, et jamais sans fichier compose.
	for _, faux := range []string{
		"version: 1\nproject: {name: p}\nenvironments: [production]\nservices:\n  - name: api\n    kind: compose\n    env_file: /a.env\n",
		"version: 1\nproject: {name: p}\nenvironments: [production]\nservices:\n  - name: api\n    kind: compose\n    compose: /c.yml\n    env_file: [/a.env, ./a.env]\n",
	} {
		if _, err := manifeste.Analyser([]byte(faux)); err == nil {
			t.Fatalf("manifeste accepté :\n%s", faux)
		}
	}
}
