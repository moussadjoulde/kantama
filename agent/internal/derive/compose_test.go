package derive

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kantama/agent/internal/manifeste"
)

// changerManifeste : écrit un nouveau kantama.yaml et le recharge, comme un agent relancé.
func (b *banc) changerManifeste(services string) {
	b.t.Helper()
	texte := strings.Replace(manifesteDerive, "  - {name: api, kind: compose, compose: compose.yml}\n", services, 1)
	if err := os.WriteFile(filepath.Join(b.base, "kantama.yaml"), []byte(texte), 0o600); err != nil {
		b.t.Fatal(err)
	}
	m, err := manifeste.Charger(filepath.Join(b.base, "kantama.yaml"))
	if err != nil {
		b.t.Fatal(err)
	}
	b.s.Manifeste = m
}

func (b *banc) ecrire(nom, contenu string) {
	b.t.Helper()
	if err := os.WriteFile(filepath.Join(b.base, nom), []byte(contenu), 0o600); err != nil {
		b.t.Fatal(err)
	}
}

func (b *banc) reference() *Reference {
	b.t.Helper()
	r, err := b.s.lireReference()
	if err != nil || r == nil {
		b.t.Fatalf("référence : %v", err)
	}
	return r
}

// Un service à deux fichiers : chaque fichier a sa référence, chacun est surveillé, le conteneur est reconnu.
func TestDeriveComposeDeuxFichiers(t *testing.T) {
	b := nouveauBanc(t)
	b.ecrire("compose.prod.yml", "services:\n  api:\n    environment: {MODE: prod}\n")
	b.changerManifeste("  - {name: api, kind: compose, compose: [compose.yml, compose.prod.yml]}\n")
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
		c.Etiquettes["com.docker.compose.project.config_files"] = filepath.Join(b.base, "compose.yml") + "," + filepath.Join(b.base, "compose.prod.yml")
	})
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("premier passage : %s", controles(l))
	}
	r := b.reference()
	for _, k := range []string{"compose-file/compose.yml", "compose-file/compose.prod.yml", "compose/api"} {
		if r.Subjects[k] == nil {
			t.Fatalf("sujet %s absent de la référence : %v", k, r.Subjects)
		}
	}
	// L'override modifié à la main : une dérive sur CE fichier.
	b.ecrire("compose.prod.yml", "services:\n  api:\n    environment: {MODE: debug}\n")
	if l := b.passer(); controles(l) != "compose-file/compose.prod.yml:content" {
		t.Fatalf("override modifié : %s", controles(l))
	}
}

// Une référence écrite avec l'ancien format (un seul fichier, `compose: compose.yml`) se relit telle quelle.
func TestDeriveAncienneReferenceSansFausseAlerte(t *testing.T) {
	b := nouveauBanc(t)
	// Référence telle qu'un agent d'avant la liste l'écrivait : prise par un premier passage, puis relue.
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("premier passage : %s", controles(l))
	}
	brut, err := os.ReadFile(filepath.Join(b.dossier, Fichier))
	if err != nil {
		t.Fatal(err)
	}
	var ancienne map[string]any
	if err := json.Unmarshal(brut, &ancienne); err != nil {
		t.Fatal(err)
	}
	sujets := ancienne["subjects"].(map[string]any)
	f, ok := sujets["compose-file/compose.yml"].(map[string]any)
	if !ok || f["file"] != "compose.yml" || f["kind"] != "file" {
		t.Fatalf("clé de l'ancien format attendue : %v", sujets)
	}
	// Même manifeste écrit en liste d'un élément : mêmes sujets, aucune dérive.
	b.changerManifeste("  - {name: api, kind: compose, compose: [compose.yml]}\n")
	// Le manifeste a changé de texte : seule sa propre dérive apparaît, rien sur les fichiers compose.
	if l := b.passer(); controles(l) != "manifest:content" {
		t.Fatalf("liste d'un élément : %s", controles(l))
	} else if _, ok := l[0].Actual["compose_files_added"]; ok {
		t.Fatalf("aucun fichier compose en plus attendu : %v", l[0].Actual)
	}
	// Manifeste inchangé sur le disque (forme chaîne) : aucune dérive du tout.
	b.changerManifeste("  - {name: api, kind: compose, compose: compose.yml}\n")
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("ancien format relu : %s", controles(l))
	}
}

// Passage d'un fichier à deux : le fichier ajouté suit la dérive du manifeste (pas de « apparu hors de Kantama »),
// et une seule acceptation signée du manifeste le fait entrer dans la référence. Retour à un fichier : idem.
func TestDeriveMigrationVersListe(t *testing.T) {
	b := nouveauBanc(t)
	ctx := context.Background()
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("premier passage : %s", controles(l))
	}
	b.ecrire("compose.base.yml", "services:\n  api:\n    image: busybox:1.37.0\n")
	b.changerManifeste("  - {name: api, kind: compose, compose: [compose.base.yml, compose.yml]}\n")
	l := b.passer()
	if controles(l) != "manifest:content" {
		t.Fatalf("après passage à la liste : %s", controles(l))
	}
	ajoutes, ok := l[0].Actual["compose_files_added"].(map[string]any)
	if !ok || len(ajoutes) != 1 || ajoutes["compose.base.yml"] == "" || !strings.Contains(l[0].Detail, "1 fichier(s) compose en plus") {
		t.Fatalf("dérive du manifeste : %v · %s", l[0].Actual, l[0].Detail)
	}
	if err := b.s.Accepter(ctx, []string{l[0].ID}, []string{l[0].Observed}, "ord_liste_compose_01"); err != nil {
		t.Fatal(err)
	}
	r := b.reference()
	if n := r.Subjects["compose-file/compose.base.yml"]; n == nil || n.SetByOrder != "ord_liste_compose_01" {
		t.Fatalf("fichier ajouté non adopté : %+v", n)
	}
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("après acceptation : %s", controles(l))
	}
	// Le nouveau fichier est désormais surveillé comme les autres.
	b.ecrire("compose.base.yml", "services:\n  api:\n    image: busybox:1.36.0\n")
	if l := b.passer(); controles(l) != "compose-file/compose.base.yml:content" {
		t.Fatalf("fichier ajouté modifié : %s", controles(l))
	}
	b.ecrire("compose.base.yml", "services:\n  api:\n    image: busybox:1.37.0\n")
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("fichier rétabli : %s", controles(l))
	}

	// Retour à un seul fichier : le fichier retiré suit la dérive du manifeste (pas de « supprimé hors de Kantama »).
	b.changerManifeste("  - {name: api, kind: compose, compose: compose.yml}\n")
	l = b.passer()
	if controles(l) != "manifest:content" {
		t.Fatalf("retour à un fichier : %s", controles(l))
	}
	if r, ok := l[0].Actual["compose_files_removed"].([]string); !ok || len(r) != 1 || r[0] != "compose.base.yml" {
		t.Fatalf("fichier retiré : %v", l[0].Actual)
	}
	if err := b.s.Accepter(ctx, []string{l[0].ID}, []string{l[0].Observed}, "ord_liste_compose_02"); err != nil {
		t.Fatal(err)
	}
	if r := b.reference(); r.Subjects["compose-file/compose.base.yml"] != nil {
		t.Fatal("fichier retiré encore dans la référence")
	}
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("après acceptation du retour : %s", controles(l))
	}
}

// Hors dérive du manifeste, un fichier compose sans référence reste signalé comme avant.
func TestDeriveFichierSansReferenceHorsManifeste(t *testing.T) {
	b := nouveauBanc(t)
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("premier passage : %s", controles(l))
	}
	r := b.reference()
	delete(r.Subjects, "compose-file/compose.yml")
	if err := b.s.ecrireReference(r); err != nil {
		t.Fatal(err)
	}
	if l := b.passer(); controles(l) != "compose-file/compose.yml:content" || !strings.Contains(l[0].Detail, "apparu") {
		t.Fatalf("fichier sans référence : %s", controles(l))
	}
}

func TestEtiquettesValeurAVirgules(t *testing.T) {
	e := etiquettes("com.docker.compose.oneoff=False,com.docker.compose.project.config_files=/opt/kaloum-shop/docker-compose.yml,/opt/kaloum-shop/docker-compose.prod.yml,com.docker.compose.service=api")
	if e["com.docker.compose.project.config_files"] != "/opt/kaloum-shop/docker-compose.yml,/opt/kaloum-shop/docker-compose.prod.yml" || e["com.docker.compose.service"] != "api" {
		t.Fatalf("étiquettes : %q", e)
	}
}
