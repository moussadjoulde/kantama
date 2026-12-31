package central

import (
	"errors"
	"path/filepath"
	"testing"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/ordre"
)

// Domaine personnalisé (lot E) : core.rp.add puis core.trust.add {rp_id} puis core.rp.remove, exécutés par
// l'agent sur ordre signé ; la liste est réécrite et relue. Le domaine principal ne s'ajoute pas ; une passkey
// d'un domaine inconnu est refusée avant le reçu.
func TestExecuteurDomaine(t *testing.T) {
	dir := t.TempDir()
	id, err := identite.Creer(filepath.Join(dir, "id.pem"))
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(dir, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Ajouter(cleFactice(t, "cGM", "PC HP")); err != nil {
		t.Fatal(err)
	}
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Confiance: l, Envs: []string{"production"}, RPPrincipal: "console.kantama.test"}
	for _, a := range []string{"core.rp.add", "core.rp.remove"} {
		if !ex.Prend(a) {
			t.Fatalf("%s doit être exécuté quand la liste est connue", a)
		}
	}
	acc := func(oid, action string, v map[string]string) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: oid, Env: "production", Action: action}, Valeurs: v, SHA256: "ab", Signataires: []string{"cGM"}}
	}
	tel := cleFactice(t, "b3Bz", "PC sur ops")
	ajoutCle := acc("o0", "core.trust.add", map[string]string{"credential_id": tel.ID, "alg": "ES256", "public_key": tel.PublicKey, "label": "PC sur ops", "rp_id": "ops.client.com"})
	if err := ex.Reserver(ajoutCle); !errors.Is(err, confiance.ErrRPInconnu) {
		t.Fatalf("passkey d'un domaine non autorisé : %v", err)
	}
	if err := ex.Reserver(acc("o1", "core.rp.add", map[string]string{"rp_id": "console.kantama.test", "origins": "https://console.kantama.test"})); !errors.Is(err, confiance.ErrRPPrincipal) {
		t.Fatalf("domaine principal ajouté : %v", err)
	}
	ajout := acc("o2", "core.rp.add", map[string]string{"rp_id": "ops.client.com", "origins": "https://ops.client.com"})
	if err := ex.Reserver(ajout); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(ajout)
	ex.Attendre()
	if r := resultatDe(t, boite); r.Status != "succeeded" || r.Target != "liste de confiance" {
		t.Fatalf("résultat : %+v", r)
	}
	if err := ex.Reserver(ajoutCle); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(ajoutCle)
	ex.Attendre()
	if r := resultatDe(t, boite); r.Status != "succeeded" {
		t.Fatalf("résultat : %+v", r)
	}
	relue, err := confiance.Charger(filepath.Join(dir, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	if c, ok := relue.Trouver(tel.ID); !ok || c.RPID != "ops.client.com" || len(relue.RPs()) != 1 {
		t.Fatalf("liste relue : %+v %+v", c, relue.RPs())
	}
	res := l.Resume()
	if rps, _ := res["relying_parties"].([]map[string]any); len(rps) != 1 || rps[0]["rp_id"] != "ops.client.com" {
		t.Fatalf("résumé : %+v", res)
	}
	retrait := acc("o3", "core.rp.remove", map[string]string{"rp_id": "ops.client.com"})
	if err := ex.Reserver(retrait); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(retrait)
	ex.Attendre()
	if r := resultatDe(t, boite); r.Status != "succeeded" {
		t.Fatalf("résultat : %+v", r)
	}
	if _, ok := l.Trouver(tel.ID); ok || len(l.RPs()) != 0 || l.Taille() != 1 {
		t.Fatal("le domaine et sa passkey devaient sortir de la liste")
	}
}
