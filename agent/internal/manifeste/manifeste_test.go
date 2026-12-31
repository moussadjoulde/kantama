package manifeste_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"kantama/agent/internal/manifeste"
)

func TestExempleKaloumShop(t *testing.T) {
	m, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	c := m.Catalogue()
	for _, id := range []string{"payments.reconcile", "escrow.release", "withdrawals.reject", "core.trust.add", "core.trust.remove", "core.service.restart"} {
		if c[id] == nil {
			t.Errorf("%s absent du catalogue", id)
		}
	}
	a := c["escrow.release"]
	if a.DisponibleEn("preproduction") || !a.DisponibleEn("production") {
		t.Error("escrow.release doit être limité à la production")
	}
	vals, err := a.ValiderParams(map[string]any{"delivery_id": json.Number("42"), "amount": json.Number("1250000"), "reason": "colis livré ; vendeur ; rm -rf /"})
	if err != nil {
		t.Fatal(err)
	}
	argv := a.Argv(vals)
	attendu := []string{"python", "-m", "app.ops.sequestres", "release", "--delivery", "42", "--amount", "1250000", "--reason", "colis livré ; vendeur ; rm -rf /"}
	if !slices.Equal(argv, attendu) {
		t.Fatalf("argv = %q", argv)
	}
}

const base = `
version: 1
project: {name: demo}
environments: [production]
services:
  - {name: api, kind: compose}
actions:
`

func TestManifestesRefuses(t *testing.T) {
	cas := map[string]string{
		"clé inconnue":            "version: 1\nproject: {name: demo}\nenvironments: [p]\nshell: true\n",
		"version":                 "version: 2\nproject: {name: demo}\nenvironments: [p]\n",
		"espace réservé":          base + "  - {id: core.trust.add, label: x, level: single, run: {service: api, command: [x]}}\n",
		"niveau inconnu":          base + "  - {id: a.b, label: x, level: triple, run: {service: api, command: [x]}}\n",
		"service inconnu":         base + "  - {id: a.b, label: x, level: single, run: {service: db, command: [x]}}\n",
		"interpolation partielle": base + "  - id: a.b\n    label: x\n    level: single\n    params: [{name: r, type: string, required: true}]\n    run: {service: api, command: [x, \"--r={r}\"]}\n",
		"gabarit sans paramètre":  base + "  - {id: a.b, label: x, level: single, run: {service: api, command: [x, \"{r}\"]}}\n",
		"gabarit optionnel":       base + "  - id: a.b\n    label: x\n    level: single\n    params: [{name: r, type: string}]\n    run: {service: api, command: [x, \"{r}\"]}\n",
		"action en double":        base + "  - {id: a.b, label: x, level: single, run: {service: api, command: [x]}}\n  - {id: a.b, label: y, level: single, run: {service: api, command: [x]}}\n",
		"motif invalide":          base + "  - id: a.b\n    label: x\n    level: single\n    params: [{name: r, type: string, pattern: \"(\"}]\n    run: {service: api, command: [x]}\n",
		"min sur une chaîne":      base + "  - id: a.b\n    label: x\n    level: single\n    params: [{name: r, type: string, min: 1}]\n    run: {service: api, command: [x]}\n",
		"délai excessif":          base + "  - {id: a.b, label: x, level: single, run: {service: api, command: [x], timeout: 2h}}\n",
		"environnement inconnu":   base + "  - {id: a.b, label: x, level: single, environments: [staging], run: {service: api, command: [x]}}\n",
	}
	for nom, yaml := range cas {
		t.Run(nom, func(t *testing.T) {
			if _, err := manifeste.Analyser([]byte(yaml)); !errors.Is(err, manifeste.ErrManifeste) {
				t.Fatalf("manifeste accepté à tort (err = %v)", err)
			}
		})
	}
}

func TestParamsRefuses(t *testing.T) {
	m, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	c := m.Catalogue()
	cas := []struct {
		nom    string
		action string
		params map[string]any
	}{
		{"paramètre inconnu", "payments.reconcile", map[string]any{"reference": "PAY-1", "force": true}},
		{"paramètre manquant", "payments.reconcile", map[string]any{}},
		{"motif non respecté", "payments.reconcile", map[string]any{"reference": "PAY-1 --all"}},
		{"motif contourné par retour à la ligne", "payments.reconcile", map[string]any{"reference": "PAY-1\nPAY-2"}},
		{"entier décimal", "escrow.release", map[string]any{"delivery_id": 4.5, "amount": json.Number("5"), "reason": "x"}},
		{"entier sous le minimum", "escrow.release", map[string]any{"delivery_id": json.Number("0"), "amount": json.Number("5"), "reason": "x"}},
		{"entier en texte", "escrow.release", map[string]any{"delivery_id": "42", "amount": json.Number("5"), "reason": "x"}},
		{"chaîne trop longue", "escrow.release", map[string]any{"delivery_id": json.Number("1"), "amount": json.Number("5"), "reason": strings.Repeat("a", 201)}},
		{"caractère de contrôle", "escrow.release", map[string]any{"delivery_id": json.Number("1"), "amount": json.Number("5"), "reason": "a\x00b"}},
		{"choix inconnu", "withdrawals.reject", map[string]any{"withdrawal_id": json.Number("3"), "motive": "autre"}},
		{"service hors liste", "core.service.restart", map[string]any{"service": "postgres"}},
	}
	for _, k := range cas {
		t.Run(k.nom, func(t *testing.T) {
			if _, err := c[k.action].ValiderParams(k.params); !errors.Is(err, manifeste.ErrParams) {
				t.Fatalf("paramètres acceptés à tort (err = %v)", err)
			}
		})
	}
}

// Lot 5 : health.expect est un code HTTP.
func TestHealthExpectEstUnCodeHTTP(t *testing.T) {
	base := "version: 1\nproject: {name: demo}\nenvironments: [production]\nservices:\n  - {name: api, kind: compose, compose: c.yml, health: {http: \"http://127.0.0.1/up\", expect: %s}}\n"
	for _, v := range []string{"200", "204", "302"} {
		if _, err := manifeste.Analyser([]byte(fmt.Sprintf(base, v))); err != nil {
			t.Fatalf("expect %s refusé : %v", v, err)
		}
	}
	for _, v := range []string{"1", "99", "600", "-200"} {
		if _, err := manifeste.Analyser([]byte(fmt.Sprintf(base, v))); err == nil {
			t.Fatalf("expect %s accepté", v)
		}
	}
}

// Équipe (lot B) : signers, entier ou table par environnement, entre 1 et 5 ; un environnement inconnu est refusé.
func TestSignataires(t *testing.T) {
	base := "version: 1\nproject: {name: boutique}\nenvironments: [production, staging]\nservices:\n  - {name: api, kind: compose, compose: c.yml}\nactions:\n  - id: cache.clear\n    label: Vider\n    level: single\n    run: {service: api, command: [clear]}\n"
	m, err := manifeste.Analyser([]byte(base + "    signers: 2\n"))
	if err != nil || m.Actions[0].SignatairesEn("staging") != 2 {
		t.Fatalf("signers: 2 : %v", err)
	}
	m, err = manifeste.Analyser([]byte(base + "    signers: {production: 3}\n"))
	if err != nil || m.Actions[0].SignatairesEn("production") != 3 || m.Actions[0].SignatairesEn("staging") != 1 {
		t.Fatalf("signers par environnement : %v", err)
	}
	for _, mauvais := range []string{"0", "6", "{inconnu: 2}", "{production: 0}", "[2]", "deux"} {
		if _, err := manifeste.Analyser([]byte(base + "    signers: " + mauvais + "\n")); err == nil {
			t.Fatalf("signers: %s accepté", mauvais)
		}
	}
	if m, _ := manifeste.Analyser([]byte(base)); m.Actions[0].SignatairesEn("production") != 1 {
		t.Fatal("défaut : 1")
	}
}
