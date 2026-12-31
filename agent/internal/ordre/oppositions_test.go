package ordre_test

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"kantama/agent/internal/ordre"
)

// Révision de D265 (validation du 2026-11-17) : une opposition signée dans un AUTRE environnement que celui de l'ordre
// d'urgence ne le vise pas ; elle ne doit pas non plus empêcher l'opposition de son environnement d'être inscrite.
// Avant la révision, la première opposition gardait seule le fichier : l'opposition de production recevait un reçu
// « accepted » sans effet, et l'ordre d'urgence de production passait.
func TestOppositionDUnAutreEnvironnementNEffacePasLaBonne(t *testing.T) {
	dossier := t.TempDir()
	o := ordre.NouvellesOppositions(dossier)
	const id = "ord_urgence_0123456789"
	if err := o.Inscrire(ordre.Opposition{OrderID: id, Env: "staging", SetAt: 100, SetByOrder: "ord_veto_staging_0000", ExpiresAt: 10_000}); err != nil {
		t.Fatal(err)
	}
	if _, oppose, err := o.Opposee(id, "production"); err != nil || oppose {
		t.Fatalf("une opposition de staging ne vise pas l'ordre de production : %v %v", oppose, err)
	}
	if err := o.Inscrire(ordre.Opposition{OrderID: id, Env: "production", SetAt: 110, SetByOrder: "ord_veto_production_00", ExpiresAt: 10_000}); err != nil {
		t.Fatal(err)
	}
	op, oppose, err := o.Opposee(id, "production")
	if err != nil || !oppose || op.SetByOrder != "ord_veto_production_00" {
		t.Fatalf("l'opposition de production doit être inscrite : %+v %v %v", op, oppose, err)
	}
	// Une seconde opposition dans le même environnement ne change rien (la première reste).
	if err := o.Inscrire(ordre.Opposition{OrderID: id, Env: "production", SetAt: 120, SetByOrder: "ord_veto_production_01", ExpiresAt: 10_000}); err != nil {
		t.Fatal(err)
	}
	if op, _, _ := o.Opposee(id, "production"); op.SetByOrder != "ord_veto_production_00" {
		t.Fatalf("la première opposition doit rester : %+v", op)
	}
	if n := len(o.Liste(time.Unix(200, 0))); n != 2 {
		t.Fatalf("2 oppositions en cours attendues, %d", n)
	}
	o.Purger(10_000 + 10*60 + 1)
	if _, err := os.Stat(filepath.Join(dossier, ordre.DossierOppositions, id)); !os.IsNotExist(err) {
		t.Fatalf("oppositions échues : fichier purgé attendu (%v)", err)
	}
}

// Un fichier écrit par un agent du lot L d'avant la révision (un seul objet) se relit ; illisible : opposition.
func TestOppositionAncienFormatEtIllisible(t *testing.T) {
	dossier := t.TempDir()
	o := ordre.NouvellesOppositions(dossier)
	if err := os.MkdirAll(o.Dossier, 0o700); err != nil {
		t.Fatal(err)
	}
	const id = "ord_urgence_ancien_0000"
	if err := os.WriteFile(filepath.Join(o.Dossier, id), []byte(`{"order_id":"`+id+`","env":"production","set_at":1,"set_by_order":"v","expires_at":10000}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, oppose, err := o.Opposee(id, "production"); err != nil || !oppose {
		t.Fatalf("ancien format : opposition attendue (%v %v)", oppose, err)
	}
	if err := o.Inscrire(ordre.Opposition{OrderID: id, Env: "staging", ExpiresAt: 10_000}); err != nil {
		t.Fatal(err)
	}
	if _, oppose, _ := o.Opposee(id, "production"); !oppose {
		t.Fatal("l'ancienne opposition de production doit rester après l'ajout d'une autre")
	}
	const abime = "ord_urgence_abime_00000"
	if err := os.WriteFile(filepath.Join(o.Dossier, abime), []byte("{abîmé"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, oppose, err := o.Opposee(abime, "production"); !oppose || err == nil {
		t.Fatal("fichier illisible : opposition par prudence")
	}
}
