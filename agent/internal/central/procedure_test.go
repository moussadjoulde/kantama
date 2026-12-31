package central

// Lot J : procédures et ordres planifiés, de bout en bout dans l'agent : Traiter (le même code que la connexion),
// vérificateur réel, politique réelle, exécuteur réel (commandes factices), file des ordres planifiés sur le disque,
// redémarrages simulés sur le même dossier d'état, horloge injectée (jamais de vraie attente).

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/confiance"
	"kantama/agent/internal/garde"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/politique"
	"kantama/agent/internal/sondes"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

const manifesteProcedure = `version: 1
project: {name: boutique}
environments: [production, preproduction]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - {id: cache.clear, label: Vider le cache, level: single, run: {service: outil, command: [vider]}}
  - id: db.migrate
    label: Migrer la base
    level: single
    params: [{name: version, type: string, required: true, pattern: "[0-9]{1,6}"}]
    run: {service: outil, command: [migrer, "{version}"]}
  - {id: db.check, label: Vérifier la base, level: single, run: {service: outil, command: [verifier]}}
  - {id: db.broken, label: Casser, level: single, run: {service: outil, command: [echouer]}}
procedures:
  - id: release
    label: Mise en production
    environments: [production]
    steps:
      - {action: cache.clear}
      - {action: db.migrate}
      - {action: db.check}
  - id: casse
    label: Procédure qui casse
    steps:
      - {action: cache.clear}
      - {action: db.broken}
      - {action: db.check}
`

// commandeurJournal : chaque commande lancée est notée (dans l'ordre) ; « echouer » sort avec 3 ; `pendant` est
// appelé pendant une commande (pour changer la politique au milieu d'une procédure).
type commandeurJournal struct {
	mu      sync.Mutex
	lancees []string
	pendant func(commande string)
}

func (c *commandeurJournal) Executer(_ context.Context, ligne func(string, string), _ string, args ...string) (int, error) {
	i := len(args) - 1
	for i > 0 && args[i-1] != "outil" {
		i--
	}
	cmd := strings.Join(args[i:], " ")
	c.mu.Lock()
	c.lancees = append(c.lancees, cmd)
	f := c.pendant
	c.mu.Unlock()
	if f != nil {
		f(cmd)
	}
	ligne(actions.FluxSortie, "ok "+cmd)
	if strings.HasPrefix(cmd, "echouer") {
		return 3, nil
	}
	return 0, nil
}

func (c *commandeurJournal) Sortie(context.Context, string, ...string) ([]byte, error) {
	return []byte("c0ffee\n"), nil
}

func (c *commandeurJournal) vues() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string{}, c.lancees...)
}

type bancProcedure struct {
	t       *testing.T
	dossier string
	id      *identite.Identite
	l       *confiance.Liste
	m       *manifeste.Manifeste
	pc, mac *webauthntest.Authentificateur
	cmd     *commandeurJournal
	horloge time.Time
	n       int
}

func nouveauBancProcedure(t *testing.T) *bancProcedure {
	t.Helper()
	dossier := t.TempDir()
	if err := os.WriteFile(filepath.Join(dossier, "compose.yml"), []byte("services: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	id, err := identite.Creer(filepath.Join(dossier, "agent.pem"))
	if err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Analyser([]byte(manifesteProcedure))
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(dossier, FichierConfiance))
	if err != nil {
		t.Fatal(err)
	}
	b := &bancProcedure{t: t, dossier: dossier, id: id, l: l, m: m, pc: webauthntest.NouveauES256("PC"), mac: webauthntest.NouveauES256("Mac"),
		cmd: &commandeurJournal{}, horloge: tPol}
	for _, a := range []*webauthntest.Authentificateur{b.pc, b.mac} {
		if err := l.Ajouter(a.Cle); err != nil {
			t.Fatal(err)
		}
	}
	return b
}

// agentJ : un processus de l'agent, monté comme `kantama agent connecter` (registre, politique et file des ordres
// planifiés relus du disque).
type agentJ struct {
	o  OptionsConnexion
	ex *Executeur
	e  *politique.Etat
}

func (b *bancProcedure) demarrer() *agentJ {
	b.t.Helper()
	e := politique.Charger(b.dossier)
	maintenant := func() time.Time { return b.horloge }
	v := ordre.Nouveau(ordre.Options{Agent: b.id.Empreinte(), Manifeste: b.m, Confiance: b.l, Politique: polWA, Demarrage: b.horloge.Add(-time.Hour),
		Maintenant: maintenant, Registre: ordre.NouveauRegistre(b.dossier), Regles: e})
	pl, err := OuvrirPlanifies(b.dossier)
	if err != nil {
		b.t.Fatal(err)
	}
	ex := &Executeur{Identite: b.id, Boite: NouvelleBoite(), Confiance: b.l, Envs: b.m.Environments, Politique: e, Catalogue: b.m.Catalogue(), Maintenant: maintenant,
		Actions: &actions.Executant{Manifeste: b.m, Base: b.dossier, Cmd: b.cmd}, Planifies: pl, Rejuger: v.Rejuger}
	return &agentJ{o: OptionsConnexion{Identite: b.id, Verifieur: v, Reserver: ex.Reserver, Liberer: ex.Liberer, Maintenant: maintenant}, ex: ex, e: e}
}

// ordre : octets d'un ordre émis maintenant ; `plus` complète ou remplace des champs.
func (b *bancProcedure) ordre(action string, params map[string]any, plus map[string]any) []byte {
	b.n++
	o := map[string]any{"v": 1, "id": fmt.Sprintf("ordre-procedure-%06d", b.n), "agent": b.id.Empreinte(), "project": "boutique", "env": "production",
		"action": action, "params": params, "issued_at": b.horloge.Unix(), "expires_at": b.horloge.Unix() + 120,
		"nonce": webauthn.Encoder64([]byte("0123456789abcdef"))}
	for k, v := range plus {
		o[k] = v
	}
	data, _ := json.Marshal(o)
	return data
}

// procedure : ordre core.procedure.run portant les étapes de la procédure `id` de l'agent (valeurs choisies).
func (b *bancProcedure) procedure(id string, etapes []map[string]any, plus map[string]any) []byte {
	p := b.m.ProcedureNommee(id)
	if plus == nil {
		plus = map[string]any{}
	}
	plus["steps"] = etapes
	return b.ordre(manifeste.ActionProcedure, map[string]any{"procedure": id, "procedure_sha256": p.Empreinte()}, plus)
}

func etapesRelease() []map[string]any {
	return []map[string]any{{"action": "cache.clear", "params": map[string]any{}}, {"action": "db.migrate", "params": map[string]any{"version": "42"}},
		{"action": "db.check", "params": map[string]any{}}}
}

// planifie : un ordre db.migrate signé maintenant, à exécuter dans `dans`, fenêtre de `fenetre` secondes.
func (b *bancProcedure) planifie(dans, fenetre int64) []byte {
	nb := b.horloge.Unix() + dans
	return b.ordre("db.migrate", map[string]any{"version": "7"}, map[string]any{"deferred": true, "not_before": nb, "expires_at": nb + fenetre})
}

// traiter : reçu de l'agent, exécution (s'il y a lieu) comprise.
func (a *agentJ) traiter(env []byte) Recu {
	r, acc := a.o.Traiter(env, "")
	if acc != nil {
		a.ex.Lancer(acc)
		a.ex.Attendre()
	}
	return r
}

// passe : un passage de la boucle des ordres planifiés, exécutions comprises.
func (a *agentJ) passe() {
	a.ex.Echus()
	a.ex.Attendre()
}

// sorties : résultats signés (vérifiés avec la clé de l'agent) et lignes du déroulé postés depuis le dernier appel.
func (b *bancProcedure) sorties(a *agentJ) ([]Resultat, []string) {
	b.t.Helper()
	var res []Resultat
	var lignes []string
	for _, m := range a.ex.Boite.prendre() {
		switch m["type"] {
		case "result":
			octets, _ := webauthn.Decoder64(m["result"].(string))
			sig, _ := webauthn.Decoder64(m["signature"].(string))
			if !identite.VerifierDomaine(b.id.Public, sig, identite.DomaineResultat, octets) {
				b.t.Fatal("résultat mal signé")
			}
			var r Resultat
			if err := ordre.DecoderStrict(octets, &r); err != nil {
				b.t.Fatal(err)
			}
			res = append(res, r)
		case "execution":
			lignes = append(lignes, fmt.Sprintf("%s|%s", m["step"], m["line"]))
		}
	}
	return res, lignes
}

func signer(ord []byte, s ...*webauthntest.Authentificateur) []byte { return enveloppePol(ord, s...) }

// Une procédure de trois étapes, signée UNE fois, exécutée dans l'ordre signé ; un seul résultat signé qui détaille
// chaque étape ; le déroulé marque le début et la fin de chacune.
func TestProcedureExecuteeDansLOrdreSignee(t *testing.T) {
	b := nouveauBancProcedure(t)
	a := b.demarrer()
	r := a.traiter(signer(b.procedure("release", etapesRelease(), nil), b.pc))
	attendu(t, r, "accepted", "")
	if got := strings.Join(b.cmd.vues(), " ; "); got != "vider ; migrer 42 ; verifier" {
		t.Fatalf("ordre d'exécution : %s", got)
	}
	res, lignes := b.sorties(a)
	if len(res) != 1 || res[0].Status != "succeeded" || res[0].Procedure != "release" || len(res[0].Steps) != 3 {
		t.Fatalf("résultat : %+v", res)
	}
	for i, s := range res[0].Steps {
		if s.Step != i+1 || s.Status != "succeeded" || s.OrderID != "" {
			t.Fatalf("étape %d : %+v", i+1, s)
		}
	}
	tout := strings.Join(lignes, "\n")
	for _, x := range []string{"etape|1/3 · Vider le cache", "etape|3/3 · Vérifier la base", "etape_fin|terminé", "fin|procédure terminée : 3/3"} {
		if !strings.Contains(tout, x) {
			t.Fatalf("déroulé sans %q :\n%s", x, tout)
		}
	}
}

// Arrêt au premier échec : l'étape suivante n'est jamais lancée ; le résultat le dit, étape par étape.
func TestProcedureArretAuPremierEchec(t *testing.T) {
	b := nouveauBancProcedure(t)
	a := b.demarrer()
	etapes := []map[string]any{{"action": "cache.clear", "params": map[string]any{}}, {"action": "db.broken", "params": map[string]any{}},
		{"action": "db.check", "params": map[string]any{}}}
	env := signer(b.procedure("casse", etapes, nil), b.pc)
	attendu(t, a.traiter(env), "accepted", "")
	if got := strings.Join(b.cmd.vues(), " ; "); got != "vider ; echouer" {
		t.Fatalf("étapes lancées : %s", got)
	}
	res, lignes := b.sorties(a)
	if len(res) != 1 || res[0].Status != "failed" || !strings.Contains(res[0].Reason, "étape 2/3 (db.broken) en échec") {
		t.Fatalf("résultat : %+v", res)
	}
	st := res[0].Steps
	if len(st) != 3 || st[0].Status != "succeeded" || st[1].Status != "failed" || st[2].Status != "skipped" {
		t.Fatalf("étapes : %+v", st)
	}
	if !strings.Contains(strings.Join(lignes, "\n"), "3/3 · non exécutée : arrêt à l'étape 2") {
		t.Fatalf("déroulé : %v", lignes)
	}
	// Rien n'est rejoué sans nouvel ordre : le même, renvoyé, est refusé.
	attendu(t, a.traiter(env), "refused", "déjà exécuté")
	if n := len(b.cmd.vues()); n != 2 {
		t.Fatalf("%d commandes", n)
	}
}

// La signature couvre la liste exacte : le central ne peut ni ajouter, ni retirer, ni réordonner une étape ; une
// liste signée qui n'est pas la procédure de l'agent, ou une procédure modifiée depuis la préparation, est refusée.
func TestProcedureEtapesCouvertesParLaSignature(t *testing.T) {
	b := nouveauBancProcedure(t)
	a := b.demarrer()
	signe := b.procedure("release", etapesRelease(), nil)
	env := signer(signe, b.pc)
	var e ordre.Enveloppe
	_ = json.Unmarshal(env, &e)
	modifier := func(f func([]map[string]any) []map[string]any) []byte {
		var o map[string]any
		_ = json.Unmarshal(signe, &o)
		var st []map[string]any
		data, _ := json.Marshal(o["steps"])
		_ = json.Unmarshal(data, &st)
		o["steps"] = f(st)
		octets, _ := json.Marshal(o)
		x := ordre.Enveloppe{Order: webauthn.Encoder64(octets), Approvals: e.Approvals}
		data, _ = json.Marshal(x)
		return data
	}
	for nom, f := range map[string]func([]map[string]any) []map[string]any{
		"ajoutée": func(s []map[string]any) []map[string]any {
			return append(s, map[string]any{"action": "db.check", "params": map[string]any{}})
		},
		"retirée":     func(s []map[string]any) []map[string]any { return s[:2] },
		"réordonnées": func(s []map[string]any) []map[string]any { return []map[string]any{s[1], s[0], s[2]} },
		"paramètre":   func(s []map[string]any) []map[string]any { s[1]["params"] = map[string]any{"version": "43"}; return s },
	} {
		r := a.traiter(modifier(f))
		if r.Status != "refused" || !strings.Contains(r.Reason, ordre.ErrSignatures.Error()) {
			t.Fatalf("étape %s après la signature : %s « %s »", nom, r.Status, r.Reason)
		}
	}
	// Signées, mais pas la procédure de l'agent.
	inverse := etapesRelease()
	inverse[0], inverse[1] = inverse[1], inverse[0]
	attendu(t, a.traiter(signer(b.procedure("release", inverse, nil), b.pc)), "refused", "étape 1 : db.migrate signée, cache.clear déclarée")
	attendu(t, a.traiter(signer(b.procedure("release", etapesRelease()[:2], nil), b.pc)), "refused", "2 étape(s) signée(s), 3 déclarée(s)")
	autre := b.ordre(manifeste.ActionProcedure, map[string]any{"procedure": "release", "procedure_sha256": strings.Repeat("0", 64)}, map[string]any{"steps": etapesRelease()})
	attendu(t, a.traiter(signer(autre, b.pc)), "refused", "l'empreinte signée n'est pas celle de la procédure")
	// Une procédure ne vise que ses environnements.
	pre := b.procedure("release", etapesRelease(), map[string]any{"env": "preproduction"})
	attendu(t, a.traiter(signer(pre, b.pc)), "refused", "procédure \"release\" en preproduction")
	if len(b.cmd.vues()) != 0 {
		t.Fatalf("étapes lancées : %v", b.cmd.vues())
	}
}

// Une étape que la politique interdit fait refuser la procédure AVANT la première étape ; un gel posé pendant la
// procédure arrête l'étape suivante à son départ.
func TestProcedureJugeeParLaPolitique(t *testing.T) {
	b := nouveauBancProcedure(t)
	a := b.demarrer()
	if err := a.e.Definir(politique.Document{Version: 1, Timezone: "UTC", Windows: []politique.Plage{}, Rules: []politique.Regle{{Env: "production", Action: "db.check", Deny: true}}}, "ordre-pol-0000000001", b.horloge); err != nil {
		t.Fatal(err)
	}
	attendu(t, a.traiter(signer(b.procedure("release", etapesRelease(), nil), b.pc)), "refused", "étape 3/3, db.check : aucune étape n'a été exécutée")
	if len(b.cmd.vues()) != 0 {
		t.Fatalf("étapes lancées malgré le refus : %v", b.cmd.vues())
	}
	// Refusée par la politique : pas inscrite au registre (lot I, D215) ; la même, après l'effacement de la règle, passe.
	if err := a.e.Effacer("ordre-pol-0000000002", b.horloge); err != nil {
		t.Fatal(err)
	}
	// Gel posé pendant l'étape 1 : l'étape 2 est refusée à son départ, la 3 n'est pas lancée.
	b.cmd.pendant = func(c string) {
		if c == "vider" {
			if _, err := a.e.Geler("production", b.horloge.Unix()+3600, "incident", "ordre-gel-0000000001", b.horloge); err != nil {
				t.Error(err)
			}
		}
	}
	attendu(t, a.traiter(signer(b.procedure("release", etapesRelease(), nil), b.pc)), "accepted", "")
	res, _ := b.sorties(a)
	st := res[len(res)-1].Steps
	if len(st) != 3 || st[0].Status != "succeeded" || st[1].Status != "refused" || !strings.Contains(st[1].Reason, "gel de production") || st[2].Status != "skipped" {
		t.Fatalf("étapes : %+v", st)
	}
	if got := strings.Join(b.cmd.vues(), " ; "); got != "vider" {
		t.Fatalf("étapes lancées : %s", got)
	}
}

// Ordre planifié : signé maintenant, gardé par l'agent (reçu « scheduled »), rien avant son heure (horloge de
// l'agent), exécuté une fois à son heure ; le résultat signé porte l'heure signée.
func TestOrdrePlanifieAttenduParLAgent(t *testing.T) {
	b := nouveauBancProcedure(t)
	a := b.demarrer()
	nb := b.horloge.Unix() + 600
	attendu(t, a.traiter(signer(b.planifie(600, 900), b.pc)), "scheduled", "")
	if n := len(a.ex.Planifies.Lister()); n != 1 {
		t.Fatalf("%d ordre(s) gardé(s)", n)
	}
	a.passe()
	b.horloge = time.Unix(nb-1, 0)
	a.passe()
	if len(b.cmd.vues()) != 0 {
		t.Fatalf("exécuté avant son heure : %v", b.cmd.vues())
	}
	b.horloge = time.Unix(nb, 0)
	a.passe()
	a.passe()
	if got := strings.Join(b.cmd.vues(), " ; "); got != "migrer 7" {
		t.Fatalf("exécutions : %s", got)
	}
	res, _ := b.sorties(a)
	if len(res) != 1 || res[0].Status != "succeeded" || res[0].NotBefore != nb {
		t.Fatalf("résultat : %+v", res)
	}
	if len(a.ex.Planifies.Lister()) != 0 || len(a.ex.Planifies.Interrompus()) != 0 {
		t.Fatal("file des ordres planifiés non vidée")
	}
}

// Agent arrêté pendant toute la fenêtre signée : rien n'est exécuté ; au redémarrage, résultat signé « fenêtre
// dépassée ». Arrêté puis relancé DANS la fenêtre : exécuté (en retard, mais dans ce qui a été signé).
func TestOrdrePlanifieFenetreSignee(t *testing.T) {
	b := nouveauBancProcedure(t)
	a := b.demarrer()
	t0 := b.horloge
	attendu(t, a.traiter(signer(b.planifie(600, 600), b.pc)), "scheduled", "")
	attendu(t, a.traiter(signer(b.planifie(600, 600), b.pc)), "scheduled", "")
	// Arrêt ; redémarrage 1 200 s plus tard : la fenêtre (600 → 1 200) est passée.
	b.horloge = t0.Add(1200 * time.Second)
	a = b.demarrer()
	a.passe()
	if len(b.cmd.vues()) != 0 {
		t.Fatalf("exécuté hors de sa fenêtre : %v", b.cmd.vues())
	}
	res, _ := b.sorties(a)
	if len(res) != 2 || res[0].Status != "failed" || !strings.Contains(res[0].Reason, "fenêtre d'exécution signée dépassée") {
		t.Fatalf("résultat : %+v", res)
	}
	// Relancé dans la fenêtre : exécuté.
	b.horloge = t0
	attendu(t, a.traiter(signer(b.planifie(600, 600), b.pc)), "scheduled", "")
	b.horloge = t0.Add(900 * time.Second)
	a = b.demarrer()
	a.passe()
	if got := strings.Join(b.cmd.vues(), " ; "); got != "migrer 7" {
		t.Fatalf("exécutions : %s", got)
	}
}

// Annulation : un ordre signé core.schedule.cancel (une passkey) retire l'ordre de la file avant son reçu ; l'ordre
// annulé reçoit un résultat signé « cancelled » et ne s'exécute jamais. Une seconde annulation est refusée.
func TestOrdrePlanifieAnnule(t *testing.T) {
	b := nouveauBancProcedure(t)
	a := b.demarrer()
	ord := b.planifie(600, 600)
	var o ordre.Ordre
	_ = json.Unmarshal(ord, &o)
	attendu(t, a.traiter(signer(ord, b.pc)), "scheduled", "")
	// Annulation signée dans un autre environnement : refusée, rien n'est retiré.
	autre := b.ordre(manifeste.ActionAnnulation, map[string]any{"order_id": o.ID}, map[string]any{"env": "preproduction"})
	attendu(t, a.traiter(signer(autre, b.pc)), "refused", "son annulation se signe en production")
	// Projet en pause : un ordre ordinaire est refusé, l'annulation passe (elle ne fait que retirer du pouvoir).
	a.ex.Projet = garde.ChargerEtat(b.dossier)
	if err := a.ex.Projet.Appliquer("core.project.pause", b.horloge); err != nil {
		t.Fatal(err)
	}
	attendu(t, a.traiter(signer(b.ordre("cache.clear", map[string]any{}, nil), b.pc)), "refused", "pause")
	annul := b.ordre(manifeste.ActionAnnulation, map[string]any{"order_id": o.ID}, nil)
	attendu(t, a.traiter(signer(annul, b.pc)), "accepted", "")
	res, _ := b.sorties(a)
	statuts := map[string]string{}
	for _, r := range res {
		statuts[r.OrderID] = r.Status
	}
	if statuts[o.ID] != "cancelled" || len(res) != 2 {
		t.Fatalf("résultats : %+v", res)
	}
	b.horloge = b.horloge.Add(700 * time.Second)
	a.passe()
	if len(b.cmd.vues()) != 0 {
		t.Fatalf("ordre annulé exécuté : %v", b.cmd.vues())
	}
	b.horloge = b.horloge.Add(-700 * time.Second)
	attendu(t, a.traiter(signer(b.ordre(manifeste.ActionAnnulation, map[string]any{"order_id": o.ID}, nil), b.pc)), "refused", "aucun ordre planifié")
}

// Rejeu impossible, même après un redémarrage : l'ordre planifié, gardé sur le disque, est refusé s'il revient
// (registre écrit), et ne s'exécute qu'une fois. Un ordre pris par un agent arrêté en pleine exécution n'est jamais
// rejoué : résultat signé « interrompu » au démarrage.
func TestOrdrePlanifieRejeuEtRedemarrage(t *testing.T) {
	b := nouveauBancProcedure(t)
	a := b.demarrer()
	ord := b.planifie(600, 600)
	env := signer(ord, b.pc)
	attendu(t, a.traiter(env), "scheduled", "")
	a = b.demarrer() // redémarrage
	attendu(t, a.traiter(env), "refused", "déjà exécuté")
	b.horloge = b.horloge.Add(600 * time.Second)
	a.passe()
	a.passe()
	a = b.demarrer()
	attendu(t, a.traiter(env), "refused", "déjà exécuté")
	a.passe()
	if got := strings.Join(b.cmd.vues(), " ; "); got != "migrer 7" {
		t.Fatalf("exécutions : %s", got)
	}

	// Interrompu : pris (renommé) puis l'agent s'arrête avant la fin.
	b.horloge = tPol
	ord2 := b.planifie(600, 600)
	attendu(t, a.traiter(signer(ord2, b.pc)), "scheduled", "")
	var o ordre.Ordre
	_ = json.Unmarshal(ord2, &o)
	if !a.ex.Planifies.Prendre(o.ID) {
		t.Fatal("prendre")
	}
	_, _ = b.sorties(a)
	a = b.demarrer()
	a.ex.Reprendre()
	b.horloge = b.horloge.Add(600 * time.Second)
	a.passe()
	res, _ := b.sorties(a)
	if len(res) != 1 || res[0].OrderID != o.ID || res[0].Status != "failed" || !strings.Contains(res[0].Reason, "interrompue") {
		t.Fatalf("résultat : %+v", res)
	}
	if got := strings.Join(b.cmd.vues(), " ; "); got != "migrer 7" {
		t.Fatalf("ordre interrompu rejoué : %s", got)
	}
}

// La politique est jugée à l'heure de l'exécution, pas à la réception : un gel en cours à la signature mais fini à
// l'heure prévue n'empêche rien ; un gel en cours à l'heure prévue refuse l'ordre (résultat signé). Une passkey
// retirée entre-temps ne compte plus : l'ordre est refusé à son heure.
func TestOrdrePlanifieJugeASonHeure(t *testing.T) {
	b := nouveauBancProcedure(t)
	a := b.demarrer()
	t0 := b.horloge
	if _, err := a.e.Geler("production", t0.Unix()+300, "courte", "ordre-gel-0000000002", t0); err != nil {
		t.Fatal(err)
	}
	attendu(t, a.traiter(signer(b.planifie(600, 600), b.pc)), "scheduled", "")
	attendu(t, a.traiter(signer(b.planifie(4000, 600), b.pc)), "scheduled", "")
	attendu(t, a.traiter(signer(b.planifie(5000, 600), b.mac)), "scheduled", "")
	b.horloge = t0.Add(600 * time.Second)
	a.passe()
	if got := strings.Join(b.cmd.vues(), " ; "); got != "migrer 7" {
		t.Fatalf("exécutions : %s", got)
	}
	if _, err := a.e.Geler("production", t0.Unix()+4500, "longue", "ordre-gel-0000000003", b.horloge); err != nil {
		t.Fatal(err)
	}
	b.horloge = t0.Add(4000 * time.Second)
	a.passe()
	if res, _ := b.sorties(a); len(res) != 2 || res[1].Status != "failed" || !strings.Contains(res[1].Reason, "gel de production") {
		t.Fatalf("résultat pendant le gel : %+v", res)
	}
	if err := b.l.Retirer(b.mac.Cle.ID, b.m.Environments); err != nil {
		t.Fatal(err)
	}
	b.horloge = t0.Add(5000 * time.Second)
	a.passe()
	res, _ := b.sorties(a)
	if len(res) != 1 || res[0].Status != "failed" || !strings.Contains(res[0].Reason, "refusé par l'agent à l'heure prévue") {
		t.Fatalf("résultat : %+v", res)
	}
	if n := len(b.cmd.vues()); n != 1 {
		t.Fatalf("%d exécutions", n)
	}
}

// core.probe.check : attend une sonde saine (lecture seule), ou échoue au bout du délai signé.
func TestAttendreUneSondeSaine(t *testing.T) {
	var mu sync.Mutex
	appels, sain := 0, 2
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		appels++
		if appels <= sain {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()
	ancien := sondePas
	sondePas = 10 * time.Millisecond
	defer func() { sondePas = ancien }()
	m, err := manifeste.Analyser([]byte("version: 1\nproject: {name: boutique}\nenvironments: [production]\nservices:\n  - {name: outil, kind: compose, compose: compose.yml, health: {http: \"" + srv.URL + "/sante\"}}\n"))
	if err != nil {
		t.Fatal(err)
	}
	id, _ := identite.Creer(filepath.Join(t.TempDir(), "id.pem"))
	ex := &Executeur{Identite: id, Boite: NouvelleBoite(), Sondes: func() []sondes.Cible { return sondes.Cibles(m, "", nil, 0, 0) }}
	a := m.Catalogue()[manifeste.ActionSonde]
	acc := func(timeout string) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{ID: "ordre-sonde-000000001", Env: "production", Action: manifeste.ActionSonde}, Action: a,
			Valeurs: map[string]string{"service": "outil", "timeout": timeout}}
	}
	if r := ex.executerUn(acc("5"), func(string, string) {}, "fin"); r.Status != "succeeded" || appels != 3 {
		t.Fatalf("sonde : %+v après %d appels", r, appels)
	}
	mu.Lock()
	appels, sain = 0, 1_000_000
	mu.Unlock()
	debut := time.Now()
	if r := ex.executerUn(acc("5"), func(string, string) {}, "fin"); r.Status != "failed" || !strings.Contains(r.Reason, "toujours en échec") || time.Since(debut) > 7*time.Second {
		t.Fatalf("sonde en échec : %+v", r)
	}
}
