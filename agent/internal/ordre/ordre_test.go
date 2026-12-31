package ordre_test

import (
	"encoding/json"
	"errors"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/garde"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

const agent = "a1b2c3d4e5f60718"

var (
	pol = webauthn.Politique{RPID: "console.exemple.com", Origines: []string{"https://console.exemple.com"}, ExigerUV: true}
	opt = webauthntest.Options{RPID: pol.RPID, Origine: pol.Origines[0]}
	t0  = time.Unix(1_800_000_000, 0)
)

type banc struct {
	v       *ordre.Verificateur
	pc, mac *webauthntest.Authentificateur
	intrus  *webauthntest.Authentificateur
	horloge time.Time
}

func nouveauBanc(t *testing.T) *banc {
	t.Helper()
	m, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
	if err != nil {
		t.Fatal(err)
	}
	b := &banc{
		pc:      webauthntest.NouveauES256("PC"),
		mac:     webauthntest.NouveauES256("Mac"),
		intrus:  webauthntest.NouveauES256("intrus"),
		horloge: t0,
	}
	for _, a := range []*webauthntest.Authentificateur{b.pc, b.mac} {
		if err := l.Ajouter(a.Cle); err != nil {
			t.Fatal(err)
		}
	}
	b.v = ordre.Nouveau(ordre.Options{
		Agent: agent, Manifeste: m, Confiance: l, Politique: pol,
		Demarrage:  t0.Add(-time.Hour),
		Maintenant: func() time.Time { return b.horloge },
	})
	return b
}

func base() map[string]any {
	return map[string]any{
		"v": 1, "id": "ordre-0000000000000001", "agent": agent,
		"project": "kaloum-shop", "env": "production",
		"action": "payments.reconcile", "params": map[string]any{"reference": "PAY-1042"},
		"issued_at": t0.Unix(), "expires_at": t0.Unix() + 120,
		"nonce": webauthn.Encoder64([]byte("0123456789abcdef")),
	}
}

func octets(o map[string]any) []byte {
	b, _ := json.Marshal(o)
	return b
}

func enveloppe(ord []byte, signataires ...*webauthntest.Authentificateur) []byte {
	defi := ordre.Defi(ord)
	env := ordre.Enveloppe{Order: webauthn.Encoder64(ord)}
	for _, s := range signataires {
		env.Approvals = append(env.Approvals, s.Signer(defi, opt))
	}
	b, _ := json.Marshal(env)
	return b
}

func TestOrdreSimpleAccepte(t *testing.T) {
	b := nouveauBanc(t)
	acc, err := b.v.Verifier(enveloppe(octets(base()), b.pc))
	if err != nil {
		t.Fatal(err)
	}
	argv := acc.Action.Argv(acc.Valeurs)
	if strings.Join(argv, " ") != "python -m app.ops.paiements reconcile --reference PAY-1042" {
		t.Fatalf("argv = %q", argv)
	}
}

func TestDoubleValidation(t *testing.T) {
	o := base()
	o["action"] = "escrow.release"
	o["params"] = map[string]any{"delivery_id": 42, "amount": 1250000, "reason": "livraison confirmée"}

	b := nouveauBanc(t)
	if _, err := b.v.Verifier(enveloppe(octets(o), b.pc)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("une seule passkey acceptée pour une action double : %v", err)
	}
	if _, err := b.v.Verifier(enveloppe(octets(o), b.pc, b.pc)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("la même passkey comptée deux fois : %v", err)
	}
	if _, err := b.v.Verifier(enveloppe(octets(o), b.pc, b.mac)); err != nil {
		t.Fatalf("PC + Mac refusés : %v", err)
	}
}

func TestRejeu(t *testing.T) {
	b := nouveauBanc(t)
	env := enveloppe(octets(base()), b.pc)
	if _, err := b.v.Verifier(env); err != nil {
		t.Fatal(err)
	}
	if _, err := b.v.Verifier(env); !errors.Is(err, ordre.ErrRejeu) {
		t.Fatalf("rejeu accepté : %v", err)
	}
}

func TestOrdreRejoueApresRedemarrage(t *testing.T) {
	// Un agent redémarré oublie les ordres vus, mais refuse tout ordre émis
	// avant son démarrage : un ordre déjà exécuté ne peut pas repasser.
	b := nouveauBanc(t)
	env := enveloppe(octets(base()), b.pc)
	if _, err := b.v.Verifier(env); err != nil {
		t.Fatal(err)
	}
	m, _ := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	l, _ := confiance.Charger(filepath.Join(t.TempDir(), "c.json"))
	_ = l.Ajouter(b.pc.Cle)
	redemarre := ordre.Nouveau(ordre.Options{
		Agent: agent, Manifeste: m, Confiance: l, Politique: pol,
		Demarrage:  t0.Add(10 * time.Second),
		Maintenant: func() time.Time { return t0.Add(11 * time.Second) },
	})
	if _, err := redemarre.Verifier(env); !errors.Is(err, ordre.ErrAvantDemarrage) {
		t.Fatalf("ordre rejoué après redémarrage : %v", err)
	}
}

func TestRefus(t *testing.T) {
	type modif func(map[string]any)
	cas := []struct {
		nom     string
		modif   modif
		attendu error
	}{
		{"autre agent", func(o map[string]any) { o["agent"] = "ffffffffffffffff" }, ordre.ErrDestinataire},
		{"expiré", func(o map[string]any) { o["issued_at"] = t0.Unix() - 200; o["expires_at"] = t0.Unix() - 1 }, ordre.ErrExpire},
		{"futur", func(o map[string]any) { o["issued_at"] = t0.Unix() + 60; o["expires_at"] = t0.Unix() + 120 }, ordre.ErrAvenir},
		{"validité trop longue", func(o map[string]any) { o["expires_at"] = t0.Unix() + 301 }, ordre.ErrDuree},
		{"autre projet", func(o map[string]any) { o["project"] = "autre" }, ordre.ErrHorsCatalogue},
		{"environnement inconnu", func(o map[string]any) { o["env"] = "staging" }, ordre.ErrHorsCatalogue},
		{"action inconnue", func(o map[string]any) { o["action"] = "db.drop" }, ordre.ErrHorsCatalogue},
		{"action limitée à la production", func(o map[string]any) {
			o["env"] = "preproduction"
			o["action"] = "escrow.release"
			o["params"] = map[string]any{"delivery_id": 1, "amount": 10, "reason": "x"}
		}, ordre.ErrHorsCatalogue},
		{"champ inconnu", func(o map[string]any) { o["shell"] = "rm -rf /" }, ordre.ErrFormat},
		{"id trop court", func(o map[string]any) { o["id"] = "abc" }, ordre.ErrFormat},
		{"nonce trop court", func(o map[string]any) { o["nonce"] = "YWJj" }, ordre.ErrFormat},
		{"paramètre hors motif", func(o map[string]any) { o["params"] = map[string]any{"reference": "PAY-1; reboot"} }, manifeste.ErrParams},
	}
	for _, c := range cas {
		t.Run(c.nom, func(t *testing.T) {
			b := nouveauBanc(t)
			o := base()
			c.modif(o)
			if _, err := b.v.Verifier(enveloppe(octets(o), b.pc, b.mac)); !errors.Is(err, c.attendu) {
				t.Fatalf("attendu %v, obtenu %v", c.attendu, err)
			}
		})
	}
}

func TestCentralCompromis(t *testing.T) {
	b := nouveauBanc(t)
	signe := octets(base())

	// a) Le central remplace l'ordre par un autre, en gardant la signature.
	autre := base()
	autre["params"] = map[string]any{"reference": "PAY-9999"}
	env := ordre.Enveloppe{
		Order:     webauthn.Encoder64(octets(autre)),
		Approvals: []webauthn.Assertion{b.pc.Signer(ordre.Defi(signe), opt)},
	}
	brut, _ := json.Marshal(env)
	if _, err := b.v.Verifier(brut); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("ordre substitué accepté : %v", err)
	}

	// b) Le central signe avec sa propre passkey, absente de la liste de l'agent.
	if _, err := b.v.Verifier(enveloppe(signe, b.intrus)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("passkey inconnue acceptée : %v", err)
	}

	// c) Le central glisse une clé en double : deux lecteurs pourraient y lire
	//    deux actions différentes.
	ambigu := []byte(strings.Replace(string(signe), `"action":"payments.reconcile"`,
		`"action":"payments.reconcile","action":"withdrawals.reject"`, 1))
	if _, err := b.v.Verifier(enveloppe(ambigu, b.pc)); !errors.Is(err, ordre.ErrFormat) {
		t.Fatalf("clé en double acceptée : %v", err)
	}

	// d) Signature valide mais faite pour un autre domaine (ex. connexion) :
	//    le défi brut sans préfixe ne correspond pas.
	h := ordre.Enveloppe{
		Order:     webauthn.Encoder64(signe),
		Approvals: []webauthn.Assertion{b.pc.Signer(signe, opt)},
	}
	brut, _ = json.Marshal(h)
	if _, err := b.v.Verifier(brut); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("signature d'un autre domaine acceptée : %v", err)
	}
}

// Lot 5 : core.secrets.apply exige deux appareils dans un environnement protégé (prod…), un ailleurs.
func TestSecretsNiveauParEnvironnement(t *testing.T) {
	b := nouveauBanc(t)
	lot := strings.Repeat("ab", 32)
	ordreSecrets := func(id, env string) []byte {
		o := base()
		o["id"], o["env"], o["action"] = id, env, "core.secrets.apply"
		o["params"] = map[string]any{"service": "api_payment", "batch": lot}
		return octets(o)
	}
	o := ordreSecrets("secrets-prod-0000000001", "production")
	if _, err := b.v.Verifier(enveloppe(o, b.pc)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("production avec une passkey : %v", err)
	}
	o = ordreSecrets("secrets-prod-0000000002", "production")
	if _, err := b.v.Verifier(enveloppe(o, b.pc, b.mac)); err != nil {
		t.Fatalf("production avec deux passkeys : %v", err)
	}
	o = ordreSecrets("secrets-prep-0000000003", "preproduction")
	acc, err := b.v.Verifier(enveloppe(o, b.pc))
	if err != nil || acc.Valeurs["batch"] != lot {
		t.Fatalf("préproduction avec une passkey : %v", err)
	}
	// L'empreinte du lot doit être un SHA-256 hexadécimal complet.
	o2 := base()
	o2["id"], o2["env"], o2["action"] = "secrets-prep-0000000004", "preproduction", "core.secrets.apply"
	o2["params"] = map[string]any{"service": "api_payment", "batch": "abc"}
	if _, err := b.v.Verifier(enveloppe(octets(o2), b.pc)); !errors.Is(err, manifeste.ErrParams) {
		t.Fatalf("empreinte courte : %v", err)
	}
}

// Garde « montant inhabituel » (écrans fidèles, D83) : au-delà de la garde, la vérification humaine
// doit faire partie des octets signés ; l'agent refuse sinon, et refuse une vérification hors garde.
func TestMontantInhabituel(t *testing.T) {
	b := nouveauBanc(t)
	h := &garde.Historique{Chemin: filepath.Join(t.TempDir(), garde.Fichier), Maintenant: func() time.Time { return b.horloge }}
	m, _ := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	esc := m.Catalogue()["escrow.release"]
	l, _ := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
	_ = l.Ajouter(b.pc.Cle)
	_ = l.Ajouter(b.mac.Cle)
	b.v = ordre.Nouveau(ordre.Options{Agent: agent, Manifeste: m, Confiance: l, Politique: pol, Demarrage: t0.Add(-time.Hour),
		Maintenant: func() time.Time { return b.horloge }, Historique: h})
	n := 0
	essai := func(montant int, verifie map[string]any) error {
		n++
		o := base()
		o["id"] = "ordre-garde-00000000" + strconv.Itoa(10+n)
		o["action"] = "escrow.release"
		o["params"] = map[string]any{"delivery_id": 42, "amount": montant, "reason": "livraison confirmée"}
		if verifie != nil {
			o["verified"] = verifie
		}
		_, err := b.v.Verifier(enveloppe(octets(o), b.pc, b.mac))
		return err
	}
	// Seuil fixe (above: 5 000 000).
	if err := essai(6_000_000, nil); err == nil || !strings.Contains(err.Error(), "montant inhabituel") {
		t.Fatalf("au-delà du seuil sans vérification : %v", err)
	}
	if err := essai(6_000_000, map[string]any{"amount": t0.Unix()}); err != nil {
		t.Fatalf("vérifié dans l'ordre signé : %v", err)
	}
	if err := essai(6_000_000, map[string]any{"reason": t0.Unix()}); err == nil {
		t.Fatal("une vérification sur un paramètre sans garde doit être refusée")
	}
	// Multiple de la moyenne (times_average: 3) : seulement à partir de 3 exécutions réussies connues.
	if err := essai(1_250_000, nil); err != nil {
		t.Fatalf("sans historique, pas de moyenne : %v", err)
	}
	for _, v := range []string{"300000", "250000", "350000"} {
		if err := h.Retenir(esc, map[string]string{"amount": v}); err != nil {
			t.Fatal(err)
		}
	}
	if err := essai(1_250_000, nil); err == nil || !strings.Contains(err.Error(), "fois la moyenne") {
		t.Fatalf("4 fois la moyenne sans vérification : %v", err)
	}
	if err := essai(1_250_000, map[string]any{"amount": t0.Unix()}); err != nil {
		t.Fatalf("4 fois la moyenne, vérifié : %v", err)
	}
	if err := essai(900_000, nil); err != nil {
		t.Fatalf("sous 3 fois la moyenne : %v", err)
	}
	// L'historique survit au redémarrage (gardes.json).
	h2 := &garde.Historique{Chemin: h.Chemin, Maintenant: h.Maintenant}
	if moy, k := h2.Moyenne("escrow.release", "amount"); k != 3 || moy != 300000 {
		t.Fatalf("historique relu : %v sur %d", moy, k)
	}
}

func TestEtatDuProjet(t *testing.T) {
	e := garde.ChargerEtat(t.TempDir())
	if e.Admet("payments.reconcile") != nil {
		t.Fatal("projet actif")
	}
	_ = e.Appliquer("core.project.pause", t0)
	if e.Admet("payments.reconcile") == nil || e.Admet("core.project.resume") != nil || e.Admet("core.project.remove") != nil {
		t.Fatal("en pause : tout refusé sauf reprise et retrait")
	}
	_ = e.Appliquer("core.project.resume", t0)
	_ = e.Appliquer("core.project.remove", t0)
	relu := garde.ChargerEtat(filepath.Dir(e.Chemin))
	if relu.Admet("core.project.resume") == nil || !relu.Lire()["removed"].(bool) {
		t.Fatal("retiré : plus aucun ordre, même après redémarrage")
	}
}
