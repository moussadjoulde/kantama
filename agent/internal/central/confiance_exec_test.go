package central

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
)

func cleFactice(t *testing.T, id, label string) webauthn.Cle {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	spki, err := x509.MarshalPKIXPublicKey(&k.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return webauthn.Cle{ID: id, Alg: webauthn.AlgES256, PublicKey: webauthn.Encoder64(spki), Label: label}
}

func resultatDe(t *testing.T, b *Boite) Resultat {
	t.Helper()
	var r Resultat
	for _, m := range b.prendre() {
		if m["type"] == "result" {
			octets, _ := webauthn.Decoder64(m["result"].(string))
			if err := json.Unmarshal(octets, &r); err != nil {
				t.Fatal(err)
			}
		}
	}
	return r
}

// core.trust.add puis core.trust.remove : l'agent change SA liste de confiance, sur ordre signé seulement
// (planche v8 : C:appareil-ajout, C:appareil-retrait). Jamais la dernière, jamais un doublon.
func TestExecuteurConfiance(t *testing.T) {
	dir := t.TempDir()
	id, err := identite.Creer(filepath.Join(dir, "id.pem"))
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(dir, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	pc := cleFactice(t, "cGM", "PC HP")
	if err := l.Ajouter(pc); err != nil {
		t.Fatal(err)
	}
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Confiance: l}
	if !ex.Prend("core.trust.add") || !ex.Prend("core.trust.remove") {
		t.Fatal("les actions de confiance doivent être exécutées quand la liste est connue")
	}
	acc := func(oid, action string, v map[string]string) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: oid, Env: "production", Action: action}, Valeurs: v, SHA256: "ab", Signataires: []string{"cGM"}}
	}
	// Jamais la dernière : refusé AVANT le reçu.
	if err := ex.Reserver(acc("o1", "core.trust.remove", map[string]string{"credential_id": "cGM"})); err != confiance.ErrDerniere {
		t.Fatalf("err=%v", err)
	}
	tel := cleFactice(t, "dGVs", "iPhone")
	ajout := acc("o2", "core.trust.add", map[string]string{"credential_id": tel.ID, "alg": "ES256", "public_key": tel.PublicKey, "label": "iPhone"})
	if err := ex.Reserver(ajout); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(ajout)
	ex.Attendre()
	if r := resultatDe(t, boite); r.Status != "succeeded" || r.Target != "liste de confiance" {
		t.Fatalf("ajout : %+v", r)
	}
	if _, ok := l.Trouver(tel.ID); !ok || l.Taille() != 2 {
		t.Fatal("la passkey devait être ajoutée")
	}
	// Doublon : refusé avant le reçu.
	if err := ex.Reserver(acc("o3", "core.trust.add", ajout.Valeurs)); err != confiance.ErrDouble {
		t.Fatalf("err=%v", err)
	}
	// Retrait : la liste est réécrite et relue identique au redémarrage.
	retrait := acc("o4", "core.trust.remove", map[string]string{"credential_id": tel.ID})
	if err := ex.Reserver(retrait); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(retrait)
	ex.Attendre()
	if r := resultatDe(t, boite); r.Status != "succeeded" {
		t.Fatalf("retrait : %+v", r)
	}
	relue, err := confiance.Charger(filepath.Join(dir, FichierConfiance))
	if err != nil || relue.Taille() != 1 {
		t.Fatalf("liste relue : %v %d", err, relue.Taille())
	}
	// Inconnue : refusée.
	if err := ex.Reserver(acc("o5", "core.trust.remove", map[string]string{"credential_id": "aW5jb25udQ"})); err != confiance.ErrInconnue {
		t.Fatalf("err=%v", err)
	}
}

// Équipe (lot B) : core.trust.add rattache la passkey à un membre, core.member.set lui donne ses
// environnements, core.member.remove retire toutes ses passkeys. La liste ne peut jamais rester sans
// passkey capable de signer sa propre confiance.
func TestExecuteurMembres(t *testing.T) {
	dir := t.TempDir()
	id, err := identite.Creer(filepath.Join(dir, "id.pem"))
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(dir, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	pc := cleFactice(t, "cGM", "PC du propriétaire")
	if err := l.Ajouter(pc); err != nil {
		t.Fatal(err)
	}
	envs := []string{"production", "preproduction"}
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Confiance: l, Envs: envs}
	for _, a := range []string{"core.member.set", "core.member.remove"} {
		if !ex.Prend(a) {
			t.Fatalf("%s doit être exécuté par l'agent", a)
		}
	}
	acc := func(oid, action string, v map[string]string) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: oid, Env: "preproduction", Action: action}, Valeurs: v, SHA256: "ab", Signataires: []string{"cGM"}}
	}
	executer := func(a *ordre.Accepte) Resultat {
		t.Helper()
		if err := ex.Reserver(a); err != nil {
			t.Fatalf("%s refusé : %v", a.Ordre.Action, err)
		}
		ex.Lancer(a)
		ex.Attendre()
		return resultatDe(t, boite)
	}
	awa := cleFactice(t, "YXdh", "Téléphone d'Awa")
	if r := executer(acc("m1", "core.trust.add", map[string]string{"credential_id": awa.ID, "alg": "ES256", "public_key": awa.PublicKey, "label": "Téléphone d'Awa", "member": "usr_awa"})); r.Status != "succeeded" {
		t.Fatalf("ajout : %+v", r)
	}
	if c, _ := l.Trouver(awa.ID); c.Member != "usr_awa" {
		t.Fatalf("membre non gardé : %+v", c)
	}
	if r := executer(acc("m2", "core.member.set", map[string]string{"member": "usr_awa", "name": "Awa", "sign": "preproduction"})); r.Status != "succeeded" {
		t.Fatalf("rôle : %+v", r)
	}
	relue, err := confiance.Charger(filepath.Join(dir, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	if m, ok := relue.Membre("usr_awa"); !ok || len(m.Sign) != 1 || m.Sign[0] != "preproduction" {
		t.Fatalf("membre relu : %+v %v", m, ok)
	}
	// Retirer le propriétaire laisserait Awa seule, qui ne signe pas partout : refusé avant le reçu.
	if err := ex.Reserver(acc("m3", "core.trust.remove", map[string]string{"credential_id": pc.ID})); err != confiance.ErrGouvernance {
		t.Fatalf("err=%v", err)
	}
	// Inconnu : refusé avant le reçu.
	if err := ex.Reserver(acc("m4", "core.member.remove", map[string]string{"member": "usr_inconnu"})); err != confiance.ErrMembre {
		t.Fatalf("err=%v", err)
	}
	if r := executer(acc("m5", "core.member.remove", map[string]string{"member": "usr_awa"})); r.Status != "succeeded" {
		t.Fatalf("retrait : %+v", r)
	}
	if _, ok := l.Trouver(awa.ID); ok || l.Taille() != 1 {
		t.Fatal("les passkeys d'Awa devaient être retirées")
	}
	if _, ok := l.Membre("usr_awa"); ok {
		t.Fatal("le membre devait être retiré")
	}
	if r := l.Resume(); len(r["keys"].([]map[string]string)) != 1 {
		t.Fatalf("résumé : %+v", r)
	}
}

// D75 (révisée le 2026-11-17) : les signatures d'un retrait sont rejugées contre la liste au moment de l'exécution.
// Un retrait signé par une passkey qu'un autre retrait a fait sortir entre-temps n'a plus assez de signatures
// restantes : refusé avant le reçu ; et l'exécution elle-même refuse un retrait trop peu signé.
func TestRetraitRejugeALExecution(t *testing.T) {
	dir := t.TempDir()
	id, err := identite.Creer(filepath.Join(dir, "id.pem"))
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(dir, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	pc, mac, tel, tab := cleFactice(t, "cGM", "PC"), cleFactice(t, "bWFj", "Mac"), cleFactice(t, "dGVs", "iPhone"), cleFactice(t, "dGFi", "Tablette")
	for _, c := range []webauthn.Cle{pc, mac, tel, tab} {
		if err := l.Ajouter(c); err != nil {
			t.Fatal(err)
		}
	}
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Confiance: l, Envs: []string{"production"}}
	acc := func(oid, cible string, signataires ...string) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: oid, Env: "production", Action: "core.trust.remove"},
			Valeurs: map[string]string{"credential_id": cible}, SHA256: "ab", Signataires: signataires}
	}
	// Vérifié quand la Tablette était encore là : retirer le Mac, signé par l'iPhone et la Tablette.
	tardif := acc("r1", mac.ID, tel.ID, tab.ID)
	if err := l.ControlerSignaturesRetrait("core.trust.remove", tardif.Valeurs, tardif.Signataires, ex.Envs); err != nil {
		t.Fatalf("avant : %v", err)
	}
	// Entre-temps, la Tablette sort (PC + Mac).
	premier := acc("r0", tab.ID, pc.ID, mac.ID)
	if err := ex.Reserver(premier); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(premier)
	ex.Attendre()
	if r := resultatDe(t, boite); r.Status != "succeeded" {
		t.Fatalf("premier retrait : %+v", r)
	}
	// Restent PC et iPhone après le Mac : deux signatures restantes exigées, une seule (l'iPhone) : refusé.
	if err := ex.Reserver(tardif); !errors.Is(err, confiance.ErrSignaturesRetrait) {
		t.Fatalf("retrait tardif : %v", err)
	}
	// L'exécution rejuge aussi (sous le verrou de l'écriture) : rien n'est retiré.
	if _, err := l.RetirerSigne("core.trust.remove", tardif.Valeurs, tardif.Signataires, ex.Envs); !errors.Is(err, confiance.ErrSignaturesRetrait) {
		t.Fatalf("exécution : %v", err)
	}
	if _, ok := l.Trouver(mac.ID); !ok || l.Taille() != 3 {
		t.Fatalf("le Mac devait rester : %d passkeys", l.Taille())
	}
}
