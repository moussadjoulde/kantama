package ordre_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

// D75 (révisée le 2026-11-17) : un ordre qui RETIRE des passkeys de la liste de confiance (core.trust.remove,
// core.member.remove, core.rp.remove) se signe par min(2, passkeys de gouvernance restantes) passkeys distinctes,
// jamais par une passkey qu'il retire. C'est l'AGENT qui l'impose : avant, une seule passkey de gouvernance (volée)
// suffisait chez lui pour retirer, une à une, toutes les autres.

func refuseRetrait(t *testing.T, err error, quoi string) {
	t.Helper()
	if !errors.Is(err, ordre.ErrSignatures) || !strings.Contains(fmt.Sprint(err), confiance.ErrSignaturesRetrait.Error()) {
		t.Fatalf("%s : refus « retrait de la liste de confiance » attendu, %v", quoi, err)
	}
}

// Équipe : propriétaire (PC, Mac) et Awa (signe partout) gouvernent ; Bob signe en préproduction seulement.
func TestRetraitDePasskeyExigeDeuxPasskeysRestantes(t *testing.T) {
	e := nouvelleEquipe(t)
	retrait := func(cible *webauthntest.Authentificateur) []byte {
		return ordreEquipe("production", "core.trust.remove", map[string]any{"credential_id": cible.Cle.ID})
	}

	// La passkey d'Awa, volée, ne retire plus SEULE le Mac du propriétaire (PC et Awa restent : deux gouvernent).
	_, err := e.v.Verifier(enveloppe(retrait(e.mac), e.awa))
	refuseRetrait(t, err, "une passkey de gouvernance seule")
	// Ni avec la signature de la passkey retirée : elle ne compte jamais pour son propre retrait.
	_, err = e.v.Verifier(enveloppe(retrait(e.mac), e.awa, e.mac))
	refuseRetrait(t, err, "signée par la passkey retirée")
	if !strings.Contains(err.Error(), "retire ne le signe pas") {
		t.Fatalf("raison : %v", err)
	}
	// Une passkey sans gouvernance ne retire même pas sa propre voisine.
	if _, err := e.v.Verifier(enveloppe(retrait(e.sansRole), e.bob)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("Bob a retiré une passkey : %v", err)
	}
	// Deux appareils de confiance restants : accepté.
	if _, err := e.v.Verifier(enveloppe(retrait(e.mac), e.pc, e.awa)); err != nil {
		t.Fatalf("PC + Awa : %v", err)
	}
	// Retirer la passkey d'un non-gouvernant (Bob) se signe aussi à deux : trois passkeys gouvernent encore.
	_, err = e.v.Verifier(enveloppe(retrait(e.bob), e.pc))
	refuseRetrait(t, err, "retrait de la passkey de Bob à une signature")
	if _, err := e.v.Verifier(enveloppe(retrait(e.bob), e.pc, e.mac)); err != nil {
		t.Fatalf("deux appareils du propriétaire : %v", err)
	}
}

// Appareil perdu, une seule passkey de gouvernance restante : elle retire l'autre seule (sinon un appareil perdu ne
// se révoquerait jamais) ; mais jamais la sienne.
func TestRetraitAppareilPerduAvecUneSeuleRestante(t *testing.T) {
	b := nouveauBanc(t)
	o := base()
	o["id"], o["action"], o["params"] = "ordre-perdu-000001", "core.trust.remove", map[string]any{"credential_id": b.mac.Cle.ID}
	_, err := b.v.Verifier(enveloppe(octets(o), b.mac))
	refuseRetrait(t, err, "le Mac perdu signe son propre retrait")
	o["id"] = "ordre-perdu-000002"
	if _, err := b.v.Verifier(enveloppe(octets(o), b.pc)); err != nil {
		t.Fatalf("une seule passkey restante : %v", err)
	}
}

// core.member.remove : la passkey d'un gestionnaire ne retire plus seule un autre membre.
func TestRetraitDeMembreExigeDeuxPasskeysRestantes(t *testing.T) {
	e := nouvelleEquipe(t)
	retirerAwa := func() []byte {
		return ordreEquipe("production", "core.member.remove", map[string]any{"member": "usr_awa"})
	}
	retirerBob := func() []byte {
		return ordreEquipe("production", "core.member.remove", map[string]any{"member": "usr_bob"})
	}

	_, err := e.v.Verifier(enveloppe(retirerAwa(), e.pc))
	refuseRetrait(t, err, "Awa retirée par une seule passkey")
	_, err = e.v.Verifier(enveloppe(retirerAwa(), e.pc, e.awa))
	refuseRetrait(t, err, "Awa signe son propre retrait")
	if _, err := e.v.Verifier(enveloppe(retirerAwa(), e.pc, e.mac)); err != nil {
		t.Fatalf("deux appareils du propriétaire : %v", err)
	}
	// La passkey d'Awa, volée, ne retire pas seule Bob ; avec le PC du propriétaire, oui.
	_, err = e.v.Verifier(enveloppe(retirerBob(), e.awa))
	refuseRetrait(t, err, "Bob retiré par une seule passkey")
	if _, err := e.v.Verifier(enveloppe(retirerBob(), e.awa, e.pc)); err != nil {
		t.Fatalf("Awa + PC : %v", err)
	}
}

// core.rp.remove : retirer un domaine retire ses passkeys ; deux passkeys restantes signent, jamais celles du domaine.
func TestRetraitDeDomaineExigeDeuxPasskeysRestantes(t *testing.T) {
	m, err := manifeste.Analyser([]byte(manifesteEquipe))
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
	if err != nil {
		t.Fatal(err)
	}
	pc, mac, ops := webauthntest.NouveauES256("PC"), webauthntest.NouveauES256("Mac"), webauthntest.NouveauES256("PC sur ops")
	ops.Cle.RPID = domaineClient
	if err := l.AjouterRP(confiance.RP{RPID: domaineClient, Origins: []string{"https://" + domaineClient}}, pol.RPID); err != nil {
		t.Fatal(err)
	}
	for _, a := range []*webauthntest.Authentificateur{pc, mac, ops} {
		if err := l.Ajouter(a.Cle); err != nil {
			t.Fatal(err)
		}
	}
	v := ordre.Nouveau(ordre.Options{Agent: agent, Manifeste: m, Confiance: l, Politique: pol, Demarrage: t0.Add(-time.Hour), Maintenant: func() time.Time { return t0 }})
	n := 0
	signer := func(sig map[*webauthntest.Authentificateur]webauthntest.Options) []byte {
		n++
		o := base()
		o["id"] = fmt.Sprintf("ordre-rp-retrait-%06d", n)
		o["action"], o["params"] = "core.rp.remove", map[string]any{"rp_id": domaineClient}
		oct := octets(o)
		env := ordre.Enveloppe{Order: webauthn.Encoder64(oct)}
		for a, op := range sig {
			env.Approvals = append(env.Approvals, a.Signer(ordre.Defi(oct), op))
		}
		brut, _ := json.Marshal(env)
		return brut
	}
	_, err = v.Verifier(signer(map[*webauthntest.Authentificateur]webauthntest.Options{pc: opt}))
	refuseRetrait(t, err, "domaine retiré par une seule passkey")
	_, err = v.Verifier(signer(map[*webauthntest.Authentificateur]webauthntest.Options{pc: opt, ops: surOps}))
	refuseRetrait(t, err, "domaine retiré avec la signature d'une de ses passkeys")
	if _, err := v.Verifier(signer(map[*webauthntest.Authentificateur]webauthntest.Options{pc: opt, mac: opt})); err != nil {
		t.Fatalf("PC + Mac : %v", err)
	}
}
