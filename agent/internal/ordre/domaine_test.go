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

// Domaine personnalisé (lot E) : la politique épinglée à l'enrôlement (pol : console.exemple.com) ne change
// pas ; un domaine de client (ops.client.com) n'est accepté qu'après l'ordre signé core.rp.add, et seulement
// pour les passkeys créées sur lui, depuis ses origines exactes.
const domaineClient = "ops.client.com"

type bancDomaine struct {
	v           *ordre.Verificateur
	l           *confiance.Liste
	pc, mac     *webauthntest.Authentificateur // passkeys du propriétaire sur le domaine principal
	opsPC       *webauthntest.Authentificateur // passkey créée sur ops.client.com
	numero      int
	environment []string
}

func nouveauBancDomaine(t *testing.T) *bancDomaine {
	t.Helper()
	m, err := manifeste.Analyser([]byte(manifesteEquipe))
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
	if err != nil {
		t.Fatal(err)
	}
	b := &bancDomaine{l: l, pc: webauthntest.NouveauES256("PC"), mac: webauthntest.NouveauES256("Mac"), opsPC: webauthntest.NouveauES256("PC sur ops"), environment: m.Environments}
	b.opsPC.Cle.RPID = domaineClient
	for _, a := range []*webauthntest.Authentificateur{b.pc, b.mac} {
		if err := l.Ajouter(a.Cle); err != nil {
			t.Fatal(err)
		}
	}
	b.v = ordre.Nouveau(ordre.Options{Agent: agent, Manifeste: m, Confiance: l, Politique: pol, Demarrage: t0.Add(-time.Hour), Maintenant: func() time.Time { return t0 }})
	return b
}

// signer : enveloppe d'un ordre, chaque signataire avec ses options (RP ID, origine) propres.
func (b *bancDomaine) signer(sig map[*webauthntest.Authentificateur]webauthntest.Options) []byte {
	b.numero++
	o := base()
	o["id"] = fmt.Sprintf("ordre-domaine-%06d", b.numero)
	o["env"], o["action"], o["params"] = "production", "core.project.pause", map[string]any{}
	oct := octets(o)
	defi := ordre.Defi(oct)
	env := ordre.Enveloppe{Order: webauthn.Encoder64(oct)}
	for a, opt := range sig {
		env.Approvals = append(env.Approvals, a.Signer(defi, opt))
	}
	brut, _ := json.Marshal(env)
	return brut
}

var surOps = webauthntest.Options{RPID: domaineClient, Origine: "https://" + domaineClient}

// La garantie : une origine que la politique épinglée ne connaît pas reste refusée, quelle que soit la passkey,
// tant qu'aucun ordre SIGNÉ ne l'a ajoutée ; et une fois ajoutée, seulement pour ce domaine, depuis ces origines.
func TestOrigineNonAutoriseeParOrdreSigneRefusee(t *testing.T) {
	b := nouveauBancDomaine(t)

	// 1. Related Origin Requests : une passkey du domaine principal utilisée depuis ops.client.com (RP ID
	//    principal, origine du client). L'agent ne connaît pas cette origine : refusé.
	ror := webauthntest.Options{RPID: pol.RPID, Origine: "https://" + domaineClient}
	if _, err := b.v.Verifier(b.signer(map[*webauthntest.Authentificateur]webauthntest.Options{b.pc: ror, b.mac: ror})); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("origine non autorisée acceptée pour le RP principal : %v", err)
	}

	// 2. Une passkey créée sur ops.client.com ne peut même pas entrer dans la liste tant que le domaine n'y est pas.
	if err := b.l.Ajouter(b.opsPC.Cle); !errors.Is(err, confiance.ErrRPInconnu) {
		t.Fatalf("passkey d'un domaine non autorisé ajoutée : %v", err)
	}

	// 3. Le domaine est ajouté (ce que fait core.rp.add, signé, dans l'exécuteur), puis sa passkey.
	if err := b.l.AjouterRP(confiance.RP{RPID: domaineClient, Origins: []string{"https://" + domaineClient}}, pol.RPID); err != nil {
		t.Fatal(err)
	}
	if err := b.l.Ajouter(b.opsPC.Cle); err != nil {
		t.Fatal(err)
	}
	// Depuis ops.client.com, sur son RP ID : acceptée.
	if _, err := b.v.Verifier(b.signer(map[*webauthntest.Authentificateur]webauthntest.Options{b.opsPC: surOps})); err != nil {
		t.Fatalf("signature depuis le domaine ajouté par ordre signé refusée : %v", err)
	}

	// 4. Même passkey, mais depuis une origine voisine non listée (sous-domaine du client) : refusée.
	voisine := webauthntest.Options{RPID: domaineClient, Origine: "https://evil." + domaineClient}
	if _, err := b.v.Verifier(b.signer(map[*webauthntest.Authentificateur]webauthntest.Options{b.opsPC: voisine})); !errors.Is(err, ordre.ErrSignatures) || !strings.Contains(err.Error(), "origine") {
		t.Fatalf("origine non listée acceptée : %v", err)
	}
	// 5. Passkey du domaine du client présentée avec le RP ID principal (assertion fabriquée) : refusée.
	melange := webauthntest.Options{RPID: pol.RPID, Origine: "https://" + domaineClient}
	if _, err := b.v.Verifier(b.signer(map[*webauthntest.Authentificateur]webauthntest.Options{b.opsPC: melange})); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("rpId mélangé accepté : %v", err)
	}
	// 6. Passkey principale présentée depuis l'origine du client, même après l'ajout du domaine : toujours
	//    refusée (le domaine ajouté ne vaut que pour SES passkeys).
	if _, err := b.v.Verifier(b.signer(map[*webauthntest.Authentificateur]webauthntest.Options{b.pc: ror})); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("passkey principale acceptée depuis l'origine du client : %v", err)
	}
}

// Bascule sans casse : après l'ajout du domaine, les anciennes passkeys signent comme avant, depuis la console
// principale ; un ordre peut réunir une ancienne et une nouvelle passkey. Après le retrait du domaine, ses
// passkeys sortent de la liste et ne signent plus ; les anciennes, toujours.
func TestBasculeSansCasse(t *testing.T) {
	b := nouveauBancDomaine(t)
	principale := webauthntest.Options{RPID: pol.RPID, Origine: pol.Origines[0]}
	if err := b.l.AjouterRP(confiance.RP{RPID: domaineClient, Origins: []string{"https://" + domaineClient}}, pol.RPID); err != nil {
		t.Fatal(err)
	}
	if err := b.l.Ajouter(b.opsPC.Cle); err != nil {
		t.Fatal(err)
	}
	simple := func(sig map[*webauthntest.Authentificateur]webauthntest.Options) error {
		_, err := b.v.Verifier(b.signer(sig))
		return err
	}
	if err := simple(map[*webauthntest.Authentificateur]webauthntest.Options{b.pc: principale}); err != nil {
		t.Fatalf("ancienne passkey refusée après l'ajout du domaine : %v", err)
	}
	if err := simple(map[*webauthntest.Authentificateur]webauthntest.Options{b.opsPC: surOps}); err != nil {
		t.Fatalf("nouvelle passkey refusée sur son domaine : %v", err)
	}
	// Retrait du domaine : ses passkeys partent avec lui (jamais si la liste devenait ingouvernable).
	if err := b.l.ControlerRetraitRP("autre.client.com", b.environment); !errors.Is(err, confiance.ErrRPInconnu) {
		t.Fatalf("retrait d'un domaine inconnu : %v", err)
	}
	n, err := b.l.RetirerRP(domaineClient, b.environment)
	if err != nil || n != 1 {
		t.Fatalf("retrait : n=%d err=%v", n, err)
	}
	if err := simple(map[*webauthntest.Authentificateur]webauthntest.Options{b.opsPC: surOps}); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("passkey d'un domaine retiré acceptée : %v", err)
	}
	if err := simple(map[*webauthntest.Authentificateur]webauthntest.Options{b.mac: principale}); err != nil {
		t.Fatalf("ancienne passkey refusée après le retrait du domaine : %v", err)
	}
}

// Le domaine principal ne s'ajoute pas comme domaine supplémentaire ; une origine Android, une origine hors du
// domaine ou un nom mal formé sont refusés ; un domaine dont toutes les passkeys de gouvernance dépendent ne
// se retire pas.
func TestControlesDuDomaine(t *testing.T) {
	b := nouveauBancDomaine(t)
	cas := []confiance.RP{
		{RPID: pol.RPID, Origins: []string{"https://" + pol.RPID}},
		{RPID: domaineClient, Origins: []string{"android:apk-key-hash:S2FudGFtYS1lc3NhaS1jZXJ0aWZpY2F0LWFuZHJvaWQ"}},
		{RPID: domaineClient, Origins: []string{"https://client.com"}},
		{RPID: domaineClient, Origins: []string{"http://" + domaineClient}},
		{RPID: "192.168.1.10", Origins: []string{"https://192.168.1.10"}},
		{RPID: "Ops.Client.com", Origins: []string{"https://Ops.Client.com"}},
		{RPID: domaineClient, Origins: nil},
	}
	for _, rp := range cas {
		if err := b.l.ControlerAjoutRP(rp, pol.RPID); err == nil {
			t.Fatalf("domaine accepté à tort : %+v", rp)
		}
	}
	// Essais locaux : http seulement sur un sous-domaine de localhost.
	if err := b.l.ControlerAjoutRP(confiance.RP{RPID: "ops.localhost", Origins: []string{"http://ops.localhost:3360"}}, pol.RPID); err != nil {
		t.Fatalf("domaine d'essai refusé : %v", err)
	}
	// Liste ingouvernable : si les seules passkeys qui restent sont celles du domaine, on ne le retire pas.
	if err := b.l.AjouterRP(confiance.RP{RPID: domaineClient, Origins: []string{"https://" + domaineClient}}, pol.RPID); err != nil {
		t.Fatal(err)
	}
	if err := b.l.AjouterRP(confiance.RP{RPID: domaineClient, Origins: []string{"https://" + domaineClient}}, pol.RPID); !errors.Is(err, confiance.ErrRPDouble) {
		t.Fatalf("domaine en double : %v", err)
	}
	if err := b.l.Ajouter(b.opsPC.Cle); err != nil {
		t.Fatal(err)
	}
	for _, a := range []*webauthntest.Authentificateur{b.pc, b.mac} {
		if err := b.l.Retirer(a.Cle.ID, b.environment); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := b.l.RetirerRP(domaineClient, b.environment); !errors.Is(err, confiance.ErrDerniere) {
		t.Fatalf("retrait du domaine qui porte la dernière passkey : %v", err)
	}
	// La liste se relit telle quelle (version 2, domaine et passkey rattachée).
	relue, err := confiance.Charger(b.l.Chemin())
	if err != nil {
		t.Fatal(err)
	}
	if rps := relue.RPs(); len(rps) != 1 || rps[0].RPID != domaineClient {
		t.Fatalf("domaine non relu : %+v", rps)
	}
	if c, ok := relue.Trouver(b.opsPC.Cle.ID); !ok || c.RPID != domaineClient {
		t.Fatalf("passkey du domaine non relue : %+v", c)
	}
}
