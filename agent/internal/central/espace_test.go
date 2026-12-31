package central

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/garde"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

// Cycle de vie (lot D) : après core.space.close, un ordre VALABLEMENT signé est refusé PAR L'AGENT (reçu
// « refused » signé), quoi que fasse le central ; seule une réouverture signée rend la main. La fermeture
// peut avoir été signée avant le démarrage de l'agent et vivre jusqu'à 31 jours (agent injoignable au
// moment de la résiliation) ; une fermeture signée avant une réouverture n'est plus acceptée.
func TestEspaceResilieRefuseToutOrdre(t *testing.T) {
	pol := webauthn.Politique{RPID: "console.exemple.com", Origines: []string{"https://console.exemple.com"}, ExigerUV: true}
	opt := webauthntest.Options{RPID: pol.RPID, Origine: pol.Origines[0]}
	dir := t.TempDir()
	id, err := identite.Creer(filepath.Join(dir, "id.pem"))
	if err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(dir, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	pc := webauthntest.NouveauES256("PC")
	if err := l.Ajouter(pc.Cle); err != nil {
		t.Fatal(err)
	}
	horloge := time.Unix(1_800_000_000, 0)
	demarrage := horloge.Add(-time.Hour)
	espace := garde.ChargerEspace(dir)
	nouveauVerif := func() *ordre.Verificateur {
		return ordre.Nouveau(ordre.Options{Agent: id.Empreinte(), Manifeste: m, Confiance: l, Politique: pol,
			Demarrage: demarrage, Maintenant: func() time.Time { return horloge }, Espace: espace})
	}
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Confiance: l, Envs: m.Environments, Espace: espace, Maintenant: func() time.Time { return horloge }}
	opts := OptionsConnexion{Identite: id, Verifieur: nouveauVerif(), Reserver: ex.Reserver, Maintenant: func() time.Time { return horloge }}

	n := 0
	envoyer := func(action string, params map[string]any, emis int64, duree int64) Recu {
		n++
		o := map[string]any{"v": 1, "id": "ordre-espace-" + strings.Repeat("0", 8) + string(rune('a'+n)), "agent": id.Empreinte(), "project": "kaloum-shop",
			"env": "production", "action": action, "params": params, "issued_at": emis, "expires_at": emis + duree,
			"nonce": webauthn.Encoder64([]byte("0123456789abcdef"))}
		octets, _ := json.Marshal(o)
		env, _ := json.Marshal(ordre.Enveloppe{Order: webauthn.Encoder64(octets), Approvals: []webauthn.Assertion{pc.Signer(ordre.Defi(octets), opt)}})
		r, acc := opts.Traiter(env, "")
		if acc != nil {
			ex.Lancer(acc)
			ex.Attendre()
		}
		return r
	}
	metier := map[string]any{"reference": "PAY-1042"}

	// Avant : un ordre métier valablement signé est accepté.
	if r := envoyer("payments.reconcile", metier, horloge.Unix(), 120); r.Status != "accepted" {
		t.Fatalf("avant la résiliation : %+v", r)
	}
	// Une durée de 10 jours n'est admise QUE pour la fermeture.
	if r := envoyer("payments.reconcile", metier, horloge.Unix(), 10*86400); r.Status != "refused" || !strings.Contains(r.Reason, "durée") {
		t.Fatalf("un ordre ordinaire de 10 jours devait être refusé : %+v", r)
	}
	// La fermeture, signée AVANT le démarrage de l'agent (agent injoignable) et valable 30 jours : acceptée.
	signeeFermeture := demarrage.Add(-10 * time.Minute).Unix()
	if r := envoyer(garde.ActionFermeture, map[string]any{}, signeeFermeture, 30*86400); r.Status != "accepted" {
		t.Fatalf("fermeture : %+v", r)
	}
	if ferme, _ := espace.FermePar(); !ferme {
		t.Fatal("l'espace devait être fermé sur l'agent")
	}
	// Après : le MÊME genre d'ordre, valablement signé par une passkey de confiance, est refusé par l'agent.
	r := envoyer("payments.reconcile", metier, horloge.Unix()+1, 120)
	if r.Status != "refused" || !strings.Contains(r.Reason, "résilié") {
		t.Fatalf("après core.space.close, un ordre signé devait être refusé : %+v", r)
	}
	for _, a := range []string{"core.trust.remove", "core.project.pause"} {
		p := map[string]any{}
		if a == "core.trust.remove" {
			p["credential_id"] = pc.Cle.ID
		}
		if r := envoyer(a, p, horloge.Unix()+2, 120); r.Status != "refused" || !strings.Contains(r.Reason, "résilié") {
			t.Fatalf("%s accepté sur un espace résilié : %+v", a, r)
		}
	}
	// L'état survit au redémarrage de l'agent (nouveau vérificateur, espace relu sur le disque).
	espace = garde.ChargerEspace(dir)
	ex.Espace = espace
	opts.Verifieur, opts.Reserver = nouveauVerif(), ex.Reserver
	if r := envoyer("payments.reconcile", metier, horloge.Unix()+3, 120); r.Status != "refused" {
		t.Fatalf("après redémarrage : %+v", r)
	}

	// Réouverture signée : la main revient.
	horloge = horloge.Add(time.Minute)
	if r := envoyer(garde.ActionReouverture, map[string]any{}, horloge.Unix(), 120); r.Status != "accepted" {
		t.Fatalf("réouverture : %+v", r)
	}
	if r := envoyer("payments.reconcile", metier, horloge.Unix()+1, 120); r.Status != "accepted" {
		t.Fatalf("après réouverture : %+v", r)
	}
	// Une fermeture signée AVANT cette réouverture (rejeu d'un central) n'est plus acceptée.
	if r := envoyer(garde.ActionFermeture, map[string]any{}, signeeFermeture+5, 30*86400); r.Status != "refused" || !strings.Contains(r.Reason, "réouverture") {
		t.Fatalf("fermeture antérieure rejouée : %+v", r)
	}
	if ferme, _ := espace.FermePar(); ferme {
		t.Fatal("une fermeture rejouée a refermé l'espace")
	}
	// Une réouverture n'a de sens que fermé.
	if r := envoyer(garde.ActionReouverture, map[string]any{}, horloge.Unix()+2, 120); r.Status != "refused" {
		t.Fatalf("réouverture d'un espace ouvert : %+v", r)
	}
	// Une fermeture refaite après la réouverture est de nouveau acceptée.
	if r := envoyer(garde.ActionFermeture, map[string]any{}, horloge.Unix()+3, 86400); r.Status != "accepted" {
		t.Fatalf("nouvelle fermeture : %+v", r)
	}
	if r := envoyer("payments.reconcile", metier, horloge.Unix()+4, 120); r.Status != "refused" {
		t.Fatalf("après la nouvelle fermeture : %+v", r)
	}
}

// Un fichier espace.json illisible ferme l'espace : dans le doute, l'agent refuse.
func TestEspaceIllisibleFerme(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, garde.FichierEspace), []byte("{pas du json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := garde.ChargerEspace(dir).Admet("payments.reconcile", 1); err == nil {
		t.Fatal("un état illisible doit refuser les ordres")
	}
}
