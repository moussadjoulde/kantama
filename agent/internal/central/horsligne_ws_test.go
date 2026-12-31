package central_test

// Lot G : à la reconnexion, l'agent remonte les rapports des ordres appliqués par fichier, signés, AVANT
// l'inventaire ; il les garde tant que le central n'en a pas accusé réception, puis les efface. Un ordre déjà
// appliqué par fichier et rejoué par la connexion est refusé (reçu signé « déjà exécuté »).

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/central"
	"kantama/agent/internal/confiance"
	"kantama/agent/internal/horsligne"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

func TestRapportHorsLigneRemonteEtAccuse(t *testing.T) {
	b := nouveauBanc(t)
	dossier := t.TempDir()
	m, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	l, _ := confiance.Charger(dossier + "/confiance.json")
	if err := l.Ajouter(b.pc.Cle); err != nil {
		t.Fatal(err)
	}
	demarrage := time.Now().Add(-time.Minute)
	nouveau := func(via string) *ordre.Verificateur {
		return ordre.Nouveau(ordre.Options{Agent: b.id.Empreinte(), Manifeste: m, Confiance: l, Politique: pol.Webauthn(), Demarrage: demarrage,
			Registre: ordre.NouveauRegistre(dossier), Via: via})
	}
	// Ordre en différé, signé avant le démarrage de l'agent, appliqué par fichier pendant la coupure.
	emis := time.Now().Add(-2 * time.Hour)
	o, _ := json.Marshal(map[string]any{"v": 1, "id": "ordre-hors-ligne-000001", "agent": b.id.Empreinte(), "project": "kaloum-shop", "env": "production",
		"action": "payments.reconcile", "params": map[string]any{"reference": "PAY-1042"}, "issued_at": emis.Unix(), "expires_at": emis.Add(24 * time.Hour).Unix(),
		"nonce": webauthn.Encoder64([]byte("0123456789abcdef")), "deferred": true})
	env, _ := json.Marshal(ordre.Enveloppe{Order: webauthn.Encoder64(o), Approvals: []webauthn.Assertion{b.pc.Signer(ordre.Defi(o), webauthntest.Options{RPID: pol.RPID, Origine: pol.Origins[0]})}})
	boiteHL := horsligne.NouvelleBoite(dossier)
	ex := &central.Executeur{Identite: b.id, Boite: central.NouvelleBoite()}
	r, recu, err := central.AppliquerFichier(central.OptionsConnexion{Identite: b.id, Verifieur: nouveau(ordre.ViaFichier), HorsLigne: boiteHL}, ex, &horsligne.Fichier{Format: horsligne.FormatOrdre, Envelope: env})
	if err != nil || recu.Status != "accepted" {
		t.Fatalf("appliquer : %v %+v", err, recu)
	}
	if err := boiteHL.Deposer(r); err != nil {
		t.Fatal(err)
	}

	// Première connexion : le central ne répond pas (pas d'accusé) → le rapport reste dans la boîte.
	srv := httptest.NewServer(b)
	defer srv.Close()
	lancer := func() (context.CancelFunc, chan error) {
		ctx, annuler := context.WithCancel(context.Background())
		fin := make(chan error, 1)
		go func() {
			fin <- central.Connecter(ctx, central.OptionsConnexion{
				Etat: &central.Etat{Central: srv.URL, AgentID: b.agentID, Policy: pol}, Identite: b.id, Version: "test", Verifieur: nouveau(ordre.ViaConnexion),
				Inventaire: func(context.Context) ([]central.Service, central.ResumeManifeste) {
					return nil, central.ResumeManifeste{Project: "kaloum-shop"}
				},
				AttenteMax: 50 * time.Millisecond, HorsLigne: boiteHL,
			})
		}()
		return annuler, fin
	}
	annuler, fin := lancer()
	rapport := func() map[string]any {
		select {
		case m := <-b.horsLigne:
			return m["report"].(map[string]any)
		case <-time.After(5 * time.Second):
			t.Fatal("aucun rapport hors ligne remonté")
		}
		return nil
	}
	rap := rapport()
	octets, _ := webauthn.Decoder64(rap["receipt"].(string))
	sig, _ := webauthn.Decoder64(rap["receipt_signature"].(string))
	if rap["order_id"] != "ordre-hors-ligne-000001" || !identite.VerifierDomaine(b.id.Public, sig, identite.DomaineRecu, octets) || !strings.Contains(string(octets), `"via":"file"`) {
		t.Fatalf("rapport : %v", rap)
	}
	if b.ordreMsg[0] != "offline" {
		t.Fatalf("le rapport doit précéder l'inventaire : %v", b.ordreMsg)
	}
	// Rejoué par la connexion (le central l'avait encore « en attente ») : refusé, reçu signé.
	b.envois <- env
	if rc := b.recu(t); rc.Status != "refused" || !strings.Contains(rc.Reason, "déjà exécuté") || !strings.Contains(rc.Reason, "hors ligne") || rc.Via != "" {
		t.Fatalf("rejeu par la connexion : %+v", rc)
	}
	annuler()
	<-fin
	if len(boiteHL.Lister()) != 1 {
		t.Fatal("sans accusé de réception, le rapport doit rester à remonter")
	}

	// Reconnexion, le central accuse réception : le rapport est renvoyé une fois, puis effacé.
	b.accuser = true
	annuler, fin = lancer()
	defer func() { annuler(); <-fin }()
	rapport()
	deadline := time.Now().Add(5 * time.Second)
	for len(boiteHL.Lister()) != 0 {
		if time.Now().After(deadline) {
			t.Fatal("rapport gardé malgré l'accusé de réception")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
