package central

// Lot L : accès d'urgence (bris de glace). L'AGENT vérifie tout : sa politique signée doit prévoir l'urgence (section
// emergency), l'ordre porte une justification signée, il est signé par assez de gestionnaires DISTINCTS (autorisés),
// après le délai de carence signé, sans opposition, dans sa fenêtre ; il ne franchit que les règles permises (gel,
// plages, deny), jamais la liste de confiance, les rôles, l'espace résilié ni la gouvernance.

import (
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/garde"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/politique"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

// bancUrgence : le banc des politiques, avec deux membres : Awa (gestionnaire : signe partout) et Bob (signe en
// production seulement), et le propriétaire (PC, Mac).
type bancUrgence struct {
	*bancPolitique
	awa, bob, carl *webauthntest.Authentificateur
	espace         *garde.EtatEspace
}

func nouveauBancUrgence(t *testing.T) *bancUrgence {
	t.Helper()
	b := &bancUrgence{bancPolitique: nouveauBancPolitique(t)}
	envs := b.m.Environments
	for _, m := range []confiance.Membre{
		{ID: "usr_awa", Name: "Awa", Sign: []string{"production", "preproduction"}},
		{ID: "usr_bob", Name: "Bob", Sign: []string{"production"}},
		{ID: "usr_carl", Name: "Carl", Sign: []string{"production", "preproduction"}},
	} {
		if err := b.l.DefinirMembre(m, envs); err != nil {
			t.Fatal(err)
		}
	}
	b.awa, b.bob, b.carl = webauthntest.NouveauES256("Téléphone d'Awa"), webauthntest.NouveauES256("PC de Bob"), webauthntest.NouveauES256("PC de Carl")
	b.awa.Cle.Member, b.bob.Cle.Member, b.carl.Cle.Member = "usr_awa", "usr_bob", "usr_carl"
	for _, a := range []*webauthntest.Authentificateur{b.awa, b.bob, b.carl} {
		if err := b.l.Ajouter(a.Cle); err != nil {
			t.Fatal(err)
		}
	}
	b.espace = garde.ChargerEspace(b.dossier)
	return b
}

// demarrerUrgence : ce que monte `kantama agent connecter` au lot L (oppositions et registre partagés).
func (b *bancUrgence) demarrerUrgence(via string) *processus {
	e := politique.Charger(b.dossier)
	maintenant := func() time.Time { return b.horloge }
	opp := ordre.NouvellesOppositions(b.dossier)
	v := ordre.Nouveau(ordre.Options{Agent: b.id.Empreinte(), Manifeste: b.m, Confiance: b.l, Politique: polWA, Demarrage: tPol.Add(-time.Hour),
		Maintenant: maintenant, Registre: ordre.NouveauRegistre(b.dossier), Via: via, Regles: e, Oppositions: opp, Espace: b.espace})
	ex := &Executeur{Identite: b.id, Boite: NouvelleBoite(), Confiance: b.l, Envs: b.m.Environments, Politique: e, Catalogue: b.m.Catalogue(),
		Maintenant: maintenant, Oppositions: opp, Registre: v.Registre(), Espace: b.espace}
	return &processus{o: OptionsConnexion{Identite: b.id, Verifieur: v, Reserver: ex.Reserver, Liberer: ex.Liberer, Maintenant: maintenant, Via: via}, ex: ex, e: e}
}

// urgence : octets d'un ordre d'urgence émis maintenant ; carence et fenêtre en secondes.
func (b *bancUrgence) urgence(env, action string, params map[string]any, raison string, carence, fenetre int64) []byte {
	b.n++
	t := b.horloge.Unix()
	o := map[string]any{"v": 1, "id": fmt.Sprintf("ordre-urgence-%06d", b.n), "agent": b.id.Empreinte(), "project": "boutique", "env": env,
		"action": action, "params": params, "issued_at": t, "expires_at": t + carence + fenetre,
		"nonce": webauthn.Encoder64([]byte("0123456789abcdef")), "emergency": map[string]any{"reason": raison, "not_before": t + carence}}
	data, _ := json.Marshal(o)
	return data
}

// politiqueUrgence : core.policy.set signé à deux appareils (ouvrir l'urgence desserre), puis gel de la production.
func (b *bancUrgence) politiqueUrgence(t *testing.T, p *processus, u *politique.Urgence, d politique.Document) {
	t.Helper()
	d.Version, d.Emergency = 1, u
	if d.Timezone == "" {
		d.Timezone = "Africa/Conakry"
	}
	data, h := documentPol(t, d)
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.policy.set", map[string]any{"policy_sha256": h}, 0), b.pc), data), "refused", "desserre")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.policy.set", map[string]any{"policy_sha256": h}, 0), b.pc, b.mac), data), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.freeze.set", map[string]any{"until": b.horloge.Unix() + 6*3600, "reason": "Campagne Tabaski"}, 0), b.pc), nil), "accepted", "")
}

const raisonUrgence = "Paiements en panne depuis 14 h : on déploie le correctif 1.4.2"

func urgenceProduction() *politique.Urgence {
	return &politique.Urgence{Envs: []string{"production"}, Signers: 2, Delay: 0, Duration: 900, Bypass: []string{politique.RegleGel}}
}

// Le bris de glace franchit un gel : deux gestionnaires distincts (le propriétaire et Awa), justification signée ;
// reçu signé « accepted » qui dit la règle franchie. Un ordre ordinaire reste refusé.
func TestUrgenceFranchitUnGel(t *testing.T) {
	b := nouveauBancUrgence(t)
	p := b.demarrerUrgence(ordre.ViaConnexion)
	b.politiqueUrgence(t, p, urgenceProduction(), politique.Document{})
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 0), b.pc, b.awa), nil), "refused", "gel de production")
	r := p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 0, 900), b.pc, b.awa), nil)
	attendu(t, r, "accepted", "")
	if r.Emergency == nil || len(r.Emergency.Bypassed) != 1 || r.Emergency.Bypassed[0] != politique.RegleGel {
		t.Fatalf("reçu sans marque d'urgence : %+v", r.Emergency)
	}
	// Le même ordre, rejoué : refusé (registre écrit).
	ord := b.urgence("production", "db.restore", map[string]any{}, raisonUrgence, 0, 900)
	attendu(t, p.traiter(enveloppePol(ord, b.awa, b.pc), nil), "accepted", "")
	attendu(t, p.traiter(enveloppePol(ord, b.awa, b.pc), nil), "refused", "déjà exécuté")
	// L'inventaire annonce la section d'urgence (le central la reflète).
	if inv := p.e.Inventaire(b.horloge); inv["emergency"] == nil || inv["emergency_v"] != 1 {
		t.Fatalf("inventaire : %v", inv)
	}
}

// Refusé : une seule signature, deux appareils du même membre, un membre qui n'est pas gestionnaire, une passkey hors
// de la liste de confiance, sans justification, justification changée après la signature, expiré.
func TestUrgenceRefuseeSansLesBonnesSignatures(t *testing.T) {
	b := nouveauBancUrgence(t)
	p := b.demarrerUrgence(ordre.ViaConnexion)
	b.politiqueUrgence(t, p, urgenceProduction(), politique.Document{})
	u := func() []byte { return b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 0, 900) }
	attendu(t, p.traiter(enveloppePol(u(), b.pc), nil), "refused", "2 gestionnaires distincts requis pour un ordre d'urgence, 1")
	attendu(t, p.traiter(enveloppePol(u(), b.pc, b.mac), nil), "refused", "2 gestionnaires distincts requis pour un ordre d'urgence, 1")
	attendu(t, p.traiter(enveloppePol(u(), b.pc, b.bob), nil), "refused", "un ordre d'urgence se signe par des gestionnaires")
	inconnu := webauthntest.NouveauES256("Clé volée")
	attendu(t, p.traiter(enveloppePol(u(), b.pc, inconnu), nil), "refused", "signatures")
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, "", 0, 900), b.pc, b.awa), nil), "refused", "justification signée attendue")
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, "vite", 0, 900), b.pc, b.awa), nil), "refused", "justification signée attendue")
	// La justification fait partie des octets signés : la changer après coup casse les deux signatures.
	ord := u()
	var o map[string]any
	_ = json.Unmarshal(ord, &o)
	o["emergency"] = map[string]any{"reason": "Une autre raison, inventée par le central", "not_before": o["issued_at"]}
	falsifie, _ := json.Marshal(o)
	env := ordre.Enveloppe{Order: webauthn.Encoder64(falsifie), Approvals: []webauthn.Assertion{b.pc.Signer(ordre.Defi(ord), optWA), b.awa.Signer(ordre.Defi(ord), optWA)}}
	brut, _ := json.Marshal(env)
	attendu(t, p.traiter(brut, nil), "refused", "signatures")
	// Expiré : la fenêtre signée est passée (horloge de l'agent).
	expire := enveloppePol(u(), b.pc, b.awa)
	b.horloge = b.horloge.Add(901 * time.Second)
	attendu(t, p.traiter(expire, nil), "refused", "ordre expiré")
}

// Jamais franchies : la gouvernance (confiance, membres), l'espace résilié, une règle que la politique ne permet pas de
// franchir, un environnement ou une action hors de la section ; une politique sans urgence ; une fenêtre trop longue.
func TestUrgenceNeFranchitPasLInfranchissable(t *testing.T) {
	b := nouveauBancUrgence(t)
	p := b.demarrerUrgence(ordre.ViaConnexion)
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 0, 900), b.pc, b.awa), nil), "refused",
		"sa politique ne prévoit aucun accès d'urgence")
	u := urgenceProduction()
	u.Actions = []string{"cache.clear"}
	b.politiqueUrgence(t, p, u, politique.Document{Rules: []politique.Regle{{Env: "production", Action: "cache.clear", Deny: true}}})
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 0, 900), b.pc, b.awa), nil), "refused",
		"cache.clear est interdite en production (l'urgence ne franchit pas cette règle)")
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "db.restore", map[string]any{}, raisonUrgence, 0, 900), b.pc, b.awa), nil), "refused",
		"db.restore n'est pas permise en urgence")
	attendu(t, p.traiter(enveloppePol(b.urgence("preproduction", "cache.clear", map[string]any{}, raisonUrgence, 0, 900), b.pc, b.awa), nil), "refused",
		"pas d'accès d'urgence en preproduction")
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 0, 1800), b.pc, b.awa), nil), "refused",
		"fenêtre signée de 30 min")
	// La confiance de l'agent : jamais en urgence.
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "core.trust.remove", map[string]any{"credential_id": b.bob.Cle.ID}, raisonUrgence, 0, 900), b.pc, b.awa), nil),
		"refused", "n'est jamais un ordre d'urgence")
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "core.member.remove", map[string]any{"member": "usr_bob"}, raisonUrgence, 0, 900), b.pc, b.awa), nil),
		"refused", "n'est jamais un ordre d'urgence")
	if _, ok := b.l.Trouver(b.bob.Cle.ID); !ok {
		t.Fatal("la passkey de Bob a été retirée en urgence")
	}
	// Espace résilié : un ordre d'urgence valablement signé est refusé quand même.
	u2 := urgenceProduction()
	u2.Bypass = []string{politique.RegleGel, politique.RegleInterdit}
	b.politiqueUrgence(t, p, u2, politique.Document{})
	if err := b.espace.Appliquer(garde.ActionFermeture, b.horloge.Unix(), "ordre-fermeture-0001", b.horloge); err != nil {
		t.Fatal(err)
	}
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 0, 900), b.pc, b.awa), nil), "refused", "résili")
}

// Membres autorisés : seuls ceux que la politique nomme signent en urgence (Carl est gestionnaire, mais pas nommé).
func TestUrgenceMembresNommes(t *testing.T) {
	b := nouveauBancUrgence(t)
	p := b.demarrerUrgence(ordre.ViaConnexion)
	u := urgenceProduction()
	u.Members = []string{politique.Proprietaire, "usr_awa"}
	b.politiqueUrgence(t, p, u, politique.Document{})
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 0, 900), b.awa, b.carl), nil), "refused",
		"« PC de Carl » n'est pas autorisé à signer en urgence")
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 0, 900), b.awa, b.pc), nil), "accepted", "")
}

// Délai de carence : refusé avant (sans être brûlé), accepté après ; une carence signée plus courte que celle de la
// politique est refusée. Opposition signée pendant la carence (une passkey, Bob qui signe en production) : l'ordre est
// refusé, même après la carence ; trop tard une fois l'ordre reçu. Par fichier : jamais.
func TestUrgenceCarenceEtOpposition(t *testing.T) {
	b := nouveauBancUrgence(t)
	p := b.demarrerUrgence(ordre.ViaConnexion)
	u := urgenceProduction()
	u.Delay = 1800
	b.politiqueUrgence(t, p, u, politique.Document{})
	courte := enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 600, 900), b.pc, b.awa)
	b.horloge = b.horloge.Add(600 * time.Second)
	attendu(t, p.traiter(courte, nil), "refused", "délai de carence signé de 10 min, la politique en exige 30 min")
	ord := enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 1800, 900), b.pc, b.awa)
	attendu(t, p.traiter(ord, nil), "refused", "délai de carence en cours")
	b.horloge = b.horloge.Add(1800 * time.Second)
	attendu(t, p.traiter(ord, nil), "accepted", "")

	// Opposition pendant la carence.
	b.horloge = b.horloge.Add(time.Minute)
	brut := b.urgence("production", "db.restore", map[string]any{}, raisonUrgence, 1800, 900)
	var o map[string]any
	_ = json.Unmarshal(brut, &o)
	vise := enveloppePol(brut, b.pc, b.awa)
	attendu(t, p.traiter(enveloppePol(b.ordre("production", politique.ActionOpposition, map[string]any{"order_id": o["id"]}, 0), b.bob), nil), "accepted", "")
	b.horloge = b.horloge.Add(1800 * time.Second)
	attendu(t, b.demarrerUrgence(ordre.ViaConnexion).traiter(vise, nil), "refused", "opposition signée")
	// Une opposition d'un autre environnement ne vise pas cet ordre ; trop tard une fois l'ordre reçu.
	brut2 := b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 1800, 900)
	_ = json.Unmarshal(brut2, &o)
	attendu(t, p.traiter(enveloppePol(b.ordre("preproduction", politique.ActionOpposition, map[string]any{"order_id": o["id"]}, 0), b.carl), nil), "accepted", "")
	b.horloge = b.horloge.Add(1800 * time.Second)
	attendu(t, p.traiter(enveloppePol(brut2, b.pc, b.awa), nil), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", politique.ActionOpposition, map[string]any{"order_id": o["id"]}, 0), b.bob), nil), "refused", "trop tard")
	// Par fichier : jamais.
	fichier := b.demarrerUrgence(ordre.ViaFichier)
	b.horloge = b.horloge.Add(time.Minute)
	attendu(t, fichier.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 1800, 900), b.pc, b.awa), nil), "refused",
		"jamais par fichier")
}

// Une plage horaire franchie (bypass windows), et le min_signers d'une règle qui s'ajoute aux gestionnaires exigés.
func TestUrgencePlageEtMinSigners(t *testing.T) {
	b := nouveauBancUrgence(t)
	p := b.demarrerUrgence(ordre.ViaConnexion)
	u := urgenceProduction()
	u.Bypass = []string{politique.RegleGel, politique.RegleHoraire}
	// tPol : vendredi 08:00 UTC ; plage du lundi seulement : hors des heures.
	b.politiqueUrgence(t, p, u, politique.Document{Timezone: "UTC",
		Windows: []politique.Plage{{Env: "production", Days: []string{"mon"}, From: "09:00", To: "17:00"}},
		Rules:   []politique.Regle{{Env: "production", Action: "db.restore", MinSigners: 3}}})
	r := p.traiter(enveloppePol(b.urgence("production", "cache.clear", map[string]any{}, raisonUrgence, 0, 900), b.pc, b.awa), nil)
	attendu(t, r, "accepted", "")
	if len(r.Emergency.Bypassed) != 2 {
		t.Fatalf("règles franchies : %v", r.Emergency.Bypassed)
	}
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "db.restore", map[string]any{}, raisonUrgence, 0, 900), b.pc, b.awa), nil), "refused",
		"3 gestionnaires distincts requis")
	attendu(t, p.traiter(enveloppePol(b.urgence("production", "db.restore", map[string]any{}, raisonUrgence, 0, 900), b.pc, b.awa, b.carl), nil), "accepted", "")
}

// Fermer l'urgence se signe à une passkey (serrer) ; la rouvrir plus largement en demande deux (desserrer).
func TestUrgenceDesserrer(t *testing.T) {
	a := urgenceProduction()
	if r := politique.DesserreUrgence(a, nil); len(r) != 0 {
		t.Fatalf("retirer l'urgence ne desserre pas : %v", r)
	}
	n := *a
	n.Signers, n.Delay, n.Bypass = 3, 600, []string{politique.RegleGel}
	if r := politique.DesserreUrgence(a, &n); len(r) != 0 {
		t.Fatalf("plus de signataires, une carence plus longue : serrer, %v", r)
	}
	n2 := *a
	n2.Bypass, n2.Duration = []string{politique.RegleGel, politique.RegleInterdit}, 1800
	if r := politique.DesserreUrgence(a, &n2); len(r) != 2 {
		t.Fatalf("règle franchissable ajoutée et fenêtre plus longue : %v", r)
	}
	if r := politique.DesserreUrgence(nil, a); len(r) != 1 {
		t.Fatalf("ouvrir l'urgence desserre : %v", r)
	}
}
