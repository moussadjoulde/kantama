package central

import (
	"testing"

	"kantama/agent/internal/manifeste"
)

// Le résumé porte la déclaration complète de chaque action (lot 2) : la console en génère
// les formulaires et l'écran de confiance.
func TestResumeAvecDeclarations(t *testing.T) {
	const chemin = "../../../exemples/kaloum-shop.kantama.yaml"
	m, err := manifeste.Charger(chemin)
	if err != nil {
		t.Fatal(err)
	}
	r, err := Resumer(chemin, m)
	if err != nil {
		t.Fatal(err)
	}
	if r.Project != "kaloum-shop" || r.Label != "KALOUM-SHOP" || len(r.Environments) != 2 || len(r.SHA256) != 64 {
		t.Fatalf("résumé : %+v", r)
	}
	if len(r.Declarations) != len(r.Actions) {
		t.Fatalf("%d déclarations pour %d actions", len(r.Declarations), len(r.Actions))
	}
	par := map[string]Declaration{}
	for _, d := range r.Declarations {
		par[d.ID] = d
	}
	esc := par["escrow.release"]
	if esc.Level != "double" || len(esc.Environments) != 1 || esc.Service != "api_core" || len(esc.Command) == 0 || len(esc.Params) != 3 || !esc.Irreversible {
		t.Fatalf("escrow.release : %+v", esc)
	}
	if p := esc.Params[0]; p.Name != "delivery_id" || p.Type != "int" || !p.Required || p.Min == nil || *p.Min != 1 {
		t.Fatalf("delivery_id : %+v", p)
	}
	if g := esc.Params[1].Unusual; g == nil || g.Above == nil || *g.Above != 5000000 || g.TimesAverage != 3 || g.Unit != "GNF" {
		t.Fatalf("la garde « montant inhabituel » doit être transmise : %+v", esc.Params[1])
	}
	if rec := par["payments.reconcile"].Params[0]; rec.Pattern == "" {
		t.Fatal("le motif de « reference » doit être transmis")
	}
	if rs := par["core.service.restart"]; rs.Level != "single" || len(rs.Params) != 1 || len(rs.Params[0].Choices) != 2 {
		t.Fatalf("core.service.restart : %+v", rs)
	}
}
