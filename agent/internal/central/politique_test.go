package central

// Lot I : politiques signées, appliquées par l'agent (gel, plages horaires, règles par environnement). Les ordres
// passent par Traiter, le MÊME code que la connexion et `kantama agent appliquer` (lot G) : vérification, politique
// jugée à l'heure de l'agent, écriture de la politique avant le reçu.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/politique"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

const manifestePolitique = `version: 1
project: {name: boutique}
environments: [production, preproduction]
services:
  - {name: outil, kind: compose, compose: compose.yml}
  - name: web
    kind: app
    deploy: {repo: /tmp/depot, branch: main, port: 3000}
actions:
  - id: cache.clear
    label: Vider le cache
    level: single
    run: {service: outil, command: [clear]}
  - id: db.restore
    label: Restaurer la base
    level: single
    run: {service: outil, command: [restore]}
`

var (
	polWA = webauthn.Politique{RPID: "console.exemple.com", Origines: []string{"https://console.exemple.com"}, ExigerUV: true}
	optWA = webauthntest.Options{RPID: polWA.RPID, Origine: polWA.Origines[0]}
	tPol  = time.Unix(1_800_000_000, 0) // vendredi 15 janvier 2027, 08:00 UTC
)

// bancPolitique : un agent (identité, confiance, manifeste, registre, politique) dont on peut démarrer plusieurs
// processus (connexion, « appliquer ») sur le même dossier d'état, et redémarrer.
type bancPolitique struct {
	t       *testing.T
	dossier string
	id      *identite.Identite
	l       *confiance.Liste
	m       *manifeste.Manifeste
	pc, mac *webauthntest.Authentificateur
	horloge time.Time
	n       int
}

func nouveauBancPolitique(t *testing.T) *bancPolitique {
	t.Helper()
	dossier := t.TempDir()
	id, err := identite.Creer(filepath.Join(dossier, "agent.pem"))
	if err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Analyser([]byte(manifestePolitique))
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(dossier, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	b := &bancPolitique{t: t, dossier: dossier, id: id, l: l, m: m, pc: webauthntest.NouveauES256("PC"), mac: webauthntest.NouveauES256("Mac"), horloge: tPol}
	for _, a := range []*webauthntest.Authentificateur{b.pc, b.mac} {
		if err := l.Ajouter(a.Cle); err != nil {
			t.Fatal(err)
		}
	}
	return b
}

// processus : ce que monte `kantama agent connecter` (ou `appliquer`) — la politique est RELUE du disque.
type processus struct {
	o  OptionsConnexion
	ex *Executeur
	e  *politique.Etat
}

func (b *bancPolitique) demarrer(via string) *processus {
	e := politique.Charger(b.dossier)
	maintenant := func() time.Time { return b.horloge }
	v := ordre.Nouveau(ordre.Options{Agent: b.id.Empreinte(), Manifeste: b.m, Confiance: b.l, Politique: polWA, Demarrage: tPol.Add(-time.Hour),
		Maintenant: maintenant, Registre: ordre.NouveauRegistre(b.dossier), Via: via, Regles: e})
	ex := &Executeur{Identite: b.id, Boite: NouvelleBoite(), Confiance: b.l, Envs: b.m.Environments, Politique: e, Catalogue: b.m.Catalogue(), Maintenant: maintenant}
	return &processus{o: OptionsConnexion{Identite: b.id, Verifieur: v, Reserver: ex.Reserver, Liberer: ex.Liberer, Maintenant: maintenant, Via: via}, ex: ex, e: e}
}

// ordre : octets d'un ordre émis maintenant (valable 2 min, ou `differe` secondes en différé).
func (b *bancPolitique) ordre(env, action string, params map[string]any, differe int64) []byte {
	b.n++
	o := map[string]any{"v": 1, "id": fmt.Sprintf("ordre-politique-%06d", b.n), "agent": b.id.Empreinte(), "project": "boutique", "env": env,
		"action": action, "params": params, "issued_at": b.horloge.Unix(), "expires_at": b.horloge.Unix() + 120,
		"nonce": webauthn.Encoder64([]byte("0123456789abcdef"))}
	if differe > 0 {
		o["expires_at"], o["deferred"] = b.horloge.Unix()+differe, true
	}
	data, _ := json.Marshal(o)
	return data
}

func enveloppePol(ord []byte, signataires ...*webauthntest.Authentificateur) []byte {
	env := ordre.Enveloppe{Order: webauthn.Encoder64(ord)}
	for _, s := range signataires {
		env.Approvals = append(env.Approvals, s.Signer(ordre.Defi(ord), optWA))
	}
	data, _ := json.Marshal(env)
	return data
}

// traiter : reçu de l'agent pour cette enveloppe (et sa pièce jointe), exécution comprise.
func (p *processus) traiter(env []byte, piece []byte) Recu {
	pj := ""
	if piece != nil {
		pj = webauthn.Encoder64(piece)
	}
	r, acc := p.o.Traiter(env, pj)
	if acc != nil {
		p.ex.Lancer(acc)
		p.ex.Attendre()
	}
	return r
}

func attendu(t *testing.T, r Recu, statut, contient string) {
	t.Helper()
	if r.Status != statut || !strings.Contains(r.Reason, contient) {
		t.Fatalf("reçu %s « %s », attendu %s « …%s… »", r.Status, r.Reason, statut, contient)
	}
}

func documentPol(t *testing.T, d politique.Document) ([]byte, string) {
	t.Helper()
	data, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	return data, politique.EmpreinteDocument(data)
}

// Un gel signé (une passkey : serrer) : un ordre VALABLEMENT signé est refusé pendant le gel, reçu signé à l'appui ;
// les gestes de secours passent ; l'autre environnement n'est pas touché ; à la fin du gel, l'ordre passe.
func TestGelSigneRefuseUnOrdreValable(t *testing.T) {
	b := nouveauBancPolitique(t)
	p := b.demarrer(ordre.ViaConnexion)
	fin := tPol.Unix() + 2*3600
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.freeze.set", map[string]any{"until": fin, "reason": "Campagne Tabaski"}, 0), b.pc), nil), "accepted", "")
	if inv := p.e.Inventaire(b.horloge); len(inv["freezes"].([]map[string]any)) != 1 || inv["sha256"] == "" {
		t.Fatalf("inventaire : %v", inv)
	}
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 0), b.pc, b.mac), nil), "refused",
		"refusé par la politique de l'agent : gel de production jusqu'au 2027-01-15 10:00 UTC (Campagne Tabaski)")
	attendu(t, p.traiter(enveloppePol(b.ordre("preproduction", "cache.clear", map[string]any{}, 0), b.pc), nil), "accepted", "")
	// Secours : revenir en arrière, redémarrer ; la gouvernance aussi (ajouter une passkey pendant un gel).
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.rollback", map[string]any{"service": "web"}, 0), b.pc), nil), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.service.restart", map[string]any{"service": "outil"}, 0), b.pc), nil), "accepted", "")
	// Fin du gel (horloge de l'agent) : le même ordre passe.
	b.horloge = time.Unix(fin, 0)
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 0), b.pc), nil), "accepted", "")
}

// Desserrer se signe à deux appareils : la levée du gel à une seule passkey est refusée par l'agent.
func TestLeveeDuGelExigeDeuxAppareils(t *testing.T) {
	b := nouveauBancPolitique(t)
	p := b.demarrer(ordre.ViaConnexion)
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.freeze.set", map[string]any{"until": tPol.Unix() + 3600, "reason": "x"}, 0), b.pc), nil), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.freeze.lift", map[string]any{}, 0), b.pc), nil), "refused", "2 passkey(s) distincte(s) requise(s)")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 0), b.pc), nil), "refused", "gel de production")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.freeze.lift", map[string]any{}, 0), b.pc, b.mac), nil), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 0), b.pc), nil), "accepted", "")
}

// La politique survit au redémarrage : un nouveau processus relit politique.json et refuse encore.
func TestPolitiqueSurvitAuRedemarrage(t *testing.T) {
	b := nouveauBancPolitique(t)
	p := b.demarrer(ordre.ViaConnexion)
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.freeze.set", map[string]any{"until": tPol.Unix() + 3600, "reason": "x"}, 0), b.pc), nil), "accepted", "")
	redemarre := b.demarrer(ordre.ViaConnexion)
	attendu(t, redemarre.traiter(enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 0), b.pc), nil), "refused", "gel de production")
}

// Lot G : un ordre en différé, remis PAR FICHIER, est jugé à l'heure où il s'applique : refusé pendant le gel
// (sans être brûlé), accepté ensuite, tant que sa validité signée court.
func TestOrdreDiffereParFichierPendantUnGel(t *testing.T) {
	b := nouveauBancPolitique(t)
	connexion := b.demarrer(ordre.ViaConnexion)
	fin := tPol.Unix() + 3600
	attendu(t, connexion.traiter(enveloppePol(b.ordre("production", "core.freeze.set", map[string]any{"until": fin, "reason": "Inventaire"}, 0), b.pc), nil), "accepted", "")
	differe := enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 24*3600), b.pc)
	fichier := b.demarrer(ordre.ViaFichier)
	attendu(t, fichier.traiter(differe, nil), "refused", "gel de production")
	b.horloge = time.Unix(fin+60, 0)
	attendu(t, b.demarrer(ordre.ViaFichier).traiter(differe, nil), "accepted", "")
	// Le gel d'un second environnement, posé ensuite, ne change rien à ce qui est déjà exécuté ; rejouer : refusé.
	attendu(t, b.demarrer(ordre.ViaFichier).traiter(differe, nil), "refused", "déjà exécuté")
}

// Une politique que le central aurait changée seul est ignorée : la pièce jointe n'est crue que si son empreinte
// est celle que les passkeys ont signée ; des paramètres changés après coup cassent la signature.
func TestPolitiqueNonSigneeIgnoree(t *testing.T) {
	b := nouveauBancPolitique(t)
	p := b.demarrer(ordre.ViaConnexion)
	signee, empreinte := documentPol(t, politique.Document{Version: 1, Timezone: "Africa/Conakry",
		Rules: []politique.Regle{{Env: "production", Action: "db.restore", Deny: true}}})
	substituee, _ := documentPol(t, politique.Document{Version: 1, Timezone: "Africa/Conakry", Rules: []politique.Regle{}})
	ord := b.ordre("production", "core.policy.set", map[string]any{"policy_sha256": empreinte}, 0)
	attendu(t, p.traiter(enveloppePol(ord, b.pc), substituee), "refused", "n'est pas celle que l'ordre signe")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.policy.set", map[string]any{"policy_sha256": empreinte}, 0), b.pc), nil), "refused", "pièce jointe manque")
	// Paramètres réécrits par le central après la signature.
	var o map[string]any
	_ = json.Unmarshal(ord, &o)
	_, autre := documentPol(t, politique.Document{Version: 1, Timezone: "UTC"})
	o["params"] = map[string]any{"policy_sha256": autre}
	o["id"] = "ordre-politique-falsifie"
	falsifie, _ := json.Marshal(o)
	env := ordre.Enveloppe{Order: webauthn.Encoder64(falsifie), Approvals: []webauthn.Assertion{b.pc.Signer(ordre.Defi(ord), optWA)}}
	brut, _ := json.Marshal(env)
	attendu(t, p.traiter(brut, nil), "refused", "signatures")
	if _, err := os.Stat(filepath.Join(b.dossier, politique.Fichier)); err == nil {
		t.Fatal("politique.json écrit sans ordre signé valable")
	}
	// Enfin, la politique signée, avec SA pièce : appliquée, et db.restore est interdite en production.
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.policy.set", map[string]any{"policy_sha256": empreinte}, 0), b.pc), signee), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "db.restore", map[string]any{}, 0), b.pc, b.mac), nil), "refused", "db.restore est interdite en production")
	// Une pièce d'un format plus récent (champ inconnu) n'est jamais lue à moitié. Lot L : « emergency » est connu, mais
	// une section d'urgence mal formée est refusée, elle aussi.
	recent := []byte(`{"version":1,"timezone":"UTC","windows":[],"rules":[],"futur":{}}`)
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.policy.set", map[string]any{"policy_sha256": politique.EmpreinteDocument(recent)}, 0), b.pc, b.mac), recent), "refused", "illisible")
	vide := []byte(`{"version":1,"timezone":"UTC","windows":[],"rules":[],"emergency":{}}`)
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.policy.set", map[string]any{"policy_sha256": politique.EmpreinteDocument(vide)}, 0), b.pc, b.mac), vide), "refused", "urgence :")
}

// core.policy.set : une passkey si elle ne fait que serrer ; deux appareils dès qu'elle desserre (l'agent compare
// à SA politique). Règles min_signers et plages appliquées.
func TestPolitiqueSerrerEtDesserrer(t *testing.T) {
	b := nouveauBancPolitique(t)
	p := b.demarrer(ordre.ViaConnexion)
	definir := func(d politique.Document, sig ...*webauthntest.Authentificateur) Recu {
		data, h := documentPol(t, d)
		return p.traiter(enveloppePol(b.ordre("production", "core.policy.set", map[string]any{"policy_sha256": h}, 0), sig...), data)
	}
	// tPol : vendredi 08:00 à Conakry. Plage lun–ven 09:00–17:00 en production, deux membres pour db.restore.
	stricte := politique.Document{Version: 1, Timezone: "Africa/Conakry",
		Windows: []politique.Plage{{Env: "production", Days: []string{"mon", "tue", "wed", "thu", "fri"}, From: "09:00", To: "17:00"}},
		Rules:   []politique.Regle{{Env: "preproduction", Action: "db.restore", MinSigners: 2}}}
	attendu(t, definir(stricte, b.pc), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 0), b.pc), nil), "refused",
		"hors des heures autorisées en production (lun–ven 09:00–17:00 Africa/Conakry)")
	attendu(t, p.traiter(enveloppePol(b.ordre("preproduction", "db.restore", map[string]any{}, 0), b.pc, b.mac), nil), "refused",
		"2 membres distincts requis par la politique de l'agent pour db.restore en preproduction")
	// Élargir la plage : desserre → une passkey refusée, deux acceptées.
	large := stricte
	large.Windows = []politique.Plage{{Env: "production", Days: []string{"mon", "tue", "wed", "thu", "fri"}, From: "07:00", To: "17:00"}}
	attendu(t, definir(large, b.pc), "refused", "cette politique desserre (plages élargies en production) : deux appareils requis")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 0), b.pc), nil), "refused", "hors des heures")
	attendu(t, definir(large, b.pc, b.mac), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "cache.clear", map[string]any{}, 0), b.pc), nil), "accepted", "")
	// Une règle sur un geste de secours est refusée : on ne s'enferme pas dehors.
	secours := large
	secours.Rules = append(append([]politique.Regle{}, large.Rules...), politique.Regle{Env: "production", Action: "core.rollback", Deny: true})
	attendu(t, definir(secours, b.pc), "refused", "ne peut pas être visée")
	// Effacer : deux appareils.
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.policy.clear", map[string]any{}, 0), b.pc), nil), "refused", "2 passkey(s)")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.policy.clear", map[string]any{}, 0), b.pc, b.mac), nil), "accepted", "")
}

// Fichier abîmé sur le disque : la porte se ferme (tout ordre jugé est refusé), gouvernance et secours passent.
func TestPolitiqueIllisibleFermeLaPorte(t *testing.T) {
	b := nouveauBancPolitique(t)
	if err := os.WriteFile(filepath.Join(b.dossier, politique.Fichier), []byte("{abîmé"), 0o600); err != nil {
		t.Fatal(err)
	}
	p := b.demarrer(ordre.ViaConnexion)
	attendu(t, p.traiter(enveloppePol(b.ordre("preproduction", "cache.clear", map[string]any{}, 0), b.pc), nil), "refused", "politique illisible")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.rollback", map[string]any{"service": "web"}, 0), b.pc), nil), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.freeze.set", map[string]any{"until": tPol.Unix() + 60, "reason": "x"}, 0), b.pc), nil), "refused", "illisible")
	attendu(t, p.traiter(enveloppePol(b.ordre("production", "core.policy.clear", map[string]any{}, 0), b.pc, b.mac), nil), "accepted", "")
	attendu(t, p.traiter(enveloppePol(b.ordre("preproduction", "cache.clear", map[string]any{}, 0), b.pc), nil), "accepted", "")
}

// Les ordres de politique sont de la gouvernance : jamais en différé, jamais par fichier.
func TestPolitiqueJamaisEnDiffere(t *testing.T) {
	b := nouveauBancPolitique(t)
	attendu(t, b.demarrer(ordre.ViaFichier).traiter(enveloppePol(b.ordre("production", "core.freeze.set", map[string]any{"until": tPol.Unix() + 60, "reason": "x"}, 3600), b.pc), nil),
		"refused", "jamais en différé")
}
