// Package politique : les règles de production écrites par l'équipe — périodes de gel, plages horaires,
// règles par environnement et par action — appliquées par l'AGENT lui-même (lot I, protocole central ↔ agent
// §47, décisions D206 et suivantes).
//
// La politique vit dans `politique.json`, dans le dossier d'état de l'agent. Elle ne change QUE par un ordre
// signé de gouvernance (core.freeze.set, core.freeze.lift, core.policy.set, core.policy.clear), appliqué avant
// le reçu ; le central ne fait que la refléter (inventaire `policy`) : il ne peut ni l'écrire, ni l'affaiblir,
// ni la contourner, puisque chaque ordre est jugé ici, quel que soit son transport (connexion ou fichier) et
// au moment où il s'applique (un ordre en différé est jugé à l'heure de son application).
//
// Règles de jugement (Exiger) :
//   - la gouvernance (confiance, membres, domaines, espace, gel, politique) et l'état du projet ne sont jamais
//     jugés : on ne s'enferme pas dehors ;
//   - les gestes de secours (Secours : revenir en arrière, redémarrer, retirer une prévisualisation, sauvegarder,
//     essayer une restauration) passent pendant un gel et hors des plages : une politique n'empêche jamais
//     d'arrêter les dégâts ; aucune règle ne peut les viser ;
//   - pour le reste : gel actif sur l'environnement → refus ; hors des plages de l'environnement → refus ;
//     règle `deny` → refus ; règle `min_signers` → membres distincts exigés (en plus du niveau et de `signers`).
//
// Horloge : celle de l'agent, jamais celle du central (qui pourrait mentir pour dégeler). Fuseau : celui de la
// politique, signé avec elle (base IANA embarquée dans le binaire, time/tzdata). Fichier illisible : tout ordre
// jugé est refusé (la porte se ferme, elle ne s'ouvre pas) ; gouvernance et secours restent possibles, pour
// réparer.
//
// Lot L (accès d'urgence, protocole §50, décisions D259 et suivantes) : la section `emergency`, signée avec le reste
// de la politique, dit si un ordre d'urgence peut franchir un gel, une plage horaire ou une règle `deny` : dans quels
// environnements, pour quelles actions, signé par combien de gestionnaires distincts (et lesquels), après quel délai
// de carence, pendant quelle fenêtre. Le jugement reste UNE fonction (juger) : ExigerUrgence lui demande quelles
// règles bloqueraient l'ordre et refuse si l'une d'elles n'est pas franchissable. Jamais la gouvernance, jamais une
// politique illisible.
package politique

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // fuseaux IANA embarqués : le jugement ne dépend pas de la machine
)

// Fichier : la politique dans le dossier d'état de l'agent.
const Fichier = "politique.json"

// Version du format (fichier et pièce jointe de core.policy.set).
const Version = 1

// FuseauDefaut : fuseau d'une politique qui n'en a jamais reçu (gel seul : le fuseau ne sert qu'à l'affichage).
const FuseauDefaut = "UTC"

// GelMax : un gel signé dure 30 jours au plus (au-delà, on le prolonge par un nouvel ordre signé).
const GelMax = 30 * 24 * 3600

// Bornes du document.
const (
	plagesMax     = 56
	reglesMax     = 200
	raisonMax     = 120
	signatairesMx = 5
)

// Actions qui changent la politique (gouvernance).
const (
	ActionGeler    = "core.freeze.set"
	ActionDegeler  = "core.freeze.lift"
	ActionDefinir  = "core.policy.set"
	ActionEffacer  = "core.policy.clear"
	PrefixeGel     = "core.freeze."
	PrefixePolitiq = "core.policy."
	// Lot L : opposition à un ordre d'urgence pendant sa carence (une passkey : s'opposer serre).
	ActionOpposition = "core.emergency.veto"
	PrefixeUrgence   = "core.emergency."
)

// Secours : gestes qu'aucune politique n'empêche (gel, plages), et qu'aucune règle ne peut viser. Revenir en
// arrière (un service « app », ou un projet compose vers un commit déjà déployé), redémarrer, retirer une
// prévisualisation, sauvegarder, essayer une restauration (conteneur jetable) : aucun ne met en ligne une version
// nouvelle.
var Secours = []string{"core.rollback", "core.compose.rollback", "core.service.restart", "core.preview.remove", "core.backup.run", "core.backup.test"}

// ErrPolitique : ordre refusé par la politique de l'agent (le reçu signé dit laquelle).
var ErrPolitique = errors.New("refusé par la politique de l'agent")

// ErrIllisible : politique.json existe mais ne se lit pas.
var ErrIllisible = errors.New("politique illisible")

// Lot L : règles qu'un ordre d'urgence peut franchir, si la section emergency le dit. Jamais : la liste de confiance,
// les rôles, l'espace résilié, les domaines, la pause du projet (vérifiés ailleurs, jamais par la politique).
const (
	RegleGel      = "freeze"
	RegleHoraire  = "windows"
	RegleInterdit = "deny"
)

// Franchissables : les seules valeurs de `emergency.bypass`.
var Franchissables = []string{RegleGel, RegleHoraire, RegleInterdit}

// Bornes de l'accès d'urgence (lot L).
const (
	// CarenceMax : délai de carence le plus long (24 h) ; 0 est permis (D261 : deux gestionnaires distincts suffisent).
	CarenceMax = 24 * 3600
	// FenetreUrgenceMin, FenetreUrgenceMax : durée pendant laquelle l'ordre d'urgence peut s'exécuter, après sa carence.
	FenetreUrgenceMin = 300
	FenetreUrgenceMax = 3600
	// Proprietaire : dans `emergency.members`, le propriétaire (passkeys sans membre).
	Proprietaire          = "owner"
	signatairesUrgenceMin = 2
	membresUrgenceMax     = 20
	actionsUrgenceMax     = 50
)

var reMembreUrgence = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

var (
	reHeure = regexp.MustCompile(`^(?:[01][0-9]|2[0-3]):[0-5][0-9]$|^24:00$`)
	reEnv   = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	reAct   = regexp.MustCompile(`^[a-z][a-z0-9_.-]{0,95}$`)
	jours   = []string{"mon", "tue", "wed", "thu", "fri", "sat", "sun"}
	joursFR = map[string]string{"mon": "lun", "tue": "mar", "wed": "mer", "thu": "jeu", "fri": "ven", "sat": "sam", "sun": "dim"}
)

// Gel : une période de gel d'un environnement, jusqu'à une date absolue (secondes Unix).
type Gel struct {
	Env        string `json:"env"`
	Until      int64  `json:"until"`
	Reason     string `json:"reason"`
	SetAt      int64  `json:"set_at"`
	SetByOrder string `json:"set_by_order"`
}

// Plage : heures autorisées d'un environnement, dans le fuseau de la politique ([from, to[, from < to).
type Plage struct {
	Env  string   `json:"env"`
	Days []string `json:"days"`
	From string   `json:"from"`
	To   string   `json:"to"`
}

// Regle : par environnement et par action, soit `deny`, soit `min_signers` (membres distincts).
type Regle struct {
	Env        string `json:"env"`
	Action     string `json:"action"`
	MinSigners int    `json:"min_signers,omitempty"`
	Deny       bool   `json:"deny,omitempty"`
}

// Document : ce que signe core.policy.set (pièce jointe dont l'ordre porte le SHA-256). Les gels n'y sont pas :
// ils ont leurs propres ordres (serrer à une passkey, desserrer à deux) et ne changent pas avec la politique.
//
// Lot L : `emergency` en fait partie ; un agent du lot I refuse une pièce qui la porte (décodage strict, D214).
type Document struct {
	Version   int      `json:"version"`
	Timezone  string   `json:"timezone"`
	Windows   []Plage  `json:"windows"`
	Rules     []Regle  `json:"rules"`
	Emergency *Urgence `json:"emergency,omitempty"`
}

// Urgence (lot L) : ce que l'équipe autorise en bris de glace. Absente : aucun ordre d'urgence n'est accepté.
type Urgence struct {
	// Envs : environnements où un ordre d'urgence peut passer.
	Envs []string `json:"envs"`
	// Members : membres autorisés à signer en urgence (identifiants de la liste de confiance ; « owner » : le
	// propriétaire). Absent : tout gestionnaire (propriétaire, ou membre signataire dans tous les environnements).
	Members []string `json:"members,omitempty"`
	// Signers : gestionnaires DISTINCTS exigés (2 à 5).
	Signers int `json:"signers"`
	// Delay : délai de carence (secondes, 0 à 24 h) entre la signature (issued_at) et la première exécution possible.
	Delay int64 `json:"delay"`
	// Duration : fenêtre (secondes, 5 min à 1 h) pendant laquelle l'ordre peut s'exécuter, après la carence.
	Duration int64 `json:"duration"`
	// Bypass : règles franchissables (freeze, windows, deny) ; les autres refusent quand même.
	Bypass []string `json:"bypass"`
	// Actions : actions permises en urgence (absent : toute action jugée par la politique ; jamais la gouvernance).
	Actions []string `json:"actions,omitempty"`
}

// Politique : le contenu de politique.json.
type Politique struct {
	Version    int      `json:"version"`
	Timezone   string   `json:"timezone"`
	Freezes    []Gel    `json:"freezes"`
	Windows    []Plage  `json:"windows"`
	Rules      []Regle  `json:"rules"`
	Emergency  *Urgence `json:"emergency,omitempty"`
	SetAt      int64    `json:"set_at,omitempty"`
	SetByOrder string   `json:"set_by_order,omitempty"`
}

// Document : la part « politique » (sans les gels).
func (p Politique) Document() Document {
	return Document{Version: Version, Timezone: p.Timezone, Windows: p.Windows, Rules: p.Rules, Emergency: p.Emergency}
}

func vide() Politique {
	return Politique{Version: Version, Timezone: FuseauDefaut, Freezes: []Gel{}, Windows: []Plage{}, Rules: []Regle{}}
}

// Exempte : la gouvernance (confiance, membres, domaines, espace, gel, politique) et l'état du projet ne sont
// jamais jugés par la politique. Lot J : ni l'annulation d'un ordre planifié (on doit toujours pouvoir annuler), ni
// l'attente d'une sonde (lecture seule), ni l'enveloppe d'une procédure, dont CHAQUE ÉTAPE est jugée à sa place.
// Lot K : ni l'acceptation d'une dérive (gouvernance : elle ne change rien sur le serveur). Lot L : ni l'opposition à un
// ordre d'urgence (on doit toujours pouvoir s'y opposer).
func Exempte(action string) bool {
	for _, p := range []string{"core.trust.", "core.member.", "core.rp.", "core.space.", PrefixeGel, PrefixePolitiq, "core.project.",
		"core.schedule.", "core.procedure.", "core.probe.", "core.drift.", PrefixeUrgence} {
		if strings.HasPrefix(action, p) {
			return true
		}
	}
	return false
}

// DeSecours : un geste que ni le gel ni les plages n'empêchent.
func DeSecours(action string) bool { return slices.Contains(Secours, action) }

// Etat : la politique de l'agent sur le disque. Chaque décision relit le fichier : `kantama agent appliquer`
// (autre processus) peut agir en même temps que la connexion.
type Etat struct {
	Chemin string
	// Decalage (essais seulement, --essai-horloge-politique) : décalage de l'horloge de JUGEMENT, lu à chaque
	// décision. nil en production.
	Decalage func() time.Duration

	mu        sync.Mutex
	p         Politique
	illisible bool
	present   bool
	brut      []byte
}

// Charger lit politique.json (absent : politique vide, rien n'est refusé).
func Charger(dossier string) *Etat {
	e := &Etat{Chemin: filepath.Join(dossier, Fichier), p: vide()}
	e.mu.Lock()
	e.relire()
	e.mu.Unlock()
	return e
}

// relire, sous e.mu. Absent : vide ; illisible ou incohérent : illisible.
func (e *Etat) relire() {
	if e.Chemin == "" {
		return
	}
	data, err := os.ReadFile(e.Chemin)
	if errors.Is(err, os.ErrNotExist) {
		e.p, e.illisible, e.present, e.brut = vide(), false, false, nil
		return
	}
	e.present, e.brut = true, data
	var p Politique
	if err != nil || Decoder(data, &p) != nil || p.Version != Version || controlerFichier(p) != nil {
		e.p, e.illisible = vide(), true
		return
	}
	e.p, e.illisible = normaliser(p), false
}

func normaliser(p Politique) Politique {
	if p.Freezes == nil {
		p.Freezes = []Gel{}
	}
	if p.Windows == nil {
		p.Windows = []Plage{}
	}
	if p.Rules == nil {
		p.Rules = []Regle{}
	}
	if p.Timezone == "" {
		p.Timezone = FuseauDefaut
	}
	return p
}

// Decoder : JSON strict (champ inconnu refusé, rien après l'objet). Un champ d'un format plus récent (accès
// d'urgence du lot L, par exemple) n'est donc jamais ignoré en silence : la pièce est refusée.
func Decoder(data []byte, cible any) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(cible); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("données après l'objet")
	}
	return nil
}

// Heure : l'horloge de JUGEMENT de l'agent à l'instant `t` (décalée en essai seulement). Lot J : c'est aussi celle
// qui dit si l'heure d'un ordre planifié est venue. Sans politique (nil) : `t`.
func (e *Etat) Heure(t time.Time) time.Time {
	if e == nil {
		return t
	}
	return e.maintenant(t)
}

func (e *Etat) maintenant(t time.Time) time.Time {
	if e.Decalage != nil {
		return t.Add(e.Decalage())
	}
	return t
}

// Lire : copie de la politique en vigueur ; illisible : erreur.
func (e *Etat) Lire() (Politique, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	if e.illisible {
		return vide(), ErrIllisible
	}
	return e.p, nil
}

// Exiger juge un ordre AUTHENTIQUE au moment `t` (horloge de l'agent) : refus éventuel, et membres distincts
// exigés par une règle `min_signers` (0 : aucune).
func (e *Etat) Exiger(env, action string, t time.Time) (int, error) {
	if e == nil || Exempte(action) {
		return 0, nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	secours := DeSecours(action)
	if e.illisible {
		if secours {
			return 0, nil
		}
		return 0, fmt.Errorf("%w : %v ; tout ordre est refusé jusqu'à ce qu'une politique signée la remplace (core.policy.set ou core.policy.clear)", ErrPolitique, ErrIllisible)
	}
	return juger(e.p, env, action, e.maintenant(t))
}

// juger : un ordre ordinaire est refusé par la première règle qui le bloque (jugerTout).
func juger(p Politique, env, action string, t time.Time) (int, error) {
	min, blocages := jugerTout(p, env, action, t)
	if len(blocages) > 0 {
		return 0, blocages[0].err
	}
	return min, nil
}

// blocage : une règle de la politique qui refuse l'ordre (regle : freeze, windows ou deny).
type blocage struct {
	regle string
	err   error
}

// jugerTout : LA fonction de jugement (D214). Elle renvoie les membres distincts exigés par une règle min_signers et,
// dans l'ordre (gel, plages, deny), chaque règle qui refuse l'ordre ; un ordre ordinaire est refusé par la première,
// un ordre d'urgence seulement par une règle que sa section emergency ne franchit pas (ExigerUrgence).
func jugerTout(p Politique, env, action string, t time.Time) (int, []blocage) {
	if DeSecours(action) {
		return 0, nil
	}
	var bl []blocage
	loc := fuseau(p.Timezone)
	for _, g := range p.Freezes {
		if g.Env == env && t.Unix() < g.Until {
			raison := ""
			if g.Reason != "" {
				raison = " (" + g.Reason + ")"
			}
			bl = append(bl, blocage{RegleGel, fmt.Errorf("%w : gel de %s jusqu'au %s%s", ErrPolitique, env, DateLocale(g.Until, loc), raison)})
			break
		}
	}
	plages := PlagesDe(p.Windows, env)
	if len(plages) > 0 && !DansPlages(plages, t, loc) {
		bl = append(bl, blocage{RegleHoraire, fmt.Errorf("%w : hors des heures autorisées en %s (%s %s)", ErrPolitique, env, ResumePlages(plages), p.Timezone)})
	}
	min := 0
	for _, r := range p.Rules {
		if r.Env != env || r.Action != action {
			continue
		}
		if r.Deny {
			bl = append(bl, blocage{RegleInterdit, fmt.Errorf("%w : %s est interdite en %s", ErrPolitique, action, env)})
			continue
		}
		min = max(min, r.MinSigners)
	}
	return min, bl
}

// ErrUrgence (lot L) : ordre d'urgence que la politique de l'agent ne permet pas.
var ErrUrgence = errors.New("accès d'urgence refusé par la politique de l'agent")

// Franchi (lot L) : ce qu'un ordre d'urgence accepté franchit, et ce que sa politique exige de ses signataires.
type Franchi struct {
	Regles  []string // freeze, windows, deny : règles qui l'auraient refusé sans l'urgence
	Signers int      // gestionnaires distincts exigés (au moins Urgence.Signers et une règle min_signers)
	Members []string // membres autorisés (vide : tout gestionnaire) ; « owner » : le propriétaire
}

// ExigerUrgence juge un ordre d'urgence AUTHENTIQUE à `t` (horloge de l'agent) : la politique doit être lisible et
// prévoir l'urgence dans cet environnement et pour cette action ; la carence signée (not_before − issued_at) doit
// être au moins celle de la politique, la fenêtre signée (expires_at − not_before) au plus sa durée ; chaque règle qui
// refuserait l'ordre doit être franchissable (bypass). Jamais la gouvernance ni l'état du projet (Exempte).
func (e *Etat) ExigerUrgence(env, action string, carence, fenetre int64, t time.Time) (Franchi, error) {
	if e == nil {
		return Franchi{}, fmt.Errorf("%w : cet agent n'a pas de politique", ErrUrgence)
	}
	if Exempte(action) {
		return Franchi{}, fmt.Errorf("%w : %s n'est jamais un ordre d'urgence (gouvernance, état du projet, annulation, procédure)", ErrUrgence, action)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	if e.illisible {
		return Franchi{}, fmt.Errorf("%w : %v", ErrUrgence, ErrIllisible)
	}
	u := e.p.Emergency
	switch {
	case u == nil:
		return Franchi{}, fmt.Errorf("%w : sa politique ne prévoit aucun accès d'urgence", ErrUrgence)
	case !slices.Contains(u.Envs, env):
		return Franchi{}, fmt.Errorf("%w : pas d'accès d'urgence en %s", ErrUrgence, env)
	case len(u.Actions) > 0 && !slices.Contains(u.Actions, action):
		return Franchi{}, fmt.Errorf("%w : %s n'est pas permise en urgence en %s", ErrUrgence, action, env)
	case carence < u.Delay:
		return Franchi{}, fmt.Errorf("%w : délai de carence signé de %s, la politique en exige %s", ErrUrgence, Duree(carence), Duree(u.Delay))
	case fenetre > u.Duration:
		return Franchi{}, fmt.Errorf("%w : fenêtre signée de %s, la politique en permet %s au plus", ErrUrgence, Duree(fenetre), Duree(u.Duration))
	}
	min, blocages := jugerTout(e.p, env, action, e.maintenant(t))
	f := Franchi{Signers: max(u.Signers, min), Members: append([]string(nil), u.Members...), Regles: []string{}}
	for _, b := range blocages {
		if !slices.Contains(u.Bypass, b.regle) {
			return Franchi{}, fmt.Errorf("%w : %v (l'urgence ne franchit pas cette règle)", ErrUrgence, b.err)
		}
		f.Regles = append(f.Regles, b.regle)
	}
	return f, nil
}

// Duree : « 0 min », « 30 min », « 2 h », « 1 h 30 ».
func Duree(s int64) string {
	switch {
	case s < 3600:
		return fmt.Sprintf("%d min", s/60)
	case s%3600 == 0:
		return fmt.Sprintf("%d h", s/3600)
	}
	return fmt.Sprintf("%d h %02d", s/3600, (s%3600)/60)
}

func fuseau(nom string) *time.Location {
	if loc, err := time.LoadLocation(nom); err == nil {
		return loc
	}
	return time.UTC
}

// DateLocale : « 2026-11-20 18:00 Africa/Conakry ».
func DateLocale(t int64, loc *time.Location) string {
	return time.Unix(t, 0).In(loc).Format("2006-01-02 15:04") + " " + loc.String()
}

// PlagesDe : les plages d'un environnement.
func PlagesDe(l []Plage, env string) []Plage {
	var s []Plage
	for _, w := range l {
		if w.Env == env {
			s = append(s, w)
		}
	}
	return s
}

func minutes(h string) int {
	hh, _ := strconv.Atoi(h[:2])
	mm, _ := strconv.Atoi(h[3:])
	return hh*60 + mm
}

func codeJour(t time.Time) string { return jours[(int(t.Weekday())+6)%7] }

// DansPlages : `t`, lu dans le fuseau, tombe dans l'une des plages.
func DansPlages(plages []Plage, t time.Time, loc *time.Location) bool {
	l := t.In(loc)
	j, m := codeJour(l), l.Hour()*60+l.Minute()
	for _, w := range plages {
		if slices.Contains(w.Days, j) && m >= minutes(w.From) && m < minutes(w.To) {
			return true
		}
	}
	return false
}

// ResumePlages : « lun–jeu 09:00–17:00 ; ven 09:00–12:00 ».
func ResumePlages(plages []Plage) string {
	parts := make([]string, 0, len(plages))
	for _, w := range plages {
		parts = append(parts, resumeJours(w.Days)+" "+w.From+"–"+w.To)
	}
	return strings.Join(parts, " ; ")
}

func resumeJours(d []string) string {
	idx := make([]int, 0, len(d))
	for _, x := range d {
		idx = append(idx, slices.Index(jours, x))
	}
	sort.Ints(idx)
	contigu := len(idx) > 2
	for i := 1; i < len(idx); i++ {
		contigu = contigu && idx[i] == idx[i-1]+1
	}
	if contigu {
		return joursFR[jours[idx[0]]] + "–" + joursFR[jours[idx[len(idx)-1]]]
	}
	noms := make([]string, 0, len(idx))
	for _, i := range idx {
		noms = append(noms, joursFR[jours[i]])
	}
	return strings.Join(noms, ", ")
}

// ── Contrôles ───────────────────────────────────────────────────────────────

// Controler : un document de politique valable pour cet agent (environnements du manifeste, actions de la
// liste fermée, jamais une action exemptée ou de secours, fuseau IANA connu).
func Controler(d Document, envs []string, actions map[string]bool) error {
	if d.Version != Version {
		return fmt.Errorf("version %d inconnue (attendu %d)", d.Version, Version)
	}
	if _, err := time.LoadLocation(d.Timezone); err != nil || d.Timezone == "" || d.Timezone == "Local" {
		return fmt.Errorf("fuseau %q inconnu", d.Timezone)
	}
	if len(d.Windows) > plagesMax || len(d.Rules) > reglesMax {
		return fmt.Errorf("au plus %d plages et %d règles", plagesMax, reglesMax)
	}
	for _, w := range d.Windows {
		if !slices.Contains(envs, w.Env) {
			return fmt.Errorf("plage : environnement %q inconnu", w.Env)
		}
		if err := controlerPlage(w); err != nil {
			return err
		}
	}
	if d.Emergency != nil {
		if err := controlerUrgence(*d.Emergency); err != nil {
			return err
		}
		for _, env := range d.Emergency.Envs {
			if !slices.Contains(envs, env) {
				return fmt.Errorf("urgence : environnement %q inconnu", env)
			}
		}
		for _, a := range d.Emergency.Actions {
			if !actions[a] {
				return fmt.Errorf("urgence : action %q absente de la liste fermée", a)
			}
		}
	}
	vues := map[string]bool{}
	for _, r := range d.Rules {
		if !slices.Contains(envs, r.Env) {
			return fmt.Errorf("règle : environnement %q inconnu", r.Env)
		}
		if !actions[r.Action] {
			return fmt.Errorf("règle : action %q absente de la liste fermée", r.Action)
		}
		if err := controlerRegle(r); err != nil {
			return err
		}
		k := r.Env + "/" + r.Action
		if vues[k] {
			return fmt.Errorf("règle en double pour %s en %s", r.Action, r.Env)
		}
		vues[k] = true
	}
	return nil
}

func controlerPlage(w Plage) error {
	if len(w.Days) == 0 || len(w.Days) > 7 {
		return fmt.Errorf("plage %s : jours attendus", w.Env)
	}
	vus := map[string]bool{}
	for _, j := range w.Days {
		if !slices.Contains(jours, j) || vus[j] {
			return fmt.Errorf("plage %s : jour %q invalide", w.Env, j)
		}
		vus[j] = true
	}
	if !reHeure.MatchString(w.From) || !reHeure.MatchString(w.To) || w.From == "24:00" || minutes(w.From) >= minutes(w.To) {
		return fmt.Errorf("plage %s : heures %q–%q invalides (HH:MM, début avant fin)", w.Env, w.From, w.To)
	}
	return nil
}

func controlerRegle(r Regle) error {
	if !reAct.MatchString(r.Action) || Exempte(r.Action) || DeSecours(r.Action) {
		return fmt.Errorf("règle : %s ne peut pas être visée (gouvernance, état du projet ou geste de secours)", r.Action)
	}
	if r.Deny == (r.MinSigners != 0) {
		return fmt.Errorf("règle %s en %s : soit deny, soit min_signers", r.Action, r.Env)
	}
	if r.MinSigners != 0 && (r.MinSigners < 2 || r.MinSigners > signatairesMx) {
		return fmt.Errorf("règle %s en %s : min_signers de 2 à %d", r.Action, r.Env, signatairesMx)
	}
	return nil
}

// controlerUrgence (lot L) : la forme de la section emergency (les noms sont relus contre le manifeste par Controler).
func controlerUrgence(u Urgence) error {
	unique := func(l []string) bool {
		vus := map[string]bool{}
		for _, x := range l {
			if vus[x] {
				return false
			}
			vus[x] = true
		}
		return true
	}
	switch {
	case len(u.Envs) == 0 || len(u.Envs) > 32 || !unique(u.Envs):
		return errors.New("urgence : au moins un environnement, sans doublon")
	case u.Signers < signatairesUrgenceMin || u.Signers > signatairesMx:
		return fmt.Errorf("urgence : de %d à %d gestionnaires distincts", signatairesUrgenceMin, signatairesMx)
	case u.Delay < 0 || u.Delay > CarenceMax:
		return errors.New("urgence : délai de carence de 0 à 24 h")
	case u.Duration < FenetreUrgenceMin || u.Duration > FenetreUrgenceMax:
		return errors.New("urgence : fenêtre d'exécution de 5 min à 1 h")
	case len(u.Bypass) == 0 || !unique(u.Bypass):
		return errors.New("urgence : au moins une règle franchissable (freeze, windows, deny), sans doublon")
	case len(u.Members) > membresUrgenceMax || !unique(u.Members) || (u.Members != nil && len(u.Members) == 0):
		return fmt.Errorf("urgence : de 1 à %d membres autorisés, sans doublon (ou aucun champ : tout gestionnaire)", membresUrgenceMax)
	case len(u.Actions) > actionsUrgenceMax || !unique(u.Actions) || (u.Actions != nil && len(u.Actions) == 0):
		return fmt.Errorf("urgence : de 1 à %d actions, sans doublon (ou aucun champ : toutes)", actionsUrgenceMax)
	}
	for _, env := range u.Envs {
		if !reEnv.MatchString(env) {
			return fmt.Errorf("urgence : environnement %q invalide", env)
		}
	}
	for _, b := range u.Bypass {
		if !slices.Contains(Franchissables, b) {
			return fmt.Errorf("urgence : %q n'est pas franchissable (seulement freeze, windows, deny)", b)
		}
	}
	for _, m := range u.Members {
		if m != Proprietaire && !reMembreUrgence.MatchString(m) {
			return fmt.Errorf("urgence : membre %q invalide", m)
		}
	}
	for _, a := range u.Actions {
		if !reAct.MatchString(a) || Exempte(a) {
			return fmt.Errorf("urgence : %s ne peut pas être permise en urgence (gouvernance, état du projet)", a)
		}
	}
	return nil
}

// controlerFichier : la forme de politique.json (les noms d'environnement et d'action sont relus contre le
// manifeste par Controler, à l'écriture).
func controlerFichier(p Politique) error {
	if _, err := time.LoadLocation(p.Timezone); err != nil {
		return err
	}
	for _, g := range p.Freezes {
		if !reEnv.MatchString(g.Env) || g.Until <= 0 || len([]rune(g.Reason)) > raisonMax {
			return errors.New("gel invalide")
		}
	}
	for _, w := range p.Windows {
		if !reEnv.MatchString(w.Env) || controlerPlage(w) != nil {
			return errors.New("plage invalide")
		}
	}
	for _, r := range p.Rules {
		if !reEnv.MatchString(r.Env) || controlerRegle(r) != nil {
			return errors.New("règle invalide")
		}
	}
	if p.Emergency != nil {
		if err := controlerUrgence(*p.Emergency); err != nil {
			return err
		}
	}
	return nil
}

// ── Serrer ou desserrer ─────────────────────────────────────────────────────

// Desserre : ce que `nouveau` desserre par rapport à `ancien` (vide : il ne fait que serrer ou ne change
// rien). Desserrer exige deux appareils (règle commune 3). Une plage desserre si elle autorise une minute de la
// semaine que l'ancienne politique refusait ; un changement de fuseau desserre dès que l'ancienne avait une plage ; une
// règle desserre si elle disparaît, perd `deny` ou baisse `min_signers`.
func Desserre(ancien, nouveau Document) []string {
	var r []string
	envs := map[string]bool{}
	for _, w := range ancien.Windows {
		envs[w.Env] = true
	}
	for _, w := range nouveau.Windows {
		envs[w.Env] = true
	}
	// Un changement de fuseau ne desserre que si l'ancienne politique avait des plages (lues dans l'ancien fuseau).
	if ancien.Timezone != nouveau.Timezone && len(ancien.Windows) > 0 {
		r = append(r, fmt.Sprintf("fuseau %s → %s (les plages glissent)", ancien.Timezone, nouveau.Timezone))
	} else {
		noms := make([]string, 0, len(envs))
		for e := range envs {
			noms = append(noms, e)
		}
		sort.Strings(noms)
		for _, env := range noms {
			a, n := grille(PlagesDe(ancien.Windows, env)), grille(PlagesDe(nouveau.Windows, env))
			for i := range n {
				if n[i] && !a[i] {
					r = append(r, "plages élargies en "+env)
					break
				}
			}
		}
	}
	for _, x := range ancien.Rules {
		var y *Regle
		for i := range nouveau.Rules {
			if nouveau.Rules[i].Env == x.Env && nouveau.Rules[i].Action == x.Action {
				y = &nouveau.Rules[i]
			}
		}
		switch {
		case y == nil:
			r = append(r, fmt.Sprintf("règle retirée : %s en %s", x.Action, x.Env))
		case x.Deny && !y.Deny:
			r = append(r, fmt.Sprintf("%s de nouveau permise en %s", x.Action, x.Env))
		case !x.Deny && !y.Deny && y.MinSigners < x.MinSigners:
			r = append(r, fmt.Sprintf("%s en %s : %d membres au lieu de %d", x.Action, x.Env, y.MinSigners, x.MinSigners))
		}
	}
	return append(r, DesserreUrgence(ancien.Emergency, nouveau.Emergency)...)
}

// DesserreUrgence (lot L) : ouvrir l'accès d'urgence, ou l'élargir (plus d'environnements, de membres, d'actions ou de
// règles franchissables ; moins de signataires ; carence plus courte ; fenêtre plus longue), c'est desserrer.
func DesserreUrgence(a, n *Urgence) []string {
	switch {
	case n == nil:
		return nil
	case a == nil:
		return []string{"accès d'urgence ouvert en " + strings.Join(n.Envs, ", ")}
	}
	var r []string
	plus := func(quoi string, avant, apres []string, toutSiVide bool) {
		if toutSiVide && len(apres) == 0 && len(avant) > 0 {
			r = append(r, "urgence : "+quoi+" sans restriction")
			return
		}
		if toutSiVide && len(avant) == 0 {
			return // « tous » avant : rien ne s'élargit
		}
		for _, x := range apres {
			if !slices.Contains(avant, x) {
				r = append(r, fmt.Sprintf("urgence : %s %s ajouté(e)", quoi, x))
			}
		}
	}
	plus("environnement", a.Envs, n.Envs, false)
	plus("membre", a.Members, n.Members, true)
	plus("action", a.Actions, n.Actions, true)
	plus("règle franchissable", a.Bypass, n.Bypass, false)
	if n.Signers < a.Signers {
		r = append(r, fmt.Sprintf("urgence : %d gestionnaires au lieu de %d", n.Signers, a.Signers))
	}
	if n.Delay < a.Delay {
		r = append(r, fmt.Sprintf("urgence : carence de %s au lieu de %s", Duree(n.Delay), Duree(a.Delay)))
	}
	if n.Duration > a.Duration {
		r = append(r, fmt.Sprintf("urgence : fenêtre de %s au lieu de %s", Duree(n.Duration), Duree(a.Duration)))
	}
	return r
}

// grille : minutes autorisées de la semaine (lun 00:00 = 0). Sans plage : toutes.
func grille(plages []Plage) []bool {
	g := make([]bool, 7*1440)
	if len(plages) == 0 {
		for i := range g {
			g[i] = true
		}
		return g
	}
	for _, w := range plages {
		for _, j := range w.Days {
			b := slices.Index(jours, j) * 1440
			for m := minutes(w.From); m < minutes(w.To); m++ {
				g[b+m] = true
			}
		}
	}
	return g
}

// ── Écritures (ordres signés, avant le reçu) ────────────────────────────────

func (e *Etat) ecrire(p Politique) error {
	data, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(e.Chemin), 0o700); err != nil {
		return err
	}
	tmp := e.Chemin + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(data, '\n')); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, e.Chemin); err != nil {
		return err
	}
	e.relire()
	return nil
}

// ControlerGel : la fin d'un gel signé, à `t` (horloge de l'agent) : dans le futur, 30 jours au plus.
func ControlerGel(until int64, t time.Time) error {
	switch {
	case until <= t.Unix():
		return errors.New("fin du gel déjà passée")
	case until > t.Unix()+GelMax+60:
		return errors.New("un gel dure 30 jours au plus : prolongez-le par un nouvel ordre signé")
	}
	return nil
}

// Geler (core.freeze.set, une passkey : serrer) : un gel par environnement ; un nouveau gel ne raccourcit
// jamais celui en place (il ne ferait que desserrer) — la fin retenue est la plus lointaine.
func (e *Etat) Geler(env string, until int64, raison, ordre string, t time.Time) (Gel, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	if e.illisible {
		return Gel{}, fmt.Errorf("%w : remplacez-la d'abord (core.policy.set ou core.policy.clear)", ErrIllisible)
	}
	if err := ControlerGel(until, e.maintenant(t)); err != nil {
		return Gel{}, err
	}
	p := e.p
	gels := make([]Gel, 0, len(p.Freezes)+1)
	g := Gel{Env: env, Until: until, Reason: raison, SetAt: t.Unix(), SetByOrder: ordre}
	for _, x := range p.Freezes {
		if x.Env != env {
			gels = append(gels, x)
			continue
		}
		if x.Until > until && x.Until > e.maintenant(t).Unix() {
			g = x // le gel en place dure plus longtemps : il reste tel quel
		}
	}
	p.Freezes = append(gels, g)
	sort.Slice(p.Freezes, func(i, j int) bool { return p.Freezes[i].Env < p.Freezes[j].Env })
	return g, e.ecrire(p)
}

// Degeler (core.freeze.lift, deux appareils : desserrer) : retire le gel de l'environnement (absent : rien).
func (e *Etat) Degeler(env string, t time.Time) (bool, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	if e.illisible {
		return false, fmt.Errorf("%w : remplacez-la d'abord (core.policy.set ou core.policy.clear)", ErrIllisible)
	}
	p := e.p
	gels := make([]Gel, 0, len(p.Freezes))
	trouve := false
	for _, x := range p.Freezes {
		if x.Env == env {
			trouve = trouve || x.Until > e.maintenant(t).Unix()
			continue
		}
		gels = append(gels, x)
	}
	p.Freezes = gels
	return trouve, e.ecrire(p)
}

// Comparer (core.policy.set) : ce que le document desserre par rapport à la politique en vigueur. Politique
// illisible : tout desserre (on ne sait pas ce qu'elle serrait).
func (e *Etat) Comparer(d Document) []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	if e.illisible {
		return []string{"la politique en place est illisible"}
	}
	return Desserre(e.p.Document(), d)
}

// Definir (core.policy.set) : fuseau, plages et règles remplacés ; les gels en place sont gardés (illisible :
// perdus, ce qui desserre et a donc exigé deux appareils).
func (e *Etat) Definir(d Document, ordre string, t time.Time) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	gels := e.p.Freezes
	if e.illisible {
		gels = []Gel{}
	}
	p := normaliser(Politique{Version: Version, Timezone: d.Timezone, Freezes: gels, Windows: d.Windows, Rules: d.Rules, Emergency: d.Emergency, SetAt: t.Unix(), SetByOrder: ordre})
	return e.ecrire(p)
}

// Effacer (core.policy.clear, deux appareils) : plus aucun gel, plage ni règle.
func (e *Etat) Effacer(ordre string, t time.Time) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	p := vide()
	p.SetAt, p.SetByOrder = t.Unix(), ordre
	return e.ecrire(p)
}

// ── Inventaire ──────────────────────────────────────────────────────────────

// Inventaire : ce que l'agent annonce au central (`policy`), pour l'affichage et pour éviter de faire signer un
// ordre qu'il refusera. L'empreinte est celle des octets du fichier ; `clock`, l'heure de jugement de l'agent.
// Informatif : le central ne peut rien en changer.
func (e *Etat) Inventaire(t time.Time) map[string]any {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	// Lot L : `emergency_v` dit au central que cet agent connaît l'accès d'urgence (champ signé `emergency`, opposition).
	m := map[string]any{"version": Version, "clock": e.maintenant(t).Unix(), "secours": Secours, "freeze_max": GelMax, "emergency_v": 1,
		"emergency_limits": map[string]int64{"delay_max": CarenceMax, "window_min": FenetreUrgenceMin, "window_max": FenetreUrgenceMax}}
	if !e.present {
		m["sha256"] = ""
	} else {
		h := sha256.Sum256(e.brut)
		m["sha256"] = hex.EncodeToString(h[:])
	}
	if e.illisible {
		m["unreadable"] = true
		return m
	}
	loc := fuseau(e.p.Timezone)
	gels := make([]map[string]any, 0, len(e.p.Freezes))
	for _, g := range e.p.Freezes {
		gels = append(gels, map[string]any{"env": g.Env, "until": g.Until, "reason": g.Reason, "set_at": g.SetAt, "set_by_order": g.SetByOrder,
			"until_local": DateLocale(g.Until, loc)})
	}
	m["timezone"], m["freezes"], m["windows"], m["rules"] = e.p.Timezone, gels, e.p.Windows, e.p.Rules
	if e.p.Emergency != nil {
		// Lot L : la section d'urgence telle que l'agent l'applique (le central la reflète, ne la change pas).
		m["emergency"] = e.p.Emergency
	}
	m["set_at"], m["set_by_order"] = e.p.SetAt, e.p.SetByOrder
	// Plages traduites en intervalles UTC par l'agent lui-même (sa base de fuseaux), de la veille à J+14 : le
	// central juge « que se passerait-il maintenant » et dessine le calendrier sans base de fuseaux, avec les mêmes
	// bornes que l'agent. Le résumé est celui des messages de refus.
	debut, fin := e.maintenant(t).Add(-24*time.Hour), e.maintenant(t).Add(Horizon)
	ouvert, resume := map[string][][2]int64{}, map[string]string{}
	for _, env := range envsDesPlages(e.p.Windows) {
		ouvert[env] = Intervalles(PlagesDe(e.p.Windows, env), loc, debut, fin)
		resume[env] = ResumePlages(PlagesDe(e.p.Windows, env))
	}
	m["open"], m["open_horizon"], m["summary"] = ouvert, [2]int64{debut.Unix(), fin.Unix()}, resume
	return m
}

// Horizon : jusqu'où l'inventaire traduit les plages en intervalles UTC.
const Horizon = 14 * 24 * time.Hour

func envsDesPlages(l []Plage) []string {
	var envs []string
	for _, w := range l {
		if !slices.Contains(envs, w.Env) {
			envs = append(envs, w.Env)
		}
	}
	sort.Strings(envs)
	return envs
}

// Intervalles : les heures ouvertes par ces plages entre `debut` et `fin`, en secondes Unix [début, fin[,
// triées et fusionnées. Chaque jour est relu dans le fuseau (heure d'été comprise).
func Intervalles(plages []Plage, loc *time.Location, debut, fin time.Time) [][2]int64 {
	var l [][2]int64
	d := debut.In(loc)
	jour := time.Date(d.Year(), d.Month(), d.Day(), 0, 0, 0, 0, loc)
	for ; jour.Before(fin); jour = time.Date(jour.Year(), jour.Month(), jour.Day()+1, 0, 0, 0, 0, loc) {
		for _, w := range plages {
			if !slices.Contains(w.Days, codeJour(jour)) {
				continue
			}
			a, b := minutes(w.From), minutes(w.To)
			s := time.Date(jour.Year(), jour.Month(), jour.Day(), a/60, a%60, 0, 0, loc)
			f := time.Date(jour.Year(), jour.Month(), jour.Day(), b/60, b%60, 0, 0, loc)
			if f.After(debut) && s.Before(fin) {
				l = append(l, [2]int64{s.Unix(), f.Unix()})
			}
		}
	}
	sort.Slice(l, func(i, j int) bool { return l[i][0] < l[j][0] })
	var fusion [][2]int64
	for _, x := range l {
		if n := len(fusion); n > 0 && x[0] <= fusion[n-1][1] {
			fusion[n-1][1] = max(fusion[n-1][1], x[1])
			continue
		}
		fusion = append(fusion, x)
	}
	if fusion == nil {
		fusion = [][2]int64{}
	}
	return fusion
}

// EmpreinteDocument : SHA-256 hexadécimal des octets exacts d'une pièce jointe.
func EmpreinteDocument(octets []byte) string {
	h := sha256.Sum256(octets)
	return hex.EncodeToString(h[:])
}
