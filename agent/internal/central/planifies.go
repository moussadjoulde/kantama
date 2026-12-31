package central

// Ordres planifiés (lot J) : signés maintenant, exécutés à l'heure signée (not_before), au plus tard à expires_at.
//
// C'est l'AGENT qui attend l'heure, pas le central : l'ordre est transmis dès qu'il est signé ; l'agent le vérifie
// en entier, l'inscrit au registre des ordres vus (lot G : un second passage est refusé, même après un redémarrage),
// le garde sur son disque (<dossier d'état>/planifies/<id>.json, écrit dans un temporaire synchronisé puis renommé)
// AVANT de répondre le reçu « scheduled », puis l'exécute à son heure, même sans connexion : le résultat part par la
// file d'envoi (lot H).
//
// Une seule exécution : à son heure, le fichier est RENOMMÉ (<id>.pris) avant toute chose ; l'agent qui s'arrête
// pendant l'exécution trouve ce fichier au démarrage et signe « interrompu », sans rejouer. À son heure, l'ordre est
// revérifié en entier (signatures contre la liste de confiance d'alors, espace, procédure, politique jugée à cette
// heure-là) : refusé, il ne s'exécute pas, résultat signé à l'appui. Agent arrêté pendant toute la fenêtre signée :
// rien n'est exécuté (résultat signé « fenêtre dépassée » au redémarrage). Annulation : ordre signé
// core.schedule.cancel, appliqué avant son reçu.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
)

// DossierPlanifies : sous-dossier du dossier d'état.
const DossierPlanifies = "planifies"

// FormatPlanifie : format d'un fichier de la file des ordres planifiés.
const FormatPlanifie = "kantama/planifie/v1"

// PlanifiesMax : au plus 200 ordres planifiés en attente par agent.
const PlanifiesMax = 200

// Planifie : un ordre planifié gardé sur le disque (l'enveloppe telle que reçue ; les autres champs ne servent
// qu'à l'ordonner et à l'afficher : à son heure, l'agent relit les octets signés).
type Planifie struct {
	Format     string          `json:"format"`
	OrderID    string          `json:"order_id"`
	SHA256     string          `json:"sha256"`
	Action     string          `json:"action"`
	Env        string          `json:"env"`
	Procedure  string          `json:"procedure,omitempty"`
	NotBefore  int64           `json:"not_before"`
	ExpiresAt  int64           `json:"expires_at"`
	ReceivedAt int64           `json:"received_at"`
	Envelope   json.RawMessage `json:"envelope"`
}

// Planifies : la file des ordres planifiés, un fichier par ordre.
type Planifies struct {
	Dossier string
	mu      sync.Mutex
}

// OuvrirPlanifies : la file dans <dossier d'état>/planifies (créée au besoin).
func OuvrirPlanifies(dossierEtat string) (*Planifies, error) {
	d := filepath.Join(dossierEtat, DossierPlanifies)
	if err := os.MkdirAll(d, 0o700); err != nil {
		return nil, err
	}
	return &Planifies{Dossier: d}, nil
}

func (p *Planifies) chemin(id, ext string) string { return filepath.Join(p.Dossier, id+ext) }

// Garder écrit l'ordre (temporaire synchronisé, puis renommé). Déjà présent (en attente ou pris) : erreur.
func (p *Planifies) Garder(x Planifie) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, ext := range []string{".json", ".pris"} {
		if _, err := os.Stat(p.chemin(x.OrderID, ext)); err == nil {
			return fmt.Errorf("ordre planifié %s déjà gardé", x.OrderID)
		}
	}
	if len(p.lister()) >= PlanifiesMax {
		return fmt.Errorf("au plus %d ordres planifiés en attente sur cet agent", PlanifiesMax)
	}
	x.Format = FormatPlanifie
	data, err := json.Marshal(x)
	if err != nil {
		return err
	}
	tmp := p.chemin(x.OrderID, ".tmp")
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("file des ordres planifiés : %w", err)
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, p.chemin(x.OrderID, ".json"))
	}
	if err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("file des ordres planifiés : %w", err)
	}
	return nil
}

func (p *Planifies) lire(c string) (Planifie, error) {
	var x Planifie
	data, err := os.ReadFile(c)
	if err != nil {
		return x, err
	}
	if err := ordre.DecoderStrict(data, &x); err != nil || x.Format != FormatPlanifie || x.OrderID == "" || len(x.Envelope) == 0 {
		return x, errors.New("fichier illisible")
	}
	return x, nil
}

// lister, sous p.mu : les ordres en attente, par heure signée. Un fichier illisible est mis de côté (.illisible),
// jamais exécuté ; un temporaire laissé par un arrêt brutal (jamais promis : pas de reçu) est effacé.
func (p *Planifies) lister() []Planifie {
	entrees, _ := os.ReadDir(p.Dossier)
	var l []Planifie
	for _, e := range entrees {
		n := e.Name()
		switch {
		case strings.HasSuffix(n, ".tmp"):
			_ = os.Remove(filepath.Join(p.Dossier, n))
		case strings.HasSuffix(n, ".json"):
			x, err := p.lire(filepath.Join(p.Dossier, n))
			if err != nil {
				_ = os.Rename(filepath.Join(p.Dossier, n), filepath.Join(p.Dossier, n+".illisible"))
				continue
			}
			l = append(l, x)
		}
	}
	sort.Slice(l, func(i, j int) bool {
		if l[i].NotBefore != l[j].NotBefore {
			return l[i].NotBefore < l[j].NotBefore
		}
		return l[i].OrderID < l[j].OrderID
	})
	return l
}

// Lister : les ordres en attente, par heure signée.
func (p *Planifies) Lister() []Planifie {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.lister()
}

// Prendre : l'ordre quitte la file pour s'exécuter (renommé .pris) ; faux s'il n'y est plus (annulé, déjà pris).
func (p *Planifies) Prendre(id string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return os.Rename(p.chemin(id, ".json"), p.chemin(id, ".pris")) == nil
}

// Terminer : l'exécution est finie (ou n'aura jamais lieu) ; plus rien de l'ordre dans la file.
func (p *Planifies) Terminer(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	_ = os.Remove(p.chemin(id, ".pris"))
}

// Interrompus : les ordres pris par un agent arrêté pendant leur exécution (au démarrage). Jamais rejoués.
func (p *Planifies) Interrompus() []Planifie {
	p.mu.Lock()
	defer p.mu.Unlock()
	entrees, _ := os.ReadDir(p.Dossier)
	var l []Planifie
	for _, e := range entrees {
		if !strings.HasSuffix(e.Name(), ".pris") {
			continue
		}
		x, err := p.lire(filepath.Join(p.Dossier, e.Name()))
		if err != nil {
			x = Planifie{OrderID: strings.TrimSuffix(e.Name(), ".pris")}
		}
		l = append(l, x)
	}
	return l
}

// Annuler retire de la file l'ordre `id` s'il attend encore, dans l'environnement `env` (celui où l'annulation est
// signée). Erreur s'il n'y est pas : déjà exécuté, en cours, annulé, inconnu, ou d'un autre environnement.
func (p *Planifies) Annuler(id, env string) (Planifie, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, err := os.Stat(p.chemin(id, ".pris")); err == nil {
		return Planifie{}, fmt.Errorf("l'ordre planifié %s s'exécute déjà : trop tard pour l'annuler", id)
	}
	x, err := p.lire(p.chemin(id, ".json"))
	if err != nil {
		return Planifie{}, fmt.Errorf("aucun ordre planifié %s en attente sur cet agent (déjà exécuté, annulé, expiré ou inconnu)", id)
	}
	if x.Env != env {
		return Planifie{}, fmt.Errorf("l'ordre planifié %s vise %s : son annulation se signe en %s", id, x.Env, x.Env)
	}
	if err := os.Remove(p.chemin(id, ".json")); err != nil {
		return Planifie{}, fmt.Errorf("file des ordres planifiés : %w", err)
	}
	return x, nil
}

// Inventaire : ce que l'agent annonce de sa file (« schedule » de l'inventaire). Sa présence dit au central que
// l'agent connaît les ordres planifiés.
func (p *Planifies) Inventaire() map[string]any {
	ordres := []map[string]any{}
	if p != nil {
		for _, x := range p.Lister() {
			o := map[string]any{"order_id": x.OrderID, "action": x.Action, "env": x.Env, "not_before": x.NotBefore, "expires_at": x.ExpiresAt, "received_at": x.ReceivedAt}
			if x.Procedure != "" {
				o["procedure"] = x.Procedure
			}
			ordres = append(ordres, o)
		}
	}
	return map[string]any{"window_max": ordre.FenetreMax, "max": PlanifiesMax, "orders": ordres}
}

// ── Exécuteur ────────────────────────────────────────────────────────────────

// garderPlanifie : un ordre planifié authentique, gardé sur le disque avant le reçu « scheduled ».
func (e *Executeur) garderPlanifie(acc *ordre.Accepte) error {
	if e.Planifies == nil || e.Rejuger == nil {
		return errors.New("cet agent ne garde pas d'ordres planifiés")
	}
	if !e.Prend(acc.Ordre.Action) {
		return fmt.Errorf("cet agent n'exécute pas %s", acc.Ordre.Action)
	}
	o := acc.Ordre
	x := Planifie{OrderID: o.ID, SHA256: acc.SHA256, Action: o.Action, Env: o.Env, NotBefore: *o.NotBefore, ExpiresAt: o.ExpiresAt,
		ReceivedAt: e.maintenant().Unix(), Envelope: json.RawMessage(acc.Brut)}
	if acc.Procedure != nil {
		x.Procedure = acc.Procedure.ID
	}
	return e.Planifies.Garder(x)
}

// annulerPlanifie (core.schedule.cancel) : l'ordre visé quitte la file avant le reçu de l'annulation.
func (e *Executeur) annulerPlanifie(acc *ordre.Accepte) error {
	if e.Planifies == nil {
		return errors.New("cet agent ne garde pas d'ordres planifiés")
	}
	x, err := e.Planifies.Annuler(acc.Valeurs["order_id"], acc.Ordre.Env)
	if err != nil {
		return err
	}
	e.mu.Lock()
	if e.annules == nil {
		e.annules = map[string]Planifie{}
	}
	e.annules[acc.Ordre.ID] = x
	e.mu.Unlock()
	return nil
}

// direAnnulation : l'annulation est déjà faite (avant le reçu) ; l'ordre annulé reçoit son résultat signé
// « cancelled » (il ne s'exécutera jamais), puis l'annulation le sien.
func (e *Executeur) direAnnulation(acc *ordre.Accepte, r *Resultat, rapport func(etape, ligne string)) error {
	e.mu.Lock()
	x, ok := e.annules[acc.Ordre.ID]
	delete(e.annules, acc.Ordre.ID)
	e.mu.Unlock()
	r.Target = "ordre planifié " + acc.Valeurs["order_id"]
	if !ok {
		return errors.New("annulation introuvable : elle n'a pas été appliquée avant le reçu")
	}
	rapport("debut", fmt.Sprintf("%s · %s · %s", acc.Ordre.Action, acc.Ordre.Env, x.OrderID))
	rapport("sortie", fmt.Sprintf("ordre planifié %s (%s, prévu le %s) retiré de la file : il ne s'exécutera jamais", x.OrderID, x.Action, dateUTC(x.NotBefore)))
	e.posterPlanifie(x, "cancelled", "annulé avant son heure par l'ordre signé "+acc.Ordre.ID)
	return nil
}

func dateUTC(t int64) string { return time.Unix(t, 0).UTC().Format("2006-01-02 15:04 UTC") }

// posterPlanifie : le résultat signé d'un ordre planifié qui ne s'est pas exécuté (annulé, refusé à son heure,
// fenêtre dépassée, interrompu), avec une ligne au déroulé.
func (e *Executeur) posterPlanifie(x Planifie, statut, raison string) {
	t := e.maintenant().Unix()
	prefixe := "échec : "
	if statut == "cancelled" {
		prefixe = "annulé : "
	}
	e.rapporteur(x.OrderID)("fin", prefixe+raison)
	e.poster(Resultat{V: 1, OrderID: x.OrderID, OrderSHA256: x.SHA256, Agent: e.Identite.Empreinte(), Action: x.Action, Status: statut, Reason: raison,
		Procedure: x.Procedure, NotBefore: x.NotBefore, StartedAt: t, FinishedAt: t})
}

// Planifier : la boucle des ordres planifiés, jusqu'à l'annulation de ctx. Au démarrage, un ordre pris par un agent
// arrêté pendant son exécution reçoit un résultat signé « interrompu » (jamais rejoué) ; puis, à chaque `periode`,
// chaque ordre dont l'heure est venue est rejugé et exécuté.
func (e *Executeur) Planifier(ctx interface{ Done() <-chan struct{} }, periode time.Duration) {
	if e.Planifies == nil {
		return
	}
	if periode <= 0 {
		periode = time.Second
	}
	e.Reprendre()
	t := time.NewTicker(periode)
	defer t.Stop()
	for {
		e.Echus()
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// Reprendre (au démarrage) : un ordre pris par un agent arrêté pendant son exécution reçoit un résultat signé
// « interrompu » ; il n'est jamais rejoué.
func (e *Executeur) Reprendre() {
	if e.Planifies == nil {
		return
	}
	for _, x := range e.Planifies.Interrompus() {
		if x.SHA256 != "" {
			e.posterPlanifie(x, "failed", "exécution interrompue par l'arrêt de l'agent ; un ordre planifié ne se rejoue jamais")
		}
		e.Planifies.Terminer(x.OrderID)
	}
}

// Echus : un passage. L'heure est celle de jugement de l'agent (la même que sa politique).
func (e *Executeur) Echus() {
	if e.Planifies == nil {
		return
	}
	t := e.maintenant()
	h := e.Politique.Heure(t).Unix()
	for _, x := range e.Planifies.Lister() {
		if h < x.NotBefore || !e.Planifies.Prendre(x.OrderID) {
			continue
		}
		if h >= x.ExpiresAt {
			e.posterPlanifie(x, "failed", fmt.Sprintf("fenêtre d'exécution signée dépassée (prévu le %s, au plus tard le %s) : l'agent était arrêté à l'heure prévue ; rien n'a été exécuté",
				dateUTC(x.NotBefore), dateUTC(x.ExpiresAt)))
			e.Planifies.Terminer(x.OrderID)
			e.finir()
			continue
		}
		acc, err := e.Rejuger(x.Envelope, t)
		if err == nil {
			acc.SHA256 = x.SHA256
			err = e.Reserver(acc)
		}
		if err != nil {
			e.posterPlanifie(x, "failed", "refusé par l'agent à l'heure prévue : "+err.Error())
			e.Planifies.Terminer(x.OrderID)
			e.finir()
			continue
		}
		if e.Sortie != nil {
			fmt.Fprintf(e.Sortie, "Ordre planifié %s : son heure est venue (%s), exécution.\n", x.OrderID, dateUTC(x.NotBefore))
		}
		e.enCours.Add(1)
		go func(id string) {
			defer e.enCours.Done()
			e.executer(acc)
			e.Liberer(acc)
			e.Planifies.Terminer(id)
			e.finir()
		}(x.OrderID)
	}
}

func (e *Executeur) finir() {
	if e.Fin != nil {
		e.Fin()
	}
}

// ── Procédures ───────────────────────────────────────────────────────────────

// executerProcedure (core.procedure.run) : les étapes dans l'ordre signé, une à la fois ; chacune est rejugée par la
// politique à son départ (gel posé entre-temps, plage qui se ferme, règle min_signers) puis réservée comme un ordre
// seul ; la première étape en échec ou refusée arrête la procédure (les suivantes : « skipped »). Un seul résultat
// signé, qui porte celui de chaque étape ; le déroulé marque le début et la fin de chacune.
func (e *Executeur) executerProcedure(acc *ordre.Accepte, rapport func(etape, ligne string)) Resultat {
	o := acc.Ordre
	debut := e.maintenant()
	n := len(acc.Etapes)
	r := Resultat{Action: o.Action, Status: "succeeded", Procedure: acc.Procedure.ID, Target: acc.Procedure.Label}
	rapport("debut", fmt.Sprintf("procédure « %s » · %s · %d étape(s), dans l'ordre signé", acc.Procedure.Label, o.Env, n))
	arret, reussies := "", 0
	for i, et := range acc.Etapes {
		num := fmt.Sprintf("%d/%d", i+1, n)
		if arret != "" {
			r.Steps = append(r.Steps, Resultat{Step: i + 1, Action: et.Action.ID, Status: "skipped", Reason: arret})
			rapport("etape_fin", num+" · non exécutée : "+arret)
			continue
		}
		rapport("etape", fmt.Sprintf("%s · %s · %s", num, et.Action.Label, et.Action.ID))
		sous := *acc
		sous.Ordre.Action, sous.Ordre.Params, sous.Ordre.Steps = et.Action.ID, et.Params, nil
		sous.Action, sous.Valeurs, sous.Procedure, sous.Etapes, sous.PieceJointe = et.Action, et.Valeurs, nil, nil, nil
		var sr Resultat
		if err := e.avantEtape(&sous); err != nil {
			t := e.maintenant().Unix()
			sr = Resultat{Action: et.Action.ID, Status: "refused", Reason: err.Error(), StartedAt: t, FinishedAt: t}
			rapport("etape_fin", num+" · refusée au départ : "+err.Error())
		} else {
			sr = e.executerUn(&sous, rapport, "etape_fin")
			e.Liberer(&sous)
		}
		sr.Step = i + 1
		r.Steps = append(r.Steps, sr)
		if sr.Status != "succeeded" {
			quoi := "en échec"
			if sr.Status == "refused" {
				quoi = "refusée"
			}
			r.Status, r.Reason = "failed", fmt.Sprintf("étape %s (%s) %s : %s", num, et.Action.ID, quoi, sr.Reason)
			arret = fmt.Sprintf("arrêt à l'étape %d", i+1)
			continue
		}
		reussies++
	}
	if r.Status == "succeeded" {
		rapport("fin", fmt.Sprintf("procédure terminée : %d/%d étape(s) réussie(s)", reussies, n))
	} else {
		rapport("fin", fmt.Sprintf("échec : %s ; %d/%d étape(s) réussie(s), aucune n'a été rejouée", r.Reason, reussies, n))
	}
	r.StartedAt, r.FinishedAt = debut.Unix(), e.maintenant().Unix()
	return r
}

// avantEtape : la politique de l'agent rejuge l'étape à son départ (son heure), puis la place est réservée comme
// pour un ordre seul (même action en cours, sauvegarde occupée, connecteur sans jeton, projet en pause…).
func (e *Executeur) avantEtape(sous *ordre.Accepte) error {
	if e.Politique != nil {
		min, err := e.Politique.Exiger(sous.Ordre.Env, sous.Ordre.Action, e.maintenant())
		if err != nil {
			return err
		}
		if min > sous.Membres {
			return fmt.Errorf("%d membres distincts requis par la politique de l'agent pour %s en %s, %d ont signé", min, sous.Ordre.Action, sous.Ordre.Env, sous.Membres)
		}
	}
	if manifeste.InterditeEnProcedure(sous.Action) != "" {
		return fmt.Errorf("%s ne s'exécute pas dans une procédure", sous.Ordre.Action)
	}
	return e.Reserver(sous)
}
