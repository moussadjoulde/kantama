package central

// Lot H : file d'envoi écrite sur le disque (relue au démarrage, bornée, priorités, accusés).

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func fichiersFile(t *testing.T, dossier string) []string {
	t.Helper()
	m, _ := filepath.Glob(filepath.Join(dossier, "*.json"))
	return m
}

func TestFileRelueApresRedemarrage(t *testing.T) {
	dossier := filepath.Join(t.TempDir(), DossierFile)
	b, err := OuvrirBoite(dossier)
	if err != nil {
		t.Fatal(err)
	}
	b.Poster(map[string]any{"type": "execution", "order_id": "o1", "seq": 1, "line": "build"})
	b.Poster(map[string]any{"type": "result", "result": "R", "signature": "S"})
	b.Poster(map[string]any{"type": "notice", "notice": "A", "signature": "S"})
	b.Poster(map[string]any{"type": "probes", "results": []any{}, "i": 1})
	b.Poster(map[string]any{"type": "probes", "results": []any{}, "i": 2})
	b.Poster(map[string]any{"type": "inventory"}) // transitoire : jamais écrit
	if n := len(fichiersFile(t, dossier)); n != 5 {
		t.Fatalf("%d fichiers écrits, 5 attendus", n)
	}
	epoque := b.epoque

	// Redémarrage de l'agent pendant la coupure : tout est relu, dans l'ordre, même époque, rangs qui continuent.
	b2, err := OuvrirBoite(dossier)
	if err != nil {
		t.Fatal(err)
	}
	if e := b2.Etat(); e.Attente != 5 || e.Signes != 2 || !e.Persistante {
		t.Fatalf("état relu : %+v", e)
	}
	types := []string{}
	for _, x := range b2.file {
		types = append(types, x.msg["type"].(string))
		if x.epoque != epoque {
			t.Fatal("époque changée alors que la file n'était pas vide")
		}
	}
	if want := "execution result notice probes probes"; joindre(types) != want {
		t.Fatalf("ordre relu : %s", joindre(types))
	}
	b2.Poster(map[string]any{"type": "result", "result": "R2", "signature": "S"})
	if dernier := b2.file[len(b2.file)-1]; dernier.n != 6 {
		t.Fatalf("rang après relecture : %d", dernier.n)
	}

	// Une écriture interrompue (.tmp jamais renommé) n'existe pas ; un fichier abîmé est mis de côté.
	_ = os.WriteFile(filepath.Join(dossier, "00000000000000000099.json.tmp"), []byte("{"), 0o600)
	_ = os.WriteFile(filepath.Join(dossier, "00000000000000000098.json"), []byte("{pas du json"), 0o600)
	b3, _ := OuvrirBoite(dossier)
	if e := b3.Etat(); e.Attente != 6 {
		t.Fatalf("après fichiers abîmés : %+v", e)
	}
	if _, err := os.Stat(filepath.Join(dossier, "00000000000000000098.json.illisible")); err != nil {
		t.Fatal("fichier abîmé non mis de côté")
	}
	if _, err := os.Stat(filepath.Join(dossier, "00000000000000000099.json.tmp")); !os.IsNotExist(err) {
		t.Fatal("écriture interrompue gardée")
	}

	// File vidée (tout accusé) puis redémarrage : nouvelle époque, rangs qui repartent.
	b3.Session(true)
	_ = b3.vider(context.Background(), func(context.Context, any) error { return nil })
	b3.Acquitter(epoque, 1000)
	if len(fichiersFile(t, dossier)) != 0 {
		t.Fatal("éléments accusés encore sur le disque")
	}
	b4, _ := OuvrirBoite(dossier)
	if b4.epoque == epoque || b4.suivant != 1 {
		t.Fatalf("file vide : nouvelle époque attendue (%s, %d)", b4.epoque, b4.suivant)
	}
}

func joindre(x []string) string {
	s := ""
	for i, v := range x {
		if i > 0 {
			s += " "
		}
		s += v
	}
	return s
}

// File pleine : le déroulé le plus ancien part d'abord, puis l'historique des sondes ; ce qui est signé ne part
// jamais, même au-delà de la borne.
func TestFilePleinePriorites(t *testing.T) {
	dossier := t.TempDir()
	b, _ := OuvrirBoite(dossier)
	b.MaxElements, b.MaxSondes = 6, 3
	for i := 0; i < 5; i++ {
		b.Poster(map[string]any{"type": "result", "i": i})
	}
	for i := 0; i < 10; i++ {
		b.Poster(map[string]any{"type": "execution", "seq": i})
	}
	for i := 0; i < 5; i++ {
		b.Poster(map[string]any{"type": "probes", "i": i})
	}
	b.Poster(map[string]any{"type": "metrics", "i": 1})
	b.Poster(map[string]any{"type": "metrics", "i": 2}) // remplace la précédente
	signes, lignes, sondes, mesures := 0, []int{}, []int{}, []int{}
	for _, x := range b.file {
		switch x.msg["type"] {
		case "result":
			signes++
		case "execution":
			lignes = append(lignes, x.msg["seq"].(int))
		case "probes":
			sondes = append(sondes, x.msg["i"].(int))
		case "metrics":
			mesures = append(mesures, x.msg["i"].(int))
		}
	}
	if signes != 5 {
		t.Fatalf("résultats signés perdus : %d sur 5", signes)
	}
	// 6 non signés au plus : 1 mesure + 3 sondes (les plus récentes) + 2 lignes (les plus récentes).
	if len(mesures) != 1 || mesures[0] != 2 {
		t.Fatalf("mesures : %v", mesures)
	}
	if len(sondes) != 3 || sondes[0] != 2 || sondes[2] != 4 {
		t.Fatalf("sondes gardées : %v", sondes)
	}
	if len(lignes) != 2 || lignes[0] != 8 || lignes[1] != 9 {
		t.Fatalf("lignes gardées : %v", lignes)
	}
	if e := b.Etat(); e.Ecartes == 0 || e.Signes != 5 {
		t.Fatalf("état : %+v", e)
	}
	// Seulement du signé, au-delà de la borne : rien n'est écarté.
	for i := 0; i < 20; i++ {
		b.Poster(map[string]any{"type": "notice", "i": i})
	}
	if e := b.Etat(); e.Signes != 25 {
		t.Fatalf("avis signés écartés : %+v", e)
	}
	// Relu au redémarrage : les mêmes, toujours dans l'ordre.
	b2, _ := OuvrirBoite(dossier)
	if len(b2.file) != len(b.file) {
		t.Fatalf("relu : %d éléments, %d attendus", len(b2.file), len(b.file))
	}
}

// Sans accusé (central plus ancien) : effacé dès l'écriture sur la connexion, comme avant le lot H. Avec
// accusé : gardé jusqu'à l'accusé ; une nouvelle session renvoie ce qui n'a pas été accusé, avec le même rang.
func TestFileAccuses(t *testing.T) {
	dossier := t.TempDir()
	b, _ := OuvrirBoite(dossier)
	b.Poster(map[string]any{"type": "result", "result": "R"})
	b.Poster(map[string]any{"type": "execution", "seq": 1})
	var ecrits []map[string]any
	ecrire := func(_ context.Context, v any) error { ecrits = append(ecrits, v.(map[string]any)); return nil }

	b.Session(true)
	_ = b.vider(context.Background(), ecrire)
	if len(ecrits) != 2 || ecrits[0]["queue"] == nil || len(fichiersFile(t, dossier)) != 2 {
		t.Fatalf("première session : %v", ecrits)
	}
	q := ecrits[0]["queue"].(map[string]any)
	// Coupure avant l'accusé : la session suivante renvoie les deux, mêmes numéros.
	ecrits = nil
	b.Session(true)
	_ = b.vider(context.Background(), ecrire)
	if len(ecrits) != 2 || ecrits[0]["queue"].(map[string]any)["n"] != q["n"] || ecrits[0]["queue"].(map[string]any)["e"] != q["e"] {
		t.Fatalf("renvoi : %v", ecrits)
	}
	b.Acquitter("autre-epoque", 99)
	if len(fichiersFile(t, dossier)) != 2 {
		t.Fatal("accusé d'une autre époque appliqué")
	}
	b.Acquitter(q["e"].(string), q["n"].(int64))
	if f := fichiersFile(t, dossier); len(f) != 1 {
		t.Fatalf("après l'accusé du premier : %v", f)
	}
	// Central sans accusé : parti = effacé, et le message ne porte pas de numéro.
	b.Poster(map[string]any{"type": "notice", "notice": "A"})
	ecrits = nil
	b.Session(false)
	_ = b.vider(context.Background(), ecrire)
	if len(fichiersFile(t, dossier)) != 0 || len(ecrits) != 2 || ecrits[0]["queue"] != nil {
		t.Fatalf("central ancien : %v", ecrits)
	}
}
