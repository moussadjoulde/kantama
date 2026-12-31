package ordre_test

import (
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

// Équipe (lot B) : manifeste à deux environnements ; « payments.reconcile » exige deux MEMBRES distincts en
// production, une seule signature en préproduction.
const manifesteEquipe = `version: 1
project: {name: kaloum-shop}
environments: [production, preproduction]
services:
  - {name: api, kind: compose, compose: docker-compose.yml}
actions:
  - id: payments.reconcile
    label: Relancer un paiement
    level: single
    signers: {production: 2}
    params:
      - {name: reference, type: string, required: true, pattern: "PAY-[0-9]{1,12}"}
    run: {service: api, command: [reconcile, "{reference}"]}
  - id: cache.clear
    label: Vider le cache
    level: single
    signers: 2
    run: {service: api, command: [clear]}
`

type equipe struct {
	v                  *ordre.Verificateur
	l                  *confiance.Liste
	pc, mac, awa, bob  *webauthntest.Authentificateur
	sansRole, horsList *webauthntest.Authentificateur
}

// Propriétaire : PC et Mac (sans membre). Awa signe partout ; Bob est préparateur en production (il ne
// signe qu'en préproduction) ; une passkey rattachée à un membre sans rôle ; une passkey hors liste.
func nouvelleEquipe(t *testing.T) *equipe {
	t.Helper()
	m, err := manifeste.Analyser([]byte(manifesteEquipe))
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
	if err != nil {
		t.Fatal(err)
	}
	e := &equipe{
		l:        l,
		pc:       webauthntest.NouveauES256("PC"),
		mac:      webauthntest.NouveauES256("Mac"),
		awa:      webauthntest.NouveauES256("Téléphone d'Awa"),
		bob:      webauthntest.NouveauES256("PC de Bob"),
		sansRole: webauthntest.NouveauES256("PC de Chérif"),
		horsList: webauthntest.NouveauES256("inconnu"),
	}
	e.awa.Cle.Member, e.bob.Cle.Member, e.sansRole.Cle.Member = "usr_awa", "usr_bob", "usr_cherif"
	for _, a := range []*webauthntest.Authentificateur{e.pc, e.mac, e.awa, e.bob, e.sansRole} {
		if err := l.Ajouter(a.Cle); err != nil {
			t.Fatal(err)
		}
	}
	envs := m.Environments
	if err := l.DefinirMembre(confiance.Membre{ID: "usr_awa", Name: "Awa", Sign: []string{"production", "preproduction"}}, envs); err != nil {
		t.Fatal(err)
	}
	if err := l.DefinirMembre(confiance.Membre{ID: "usr_bob", Name: "Bob", Sign: []string{"preproduction"}}, envs); err != nil {
		t.Fatal(err)
	}
	e.v = ordre.Nouveau(ordre.Options{
		Agent: agent, Manifeste: m, Confiance: l, Politique: pol,
		Demarrage: t0.Add(-time.Hour), Maintenant: func() time.Time { return t0 },
	})
	return e
}

var numero int

func ordreEquipe(env, action string, params map[string]any) []byte {
	numero++
	o := base()
	o["id"] = fmt.Sprintf("ordre-equipe-%06d", numero)
	o["env"], o["action"], o["params"] = env, action, params
	return octets(o)
}

// La garantie tient côté AGENT : une signature parfaitement valide (bonne passkey, bon défi, bonne origine)
// d'un membre qui n'est pas signataire dans cet environnement est REFUSÉE, même si le central la transmet.
func TestMembreNonSignataireRefuseParLAgent(t *testing.T) {
	e := nouvelleEquipe(t)
	ref := map[string]any{"reference": "PAY-1"}

	// Bob est préparateur en production : sa signature seule, ou ajoutée à celle du propriétaire, est refusée.
	for _, sig := range [][]*webauthntest.Authentificateur{{e.bob}, {e.pc, e.bob}} {
		_, err := e.v.Verifier(enveloppe(ordreEquipe("production", "payments.reconcile", ref), sig...))
		if !errors.Is(err, ordre.ErrSignatures) || !strings.Contains(err.Error(), "n'est pas signataire en production") {
			t.Fatalf("signature d'un préparateur acceptée en production : %v", err)
		}
	}
	// Une passkey rattachée à un membre sans rôle sur cet agent ne compte nulle part.
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "payments.reconcile", ref), e.sansRole)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("membre sans rôle accepté : %v", err)
	}
	// Une passkey absente de la liste reste refusée.
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "payments.reconcile", ref), e.horsList)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("passkey inconnue acceptée : %v", err)
	}
	// En préproduction, Bob signe.
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "payments.reconcile", ref), e.bob)); err != nil {
		t.Fatalf("Bob devait signer en préproduction : %v", err)
	}
}

// signers : N MEMBRES distincts. Deux appareils du même membre ne comptent que pour un.
func TestSignatairesDistincts(t *testing.T) {
	e := nouvelleEquipe(t)
	ref := map[string]any{"reference": "PAY-2"}
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("production", "payments.reconcile", ref), e.pc)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("une signature acceptée pour signers: 2 : %v", err)
	}
	_, err := e.v.Verifier(enveloppe(ordreEquipe("production", "payments.reconcile", ref), e.pc, e.mac))
	if !errors.Is(err, ordre.ErrSignatures) || !strings.Contains(err.Error(), "2 membres distincts requis, 1") {
		t.Fatalf("deux appareils du même membre acceptés : %v", err)
	}
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("production", "payments.reconcile", ref), e.pc, e.awa)); err != nil {
		t.Fatalf("propriétaire + Awa : %v", err)
	}
	// En préproduction, signers vaut 1 pour cette action ; « signers: 2 » (partout) pour cache.clear.
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "payments.reconcile", ref), e.mac)); err != nil {
		t.Fatalf("préproduction : %v", err)
	}
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "cache.clear", map[string]any{}), e.mac)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("signers: 2 partout ignoré : %v", err)
	}
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "cache.clear", map[string]any{}), e.bob, e.awa)); err != nil {
		t.Fatalf("Bob + Awa en préproduction : %v", err)
	}
}

// La confiance de l'agent (core.trust.*, core.member.*) ne se signe que par le propriétaire ou un membre qui
// signe dans TOUS les environnements : personne ne se donne un droit qu'il n'a pas déjà.
func TestGouvernanceDeLaConfiance(t *testing.T) {
	e := nouvelleEquipe(t)
	nouveau := webauthntest.NouveauES256("Nouveau")
	ajout := map[string]any{"credential_id": nouveau.Cle.ID, "alg": "ES256", "public_key": nouveau.Cle.PublicKey, "label": "Nouveau", "member": "usr_bob"}
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "core.trust.add", ajout), e.bob, e.awa)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("Bob a signé la confiance de l'agent : %v", err)
	}
	role := map[string]any{"member": "usr_bob", "name": "Bob", "sign": "production,preproduction"}
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "core.member.set", role), e.bob, e.awa)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("Bob s'est donné la production : %v", err)
	}
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "core.member.set", role), e.pc, e.awa)); err != nil {
		t.Fatalf("propriétaire + Awa : %v", err)
	}
	// Environnement inconnu du manifeste : refusé avant toute signature comptée.
	faux := map[string]any{"member": "usr_bob", "name": "Bob", "sign": "production,inconnu"}
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "core.member.set", faux), e.pc, e.mac)); !errors.Is(err, manifeste.ErrParams) {
		t.Fatalf("environnement inconnu accepté : %v", err)
	}
	if _, err := e.v.Verifier(enveloppe(ordreEquipe("preproduction", "core.member.remove", map[string]any{"member": "usr_bob"}), e.bob)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("Bob a signé un retrait de membre : %v", err)
	}
}

// Liste antérieure au lot B (version 1) : toutes les passkeys sont celles du propriétaire, qui signe partout.
func TestListeVersion1Compatible(t *testing.T) {
	e := nouvelleEquipe(t)
	for _, c := range e.l.Cles() {
		if c.Member == "" {
			if err := e.l.PeutSigner(c, "production", true, []string{"production", "preproduction"}); err != nil {
				t.Fatalf("propriétaire : %v", err)
			}
		}
	}
	if err := e.l.PeutSigner(webauthn.Cle{Label: "x", Member: "usr_bob"}, "production", false, nil); !errors.Is(err, confiance.ErrRole) {
		t.Fatalf("Bob en production : %v", err)
	}
}
