package central_test

// Lot H : l'agent coupé du central produit un résultat signé, un avis et des relevés ; il REDÉMARRE pendant la
// coupure ; à la reconnexion tout arrive au central, dans l'ordre, numéroté (époque + rang) ; ce qui n'a pas été
// accusé repart avec le même numéro (le central l'ignore s'il l'a déjà traité) ; le disque se vide à l'accusé.

import (
	"context"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"kantama/agent/internal/central"
)

func TestFileCoupureRedemarrageRienPerdu(t *testing.T) {
	b := nouveauBanc(t)
	dossier := filepath.Join(t.TempDir(), central.DossierFile)

	// Pendant la coupure (aucune connexion) : un résultat signé, un avis signé, du déroulé, des sondes.
	avant, err := central.OuvrirBoite(dossier)
	if err != nil {
		t.Fatal(err)
	}
	avant.Poster(map[string]any{"type": "execution", "order_id": "o1", "seq": 1, "line": "étape 1"})
	avant.Poster(map[string]any{"type": "result", "result": "RESULTAT-SIGNE", "signature": "SIG"})
	avant.Poster(map[string]any{"type": "notice", "notice": "AVIS-SIGNE", "signature": "SIG"})
	for i := 0; i < 3; i++ {
		avant.Poster(map[string]any{"type": "probes", "results": []any{}, "i": i})
	}
	avant = nil // l'agent s'arrête : il ne reste que le disque

	// Redémarrage, toujours sans central : la file est relue.
	apres, err := central.OuvrirBoite(dossier)
	if err != nil {
		t.Fatal(err)
	}
	if e := apres.Etat(); e.Attente != 6 || e.Signes != 2 {
		t.Fatalf("après redémarrage : %+v", e)
	}

	// 1. Le central revient ; c'est un central d'avant le lot H (ni « queue » dans « ready », ni accusé) : tout part,
	// dans l'ordre, sans numéro, et s'efface à l'écriture (comportement d'avant).
	b.fileMsgs = make(chan map[string]any, 32)
	srv := httptest.NewServer(b)
	defer srv.Close()
	connecter := func() context.CancelFunc {
		ctx, annuler := context.WithCancel(context.Background())
		go func() {
			_ = central.Connecter(ctx, central.OptionsConnexion{
				Etat: &central.Etat{Central: srv.URL, AgentID: b.agentID, Policy: pol}, Identite: b.id, Version: "test", Verifieur: b.verif,
				Boite: apres, AttenteMax: 50 * time.Millisecond,
			})
		}()
		return annuler
	}
	recevoir := func(n int) []map[string]any {
		var ms []map[string]any
		for len(ms) < n {
			select {
			case m := <-b.fileMsgs:
				ms = append(ms, m)
			case <-time.After(5 * time.Second):
				t.Fatalf("%d éléments reçus sur %d", len(ms), n)
			}
		}
		return ms
	}
	annuler := connecter()
	premiers := recevoir(6)
	annuler()
	types := ""
	for _, m := range premiers {
		types += m["type"].(string) + " "
	}
	if types != "execution result notice probes probes probes " {
		t.Fatalf("ordre : %s", types)
	}
	if premiers[1]["queue"] != nil {
		t.Fatal("numéro envoyé à un central qui n'accuse pas")
	}
	// L'élément s'efface quand l'écriture a rendu la main, un instant APRÈS que le central l'a lu : on attend ce retour.
	for limite := time.Now().Add(5 * time.Second); apres.Etat().Attente != 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(limite) {
			t.Fatalf("central sans accusé : la file doit se vider à l'écriture (%+v)", apres.Etat())
		}
	}

	// 2. Même scène avec un central qui accuse réception, et une coupure entre l'envoi et l'accusé.
	dossier2 := filepath.Join(t.TempDir(), central.DossierFile)
	f1, _ := central.OuvrirBoite(dossier2)
	f1.Poster(map[string]any{"type": "result", "result": "R1", "signature": "SIG"})
	f1.Poster(map[string]any{"type": "notice", "notice": "A1", "signature": "SIG"})
	f2, _ := central.OuvrirBoite(dossier2) // redémarrage
	apres = f2
	b.fileAccus = false
	b.fileSansAccus = true // annonce « queue » mais n'accuse pas : comme une coupure juste après l'envoi
	annuler = connecter()
	sansAccus := recevoir(2)
	annuler()
	q1 := sansAccus[0]["queue"].(map[string]any)
	if q1["e"] == "" || q1["n"] != float64(1) {
		t.Fatalf("numéro : %v", q1)
	}
	time.Sleep(50 * time.Millisecond) // la session annulée se termine
	if e := f2.Etat(); e.Attente != 2 {
		t.Fatalf("effacé sans accusé : %+v", e)
	}
	f3, _ := central.OuvrirBoite(dossier2) // nouveau redémarrage
	apres = f3
	b.fileSansAccus, b.fileAccus = false, true
	annuler = connecter()
	defer annuler()
	renvoyes := recevoir(2)
	q2 := renvoyes[0]["queue"].(map[string]any)
	if q2["e"] != q1["e"] || q2["n"] != q1["n"] || renvoyes[0]["result"] != "R1" {
		t.Fatalf("renvoi sous un autre numéro : %v / %v", q1, q2)
	}
	limite := time.Now().Add(5 * time.Second)
	for f3.Etat().Attente != 0 {
		if time.Now().After(limite) {
			t.Fatalf("file non vidée après l'accusé : %+v", f3.Etat())
		}
		time.Sleep(20 * time.Millisecond)
	}
	if m, _ := filepath.Glob(filepath.Join(dossier2, "*.json")); len(m) != 0 {
		t.Fatalf("fichiers restés après l'accusé : %v", m)
	}
}
