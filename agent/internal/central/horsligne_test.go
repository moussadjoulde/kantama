package central

// Lot G : `kantama agent appliquer` vérifie un ordre remis par fichier EXACTEMENT comme par la connexion
// (confiance, rôles du lot B, espace résilié du lot D, domaines du lot E, expiration, anti-rejeu écrit),
// puis l'exécute et signe un rapport « via: file ».

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/confiance"
	"kantama/agent/internal/garde"
	"kantama/agent/internal/horsligne"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

type commandeurImmediat struct{}

func (commandeurImmediat) Executer(_ context.Context, ligne func(string, string), _ string, args ...string) (int, error) {
	ligne(actions.FluxSortie, "bonjour "+args[len(args)-1])
	return 0, nil
}

func (commandeurImmediat) Sortie(context.Context, string, ...string) ([]byte, error) {
	return []byte("c0ffee\n"), nil
}

func TestAppliquerFichierVerifieCommeLaConnexion(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "compose.yml"), []byte("services: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Analyser([]byte(manifesteExec))
	if err != nil {
		t.Fatal(err)
	}
	id, err := identite.Creer(filepath.Join(dir, "id.pem"))
	if err != nil {
		t.Fatal(err)
	}
	pol := webauthn.Politique{RPID: "console.exemple.com", Origines: []string{"https://console.exemple.com"}, ExigerUV: true}
	opt := webauthntest.Options{RPID: pol.RPID, Origine: pol.Origines[0]}
	l, err := confiance.Charger(filepath.Join(dir, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	pc, bob, intrus, client := webauthntest.NouveauES256("PC"), webauthntest.NouveauES256("Bob"), webauthntest.NouveauES256("intrus"), webauthntest.NouveauES256("ops")
	bob.Cle.Member = "usr_bob"
	client.Cle.RPID = "ops.client.com"
	for _, c := range []webauthn.Cle{pc.Cle, bob.Cle} {
		if err := l.Ajouter(c); err != nil {
			t.Fatal(err)
		}
	}
	// Bob ne signe qu'en préproduction (lot B).
	if err := l.DefinirMembre(confiance.Membre{ID: "usr_bob", Name: "Bob", Sign: []string{"preproduction"}}, m.Environments); err != nil {
		t.Fatal(err)
	}
	// Domaine personnalisé (lot E) accepté par core.rp.add : sa passkey ne vaut que depuis SES origines.
	if err := l.AjouterRP(confiance.RP{RPID: "ops.client.com", Origins: []string{"https://ops.client.com"}, AddedAt: 1}, pol.RPID); err != nil {
		t.Fatal(err)
	}
	if err := l.Ajouter(client.Cle); err != nil {
		t.Fatal(err)
	}

	horloge := time.Unix(1_800_000_000, 0)
	espace := garde.ChargerEspace(dir)
	boiteHL := horsligne.NouvelleBoite(dir)
	appliquer := func(o map[string]any, signataires ...*webauthntest.Authentificateur) (horsligne.Rapport, Recu) {
		t.Helper()
		octets, _ := json.Marshal(o)
		env := ordre.Enveloppe{Order: webauthn.Encoder64(octets)}
		for _, s := range signataires {
			op := opt
			if s == client && o["env"] == "preproduction" { // signée depuis son domaine
				op = webauthntest.Options{RPID: "ops.client.com", Origine: "https://ops.client.com"}
			}
			env.Approvals = append(env.Approvals, s.Signer(ordre.Defi(octets), op))
		}
		e, _ := json.Marshal(env)
		// Un processus « appliquer » neuf à chaque fois (démarré maintenant), sur le même dossier d'état.
		v := ordre.Nouveau(ordre.Options{Agent: id.Empreinte(), Manifeste: m, Confiance: l, Politique: pol, Demarrage: horloge,
			Maintenant: func() time.Time { return horloge }, Espace: espace, Registre: ordre.NouveauRegistre(dir), Via: ordre.ViaFichier})
		ex := &Executeur{Identite: id, Boite: NouvelleBoite(), Confiance: l, Envs: m.Environments, Espace: espace, Maintenant: func() time.Time { return horloge },
			Actions: &actions.Executant{Manifeste: m, Base: dir, Cmd: commandeurImmediat{}}}
		opts := OptionsConnexion{Identite: id, Verifieur: v, Maintenant: func() time.Time { return horloge }, HorsLigne: boiteHL}
		r, recu, err := AppliquerFichier(opts, ex, &horsligne.Fichier{Format: horsligne.FormatOrdre, Envelope: e})
		if err != nil {
			t.Fatal(err)
		}
		if err := boiteHL.Deposer(r); err != nil {
			t.Fatal(err)
		}
		return r, recu
	}
	n := 0
	ordreDiffere := func(env string, emis int64, duree int64) map[string]any {
		n++
		return map[string]any{"v": 1, "id": "ordre-fichier-" + strings.Repeat("0", 6) + string(rune('a'+n)), "agent": id.Empreinte(), "project": "essai",
			"env": env, "action": "outil.saluer", "params": map[string]any{"nom": "Awa"}, "issued_at": emis, "expires_at": emis + duree,
			"nonce": webauthn.Encoder64([]byte("0123456789abcdef")), "deferred": true}
	}

	// Signé 30 h plus tôt pour 48 h : accepté, exécuté, reçu et résultat signés « via: file ».
	premier := ordreDiffere("production", horloge.Add(-30*time.Hour).Unix(), 48*3600)
	r, recu := appliquer(premier, pc)
	if recu.Status != "accepted" || recu.Via != "file" {
		t.Fatalf("ordre en différé par fichier : %+v", recu)
	}
	octets, _ := webauthn.Decoder64(r.Receipt)
	sig, _ := webauthn.Decoder64(r.ReceiptSignature)
	if !identite.VerifierDomaine(id.Public, sig, identite.DomaineRecu, octets) || !strings.Contains(string(octets), `"via":"file"`) {
		t.Fatalf("reçu hors ligne mal signé : %s", octets)
	}
	res, _ := webauthn.Decoder64(r.Result)
	sigRes, _ := webauthn.Decoder64(r.ResultSignature)
	var resultat Resultat
	_ = json.Unmarshal(res, &resultat)
	if !identite.VerifierDomaine(id.Public, sigRes, identite.DomaineResultat, res) || resultat.Status != "succeeded" || resultat.Via != "file" || resultat.OrderID != premier["id"] {
		t.Fatalf("résultat hors ligne : %+v", resultat)
	}
	if len(r.Lines) == 0 || !strings.Contains(r.Lines[0].Line+r.Lines[1].Line, "outil.saluer") {
		t.Fatalf("déroulé absent : %+v", r.Lines)
	}

	refus := func(quoi, attendu string, o map[string]any, signataires ...*webauthntest.Authentificateur) {
		t.Helper()
		r, recu := appliquer(o, signataires...)
		if recu.Status != "refused" || !strings.Contains(recu.Reason, attendu) || r.Result != "" {
			t.Fatalf("%s : %+v (attendu « %s »)", quoi, recu, attendu)
		}
	}
	refus("rejeu du même fichier", "déjà exécuté", premier, pc)
	refus("passkey hors de la liste de confiance", "absente de la liste", ordreDiffere("production", horloge.Unix(), 3600), intrus)
	refus("membre non signataire en production (lot B)", "signataire", ordreDiffere("production", horloge.Unix(), 3600), bob)
	if _, recu := appliquer(ordreDiffere("preproduction", horloge.Unix(), 3600), bob); recu.Status != "accepted" {
		t.Fatalf("Bob en préproduction : %+v", recu)
	}
	refus("passkey d'un domaine personnalisé signée hors de son domaine (lot E)", "origine non autorisée", ordreDiffere("production", horloge.Unix(), 3600), client)
	if _, recu := appliquer(ordreDiffere("preproduction", horloge.Unix(), 3600), client); recu.Status != "accepted" {
		t.Fatalf("passkey du domaine, depuis son domaine : %+v", recu)
	}
	refus("expiré", "expiré", ordreDiffere("production", horloge.Add(-49*time.Hour).Unix(), 48*3600), pc)
	refus("ordre ordinaire par fichier", "différé", func() map[string]any {
		o := ordreDiffere("production", horloge.Unix(), 120)
		delete(o, "deferred")
		return o
	}(), pc)

	// Espace résilié (lot D) par la connexion, dans un AUTRE processus : « appliquer » le voit sur le disque.
	autre := garde.ChargerEspace(dir)
	if err := autre.Appliquer(garde.ActionFermeture, horloge.Unix(), "ordre-fermeture", horloge); err != nil {
		t.Fatal(err)
	}
	refus("espace résilié", "résilié", ordreDiffere("production", horloge.Unix(), 3600), pc)

	// Tout ce qui a été traité attend dans la boîte « à remonter » (acceptés comme refus).
	if got := len(boiteHL.Lister()); got != 10 {
		t.Fatalf("%d rapports à remonter, attendu 10", got)
	}
}
