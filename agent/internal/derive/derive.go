// Package derive : l'agent compare l'état réel de SON serveur à l'état laissé par le dernier ordre signé (lot K).
//
// La référence (`derive.json`, dans le dossier d'état, écrite par l'agent seul) retient, pour chaque sujet :
//   - un service « app » : le conteneur, l'image et le commit du dernier déploiement signé (deploiements.json),
//     puis ce que l'agent a observé juste après (heure de démarrage, redémarrages, variables d'environnement) ;
//   - un conteneur d'un fichier compose déclaré : son identifiant, son image, son démarrage, son environnement ;
//   - un fichier : chaque fichier compose déclaré, kantama.yaml, la liste de confiance, la politique, chaque fichier
//     de variables écrit par l'agent (empreinte SHA-256).
//
// Elle ne change que par un ordre signé exécuté par l'agent (déploiement, retour arrière, redémarrage, variables,
// confiance, politique, et core.drift.accept) ; la toute première est l'état trouvé au premier passage (« initial »).
// Chaque écart constaté part au central dans un AVIS SIGNÉ (`kind: drift`, domaine kantama/avis/v1), puis sa fin.
// L'agent constate et signe ; il ne corrige jamais rien seul.
//
// Aucune valeur de variable ne quitte le serveur : seulement des noms et des empreintes salées (HMAC-SHA-256 avec un
// sel tiré au hasard, gardé dans `derive-sel`, 0600, jamais transmis).
package derive

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/webauthn"
)

// Fichiers du dossier d'état.
const (
	Fichier    = "derive.json"
	FichierSel = "derive-sel"
)

// IntervalleDefaut : un passage toutes les 10 minutes (réglable : `--derive`).
const IntervalleDefaut = 10 * time.Minute

// ConfirmationDefaut : un écart nouveau est revu après ce délai avant d'être signé (un état transitoire n'est pas une
// dérive : conteneur en cours de remplacement par un ordre lancé depuis un autre processus, par exemple).
const ConfirmationDefaut = 30 * time.Second

// Gravités (règle d'alerte « derive » du central).
const (
	GraviteAlerte = "alert"
	GravitePanne  = "outage"
)

// Contrôles.
const (
	CtrlImage     = "image"     // l'image (son identifiant) n'est plus celle de la référence
	CtrlConteneur = "container" // conteneur absent, arrêté, ou remplacé par un autre
	CtrlRedemarre = "restart"   // redémarré hors de Kantama (et hors de la politique « restart » de Docker)
	CtrlEnv       = "env"       // variables d'environnement du conteneur changées (noms, empreintes salées)
	CtrlContenu   = "content"   // fichier modifié (empreinte)
	CtrlInconnu   = "unknown"   // conteneur du projet que la référence ne connaît pas
)

// Lanceur : `docker args…` (observation.Systeme en production).
type Lanceur interface {
	Lancer(ctx context.Context, args ...string) (sortie, erreur []byte, err error)
}

// Sujet : l'état d'un sujet, tel que la référence le retient ou tel que l'agent l'observe.
type Sujet struct {
	Kind        string            `json:"kind"` // app, container (compose ou accepté), file
	Env         string            `json:"env,omitempty"`
	Service     string            `json:"service,omitempty"`
	Container   string            `json:"container,omitempty"`
	ContainerID string            `json:"container_id,omitempty"`
	Image       string            `json:"image,omitempty"`
	ImageID     string            `json:"image_id,omitempty"`
	Commit      string            `json:"commit,omitempty"`
	Order       string            `json:"order_id,omitempty"`
	StartedAt   string            `json:"started_at,omitempty"`
	Restarts    int               `json:"restart_count"`
	Running     bool              `json:"running"`
	Absent      bool              `json:"absent,omitempty"`
	Policy      string            `json:"restart_policy,omitempty"`
	Vars        map[string]string `json:"vars,omitempty"` // nom → empreinte salée (conteneur, fichier de variables)
	File        string            `json:"file,omitempty"`
	SHA256      string            `json:"sha256,omitempty"`
	Keys        []string          `json:"keys,omitempty"`    // liste de confiance : identifiants tronqués (16)
	Members     []string          `json:"members,omitempty"` // « id:env,env »
	Unreadable  bool              `json:"unreadable,omitempty"`
	SetAt       int64             `json:"set_at,omitempty"`
	SetByOrder  string            `json:"set_by_order,omitempty"`
}

// Ouvert : un écart signalé au central, gardé jusqu'à sa fin (survit au redémarrage de l'agent).
type Ouvert struct {
	ID       string `json:"id"`
	Subject  string `json:"subject"`
	Check    string `json:"check"`
	Severity string `json:"severity"`
	Since    int64  `json:"since"`
	Observed string `json:"observed"`
	Notified int64  `json:"notified_at"`
	Origin   string `json:"origin,omitempty"` // clé de l'origine annoncée (un changement d'origine renvoie l'avis)
}

// Reference : le contenu de derive.json.
type Reference struct {
	Version    int                `json:"version"`
	Origin     string             `json:"origin"` // « initial » : premier passage d'un agent du lot K
	CreatedAt  int64              `json:"created_at"`
	SetAt      int64              `json:"set_at"`
	SetByOrder string             `json:"set_by_order,omitempty"`
	Subjects   map[string]*Sujet  `json:"subjects"`
	Open       map[string]*Ouvert `json:"open"`
}

// Ecart : une différence entre la référence et l'état observé.
type Ecart struct {
	ID       string         `json:"id"`
	Subject  string         `json:"subject"`
	Check    string         `json:"check"`
	Severity string         `json:"severity"`
	Expected map[string]any `json:"expected"`
	Actual   map[string]any `json:"actual"`
	Observed string         `json:"observed"` // empreinte de `actual` : ce que core.drift.accept doit désigner
	Detail   string         `json:"detail"`
	Since    int64          `json:"since"`
	Origin   *Origine       `json:"origin,omitempty"` // déploiement à l'origine de l'écart (hors empreinte)
}

// Avis : les octets signés d'un avis de dérive (ouverture ou fin).
type Avis struct {
	V          int            `json:"v"`
	Agent      string         `json:"agent"`
	Kind       string         `json:"kind"` // drift
	Project    string         `json:"project"`
	Status     string         `json:"status"` // open, resolved
	ID         string         `json:"id"`
	Subject    string         `json:"subject"`
	Check      string         `json:"check"`
	Severity   string         `json:"severity"`
	Expected   map[string]any `json:"expected,omitempty"`
	Actual     map[string]any `json:"actual,omitempty"`
	Observed   string         `json:"observed,omitempty"`
	Detail     string         `json:"detail,omitempty"`
	Since      int64          `json:"since"`
	Resolution string         `json:"resolution,omitempty"` // observed, order, accepted
	OrderID    string         `json:"order_id,omitempty"`
	Reference  *RefResume     `json:"reference,omitempty"`
	Origin     *Origine       `json:"origin,omitempty"`
	At         int64          `json:"at"`
}

// RefResume : d'où vient la référence d'un sujet.
type RefResume struct {
	SetAt      int64  `json:"set_at"`
	SetByOrder string `json:"set_by_order,omitempty"`
	Origin     string `json:"origin,omitempty"`
}

// Etat : l'attestation signée du dernier passage (jointe à l'inventaire ; reprise telle quelle dans le rapport de
// conformité) : quand l'agent a regardé, combien de sujets, quelles dérives étaient ouvertes.
type Etat struct {
	V         int        `json:"v"`
	Agent     string     `json:"agent"`
	Kind      string     `json:"kind"` // drift.state
	Project   string     `json:"project"`
	At        int64      `json:"at"`
	Interval  int64      `json:"interval"`
	Reference RefEtat    `json:"reference"`
	Subjects  int        `json:"subjects"`
	Open      []OuvertEt `json:"open"`
}

// RefEtat : la référence, résumée.
type RefEtat struct {
	SHA256     string `json:"sha256"`
	Origin     string `json:"origin"`
	CreatedAt  int64  `json:"created_at"`
	SetAt      int64  `json:"set_at"`
	SetByOrder string `json:"set_by_order,omitempty"`
}

// OuvertEt : une dérive ouverte dans l'attestation.
type OuvertEt struct {
	ID       string `json:"id"`
	Subject  string `json:"subject"`
	Check    string `json:"check"`
	Severity string `json:"severity"`
	Since    int64  `json:"since"`
}

// Surveillant : la surveillance de la dérive d'un agent.
type Surveillant struct {
	Dossier         string
	Manifeste       *manifeste.Manifeste
	CheminManifeste string
	Base            string // dossier de kantama.yaml (chemins compose relatifs)
	EnService       string // SHA-256 du manifeste chargé au démarrage
	Docker          Lanceur
	Git             Lanceur // reconnaissance des déploiements (lecture seule) ; nil : origine « compose » seulement
	Identite        *identite.Identite
	Envoyer         func(map[string]any) // file d'envoi (avis signés)
	Fin             func()               // après un passage qui a changé quelque chose (nouvel inventaire)
	Maintenant      func() time.Time
	Occupe          func() bool // une exécution est en cours : le passage attend le suivant
	Confirmation    time.Duration
	Intervalle      time.Duration
	Sortie          io.Writer
	Analyses        *Analyses // nil : aucun outil d'analyse déclaré
	// DemarrageMachine : heure de démarrage du serveur (Linux : /proc/stat) ; 0 si inconnue.
	DemarrageMachine func() int64

	mu        sync.Mutex
	ecriture  sync.Mutex // un seul passage ou une seule acceptation à la fois
	sel       []byte
	dernier   *passage
	images    []Image
	acceptes  map[string][]Avis // avis « accepted » à poster à l'exécution de l'ordre
	annonce   time.Time         // dernier inventaire demandé après un passage
	demande   chan struct{}
	demandeOK sync.Once
}

type passage struct {
	at       int64
	ecarts   []Ecart
	sujets   int
	etat     []byte
	sig      []byte
	ref      RefEtat
	resume   []map[string]any
	ignore   string // passage sauté (raison)
	erreur   string
	occupees int
}

func (s *Surveillant) maintenant() time.Time {
	if s.Maintenant != nil {
		return s.Maintenant()
	}
	return time.Now()
}

func (s *Surveillant) dire(format string, a ...any) {
	if s.Sortie != nil {
		fmt.Fprintf(s.Sortie, format, a...)
	}
}

func (s *Surveillant) projet() string { return s.Manifeste.Project.Name }

// IDEcart : identifiant stable d'une dérive (sujet et contrôle).
func IDEcart(sujet, controle string) string {
	h := sha256.Sum256([]byte(sujet + "\x00" + controle))
	return hex.EncodeToString(h[:8])
}

// Empreinte : empreinte d'un état observé (JSON canonique : clés triées par encoding/json).
func Empreinte(v map[string]any) string {
	data, _ := json.Marshal(v)
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:8])
}

// ── Sel des empreintes de variables ───────────────────────────────────────────

func (s *Surveillant) chargerSel() ([]byte, error) {
	if s.sel != nil {
		return s.sel, nil
	}
	chemin := filepath.Join(s.Dossier, FichierSel)
	data, err := os.ReadFile(chemin)
	if err == nil && len(data) == 64 {
		if b, err := hex.DecodeString(string(data)); err == nil {
			s.sel = b
			return b, nil
		}
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return nil, err
	}
	if err := ecrireAtomique(chemin, []byte(hex.EncodeToString(b))); err != nil {
		return nil, err
	}
	s.sel = b
	return b, nil
}

// empreinteValeur : HMAC-SHA-256(sel, nom ‖ 0 ‖ valeur), 16 caractères. Sans le sel (qui ne quitte pas le serveur),
// impossible de retrouver une valeur, même courte, en essayant toutes les possibilités.
func (s *Surveillant) empreinteValeur(nom, valeur string) string {
	m := hmac.New(sha256.New, s.sel)
	m.Write([]byte(nom))
	m.Write([]byte{0})
	m.Write([]byte(valeur))
	return hex.EncodeToString(m.Sum(nil)[:8])
}

func (s *Surveillant) empreintesEnv(env []string) map[string]string {
	m := map[string]string{}
	for _, kv := range env {
		nom, valeur, _ := strings.Cut(kv, "=")
		if nom == "" {
			continue
		}
		m[nom] = s.empreinteValeur(nom, valeur)
	}
	return m
}

// ── Référence ────────────────────────────────────────────────────────────────

func (s *Surveillant) chemin() string { return filepath.Join(s.Dossier, Fichier) }

func (s *Surveillant) lireReference() (*Reference, error) {
	data, err := os.ReadFile(s.chemin())
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var r Reference
	if err := json.Unmarshal(data, &r); err != nil || r.Version != 1 {
		return nil, fmt.Errorf("%s illisible : la dérive n'est plus surveillée tant qu'elle n'est pas remplacée", Fichier)
	}
	if r.Subjects == nil {
		r.Subjects = map[string]*Sujet{}
	}
	if r.Open == nil {
		r.Open = map[string]*Ouvert{}
	}
	return &r, nil
}

func (s *Surveillant) ecrireReference(r *Reference) error {
	data, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return ecrireAtomique(s.chemin(), data)
}

func ecrireAtomique(chemin string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(chemin), 0o700); err != nil {
		return err
	}
	tmp := chemin + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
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
	return os.Rename(tmp, chemin)
}

// empreinteReference : SHA-256 des sujets de la référence (ce que l'attestation désigne).
func empreinteReference(r *Reference) string {
	data, _ := json.Marshal(r.Subjects)
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

// ── Passage ─────────────────────────────────────────────────────────────────

// Tourner : un passage au démarrage, puis à chaque intervalle, ou à la demande du central (Verifier).
func (s *Surveillant) Tourner(ctx context.Context) {
	if s.Intervalle <= 0 {
		s.Intervalle = IntervalleDefaut
	}
	s.demandeOK.Do(func() { s.demande = make(chan struct{}, 1) })
	t := time.NewTicker(s.Intervalle)
	defer t.Stop()
	for {
		s.Passer(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-s.demande:
		}
	}
}

// Demander : un passage dès que possible (message « drift_check » du central, bouton « Vérifier maintenant »).
func (s *Surveillant) Demander() {
	s.demandeOK.Do(func() { s.demande = make(chan struct{}, 1) })
	select {
	case s.demande <- struct{}{}:
	default:
	}
}

// Passer : un passage complet. Renvoie les écarts ouverts après ce passage. Un écart nouveau n'est signé qu'après
// confirmation : revu après `Confirmation`, sur une référence relue (un ordre a pu l'ancrer entre-temps).
func (s *Surveillant) Passer(ctx context.Context) []Ecart {
	nouveaux, ok := s.premierRegard(ctx)
	if !ok {
		return nil
	}
	if nouveaux > 0 && s.Confirmation >= 0 {
		attente := s.Confirmation
		if attente == 0 {
			attente = ConfirmationDefaut
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(attente):
		}
	}
	s.ecriture.Lock()
	defer s.ecriture.Unlock()
	if s.Occupe != nil && s.Occupe() {
		s.noterSaut("exécution en cours")
		return nil
	}
	ref, err := s.lireReference()
	if err != nil || ref == nil {
		s.noterErreur(fmt.Errorf("référence de dérive illisible : %v", err))
		return nil
	}
	obs, err := s.observer(ctx)
	if err != nil {
		s.noterErreur(err)
		return nil
	}
	t := s.maintenant().Unix()
	s.ancrerImplicite(ref, obs, t)
	ecarts := s.comparer(ref, obs)
	s.attribuer(ctx, ecarts, obs)
	avis := s.rapprocher(ref, ecarts, t)
	if err := s.ecrireReference(ref); err != nil {
		s.noterErreur(err)
		return nil
	}
	for _, a := range avis {
		s.signerEtPoster(a)
	}
	s.terminer(ref, ecarts, obs, t)
	if s.Analyses != nil {
		s.Analyses.Images(obs.images)
	}
	// Nouvel inventaire (dernier passage et attestation pour le central) : après un avis, au premier passage, puis au plus
	// toutes les 5 minutes (à chaque passage avec l'intervalle par défaut de 10 minutes).
	s.mu.Lock()
	annoncer := len(avis) > 0 || s.annonce.IsZero() || time.Since(s.annonce) >= 5*time.Minute
	if annoncer {
		s.annonce = time.Now()
	}
	s.mu.Unlock()
	if annoncer && s.Fin != nil {
		s.Fin()
	}
	return ecarts
}

// premierRegard : référence (initiale au besoin) et ancrages implicites écrits ; compte des écarts à confirmer.
func (s *Surveillant) premierRegard(ctx context.Context) (int, bool) {
	s.ecriture.Lock()
	defer s.ecriture.Unlock()
	if s.Occupe != nil && s.Occupe() {
		s.noterSaut("exécution en cours")
		return 0, false
	}
	if _, err := s.chargerSel(); err != nil {
		s.noterErreur(err)
		return 0, false
	}
	obs, err := s.observer(ctx)
	if err != nil {
		s.noterErreur(err)
		return 0, false
	}
	ref, err := s.lireReference()
	if err != nil {
		s.noterErreur(err)
		return 0, false
	}
	t := s.maintenant().Unix()
	if ref == nil {
		ref = s.referenceInitiale(obs, t)
		s.dire("Dérive : référence initiale prise (%d sujet(s)) ; tout écart à partir de maintenant sera signalé.\n", len(ref.Subjects))
	}
	s.ancrerImplicite(ref, obs, t)
	if err := s.ecrireReference(ref); err != nil {
		s.noterErreur(err)
		return 0, false
	}
	nouveaux := 0
	for _, e := range s.comparer(ref, obs) {
		if o := ref.Open[e.ID]; o == nil || o.Observed != e.Observed {
			nouveaux++
		}
	}
	return nouveaux, true
}

// rapprocher : écarts nouveaux (ou dont l'état observé a encore changé) → avis « open » ; écarts qui ont disparu →
// avis « resolved ». La référence (écarts ouverts) est mise à jour en mémoire ; l'appelant l'écrit.
func (s *Surveillant) rapprocher(ref *Reference, ecarts []Ecart, t int64) []Avis {
	var avis []Avis
	vus := map[string]bool{}
	for i := range ecarts {
		e := &ecarts[i]
		vus[e.ID] = true
		o := ref.Open[e.ID]
		if o != nil {
			e.Since = o.Since
			if o.Observed == e.Observed && o.Origin == e.Origin.cle() {
				continue
			}
			o.Observed, o.Notified, o.Severity, o.Origin = e.Observed, t, e.Severity, e.Origin.cle()
		} else {
			e.Since = t
			ref.Open[e.ID] = &Ouvert{ID: e.ID, Subject: e.Subject, Check: e.Check, Severity: e.Severity, Since: t, Observed: e.Observed, Notified: t, Origin: e.Origin.cle()}
		}
		a := Avis{V: 1, Kind: "drift", Project: s.projet(), Status: "open", ID: e.ID, Subject: e.Subject, Check: e.Check, Severity: e.Severity,
			Expected: e.Expected, Actual: e.Actual, Observed: e.Observed, Detail: e.Detail, Since: e.Since, Origin: e.Origin, At: t}
		if sj := ref.Subjects[e.Subject]; sj != nil {
			a.Reference = &RefResume{SetAt: sj.SetAt, SetByOrder: sj.SetByOrder}
		} else {
			a.Reference = &RefResume{SetAt: ref.SetAt, SetByOrder: ref.SetByOrder, Origin: ref.Origin}
		}
		s.dire("Dérive constatée : %s · %s — %s\n", e.Subject, e.Check, e.Detail)
		avis = append(avis, a)
	}
	ids := make([]string, 0, len(ref.Open))
	for id := range ref.Open {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		o := ref.Open[id]
		if vus[id] {
			continue
		}
		a := Avis{V: 1, Kind: "drift", Project: s.projet(), Status: "resolved", ID: o.ID, Subject: o.Subject, Check: o.Check, Severity: o.Severity,
			Since: o.Since, Resolution: "observed", At: t}
		if sj := ref.Subjects[o.Subject]; sj != nil && sj.SetByOrder != "" && sj.SetAt >= o.Since {
			a.Resolution, a.OrderID = "order", sj.SetByOrder
		}
		delete(ref.Open, id)
		s.dire("Dérive terminée : %s · %s (%s)\n", o.Subject, o.Check, a.Resolution)
		avis = append(avis, a)
	}
	return avis
}

func (s *Surveillant) signerEtPoster(a Avis) {
	a.Agent = s.Identite.Empreinte()
	octets, _ := json.Marshal(a)
	sig := s.Identite.SignerDomaine(identite.DomaineAvis, octets)
	if s.Envoyer != nil {
		s.Envoyer(map[string]any{"type": "notice", "notice": webauthn.Encoder64(octets), "signature": webauthn.Encoder64(sig)})
	}
}

// terminer : l'attestation signée du passage, gardée pour l'inventaire.
func (s *Surveillant) terminer(ref *Reference, ecarts []Ecart, obs *observation, t int64) {
	re := RefEtat{SHA256: empreinteReference(ref), Origin: ref.Origin, CreatedAt: ref.CreatedAt, SetAt: ref.SetAt, SetByOrder: ref.SetByOrder}
	e := Etat{V: 1, Agent: s.Identite.Empreinte(), Kind: "drift.state", Project: s.projet(), At: t, Interval: int64(s.intervalle().Seconds()),
		Reference: re, Subjects: len(ref.Subjects), Open: []OuvertEt{}}
	for _, x := range ecarts {
		e.Open = append(e.Open, OuvertEt{ID: x.ID, Subject: x.Subject, Check: x.Check, Severity: x.Severity, Since: x.Since})
	}
	octets, _ := json.Marshal(e)
	sig := s.Identite.SignerDomaine(identite.DomaineAvis, octets)
	p := &passage{at: t, ecarts: ecarts, sujets: len(ref.Subjects), etat: octets, sig: sig, ref: re, resume: resumeSujets(ref)}
	s.mu.Lock()
	s.dernier = p
	s.images = obs.images
	s.mu.Unlock()
}

func (s *Surveillant) intervalle() time.Duration {
	if s.Intervalle <= 0 {
		return IntervalleDefaut
	}
	return s.Intervalle
}

func (s *Surveillant) noterSaut(raison string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dernier != nil {
		s.dernier.ignore = raison
	}
}

func (s *Surveillant) noterErreur(err error) {
	s.dire("Dérive : passage impossible (%v)\n", err)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dernier == nil {
		s.dernier = &passage{}
	}
	s.dernier.erreur = err.Error()
}

// resumeSujets : ce que la référence retient, pour l'écran Dérive (rien de secret : noms et empreintes).
func resumeSujets(ref *Reference) []map[string]any {
	ids := make([]string, 0, len(ref.Subjects))
	for id := range ref.Subjects {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	l := make([]map[string]any, 0, len(ids))
	for _, id := range ids {
		sj := ref.Subjects[id]
		m := map[string]any{"subject": id, "kind": sj.Kind, "set_at": sj.SetAt}
		if sj.SetByOrder != "" {
			m["set_by_order"] = sj.SetByOrder
		}
		for k, v := range map[string]string{"env": sj.Env, "service": sj.Service, "container": sj.Container, "image": sj.Image, "image_id": sj.ImageID,
			"commit": sj.Commit, "file": sj.File, "sha256": sj.SHA256} {
			if v != "" {
				m[k] = v
			}
		}
		if len(sj.Vars) > 0 {
			m["vars"] = len(sj.Vars)
		}
		if sj.Absent {
			m["absent"] = true
		}
		l = append(l, m)
	}
	return l
}

// Inventaire : ce que l'inventaire annonce sous « drift ». Sa présence dit au central que l'agent surveille la dérive.
func (s *Surveillant) Inventaire() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	m := map[string]any{"version": 1, "interval": int64(s.intervalle().Seconds()), "accept_max": manifeste.MaxDerivesAcceptees, "open": []Ecart{}, "subjects": []any{},
		"manifest_running": s.EnService}
	if a := s.Analyses; a != nil {
		m["scanner"] = a.Resume()
	} else {
		m["scanner"] = nil
	}
	p := s.dernier
	if p == nil {
		return m
	}
	if p.erreur != "" {
		m["error"] = p.erreur
	}
	if p.ignore != "" {
		m["skipped"] = p.ignore
	}
	if p.at == 0 {
		return m
	}
	m["last_check"] = p.at
	m["open"] = append([]Ecart{}, p.ecarts...)
	m["subjects"] = p.resume
	m["reference"] = p.ref
	m["state"] = webauthn.Encoder64(p.etat)
	m["signature"] = webauthn.Encoder64(p.sig)
	return m
}

// Images : l'inventaire des images (dernier passage), avec les analyses de vulnérabilités s'il y en a.
func (s *Surveillant) Images() []Image {
	s.mu.Lock()
	l := append([]Image(nil), s.images...)
	s.mu.Unlock()
	if s.Analyses != nil {
		for i := range l {
			l[i].Scan = s.Analyses.Resultat(l[i].ImageID)
		}
	}
	if l == nil {
		l = []Image{}
	}
	return l
}

func (s *Surveillant) imagesAAnalyser() []Image {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Image(nil), s.images...)
}

// ── Après un ordre exécuté ───────────────────────────────────────────────────

// Apres : un ordre signé vient de changer légitimement l'état de certains sujets (l'agent l'a exécuté) ; la référence
// de ces sujets — seulement des champs que cet ordre change — devient l'état observé maintenant. Appelé pour chaque
// action (une étape de procédure comprise), réussie ou non : c'est l'agent qui a agi.
func (s *Surveillant) Apres(ctx context.Context, action, env string, valeurs map[string]string, ordreID string) {
	if s == nil {
		return
	}
	var cibles []string
	champs := ""
	switch {
	case action == "core.deploy" || action == "core.rollback":
		cibles, champs = []string{"app/" + env + "/" + valeurs["service"]}, "tout"
	case action == manifeste.ActionComposeDeploy || action == manifeste.ActionComposeRollback:
		// Déploiement compose : les services reconstruits (conteneur, image, variables) et les fichiers compose (l'arbre
		// a changé de commit) sont ceux que l'ordre a laissés. Appelé seulement si l'ordre a passé ses vérifications.
		for _, sv := range manifeste.ServicesListe(valeurs["services"]) {
			cibles = append(cibles, s.sujetsService(env, sv)...)
		}
		for _, rel := range s.composeDeclares() {
			cibles = append(cibles, "compose-file/"+rel)
		}
		champs = "tout"
	case action == "core.service.restart":
		cibles, champs = s.sujetsService(env, valeurs["service"]), "demarrage"
	case action == manifeste.ActionRecreer:
		// Image seule recréée par ordre signé : conteneur, image et variables observés deviennent la référence.
		cibles, champs = s.sujetsService(env, valeurs["service"]), "tout"
	case action == "core.secrets.apply":
		cibles, champs = append(s.sujetsService(env, valeurs["service"]), "variables/"+env+"/"+valeurs["service"]), "recreation"
	case strings.HasPrefix(action, "core.trust.") || strings.HasPrefix(action, "core.member.") || strings.HasPrefix(action, "core.rp."):
		cibles, champs = []string{"trust"}, "tout"
	case strings.HasPrefix(action, "core.freeze.") || strings.HasPrefix(action, "core.policy."):
		cibles, champs = []string{"policy"}, "tout"
	default:
		return
	}
	s.ecriture.Lock()
	defer s.ecriture.Unlock()
	if _, err := s.chargerSel(); err != nil {
		return
	}
	ref, err := s.lireReference()
	if err != nil || ref == nil {
		return // pas encore de référence : le premier passage prendra l'état laissé par cet ordre
	}
	var obs *observation
	if champs == "tout" && (cibles[0] == "trust" || cibles[0] == "policy") {
		obs = s.observerFichiers()
	} else if obs, err = s.observer(ctx); err != nil {
		return
	}
	t := s.maintenant().Unix()
	for _, c := range cibles {
		o := obs.sujets[c]
		r := ref.Subjects[c]
		switch {
		case o == nil && r == nil:
			continue
		case champs == "tout" || r == nil:
			if o == nil {
				delete(ref.Subjects, c)
				continue
			}
			n := *o
			if d := obs.deploiements[c]; d != nil {
				n.Image, n.ImageID, n.Commit, n.Order = d.Image, d.ImageID, d.Commit, d.Order
			}
			r = &n
		case o == nil:
			continue
		case champs == "demarrage":
			r.StartedAt, r.Restarts, r.Running, r.Absent = o.StartedAt, o.Restarts, o.Running, false
		case champs == "recreation":
			r.Container, r.ContainerID, r.StartedAt, r.Restarts, r.Running, r.Absent, r.Vars = o.Container, o.ContainerID, o.StartedAt, o.Restarts, o.Running, false, o.Vars
			if r.Kind == "file" {
				r.SHA256, r.Vars = o.SHA256, o.Vars
			}
		}
		r.SetAt, r.SetByOrder = t, ordreID
		ref.Subjects[c] = r
	}
	ref.SetAt, ref.SetByOrder = t, ordreID
	_ = s.ecrireReference(ref)
}

// sujetsService : les sujets d'un service dans un environnement (service « app » : un ; service compose : chacun de
// ses conteneurs connus de la référence).
func (s *Surveillant) sujetsService(env, service string) []string {
	sv := s.Manifeste.ServiceNomme(service)
	if sv == nil {
		return nil
	}
	if sv.Deployable() {
		return []string{"app/" + env + "/" + service}
	}
	ref, _ := s.lireReference()
	l := []string{"compose/" + service}
	if ref != nil {
		for k, x := range ref.Subjects {
			if x.Kind == "container" && x.Service == service && k != "compose/"+service && strings.HasPrefix(k, "compose/") {
				l = append(l, k)
			}
		}
	}
	return l
}

// ── Acceptation (core.drift.accept) ──────────────────────────────────────────

// ErrAcceptation : refus d'un ordre core.drift.accept (avant le reçu).
var ErrAcceptation = errors.New("acceptation refusée")

// Accepter : appelé AVANT le reçu « accepted ». Chaque dérive désignée doit être ouverte et son état observé, revu
// maintenant, doit être exactement celui que l'ordre signe ; sinon rien ne change. La référence est écrite avant le
// reçu ; les avis de fin (« accepted ») partent à l'exécution de l'ordre (Publier).
func (s *Surveillant) Accepter(ctx context.Context, ids, observes []string, ordreID string) error {
	if len(ids) == 0 || len(ids) != len(observes) {
		return fmt.Errorf("%w : dérives et états observés ne correspondent pas", ErrAcceptation)
	}
	s.ecriture.Lock()
	defer s.ecriture.Unlock()
	if _, err := s.chargerSel(); err != nil {
		return err
	}
	ref, err := s.lireReference()
	if err != nil {
		return err
	}
	if ref == nil {
		return fmt.Errorf("%w : aucune référence de dérive sur cet agent", ErrAcceptation)
	}
	obs, err := s.observer(ctx)
	if err != nil {
		return fmt.Errorf("%w : état du serveur illisible (%v)", ErrAcceptation, err)
	}
	t := s.maintenant().Unix()
	s.ancrerImplicite(ref, obs, t)
	actuels := map[string]Ecart{}
	for _, e := range s.comparer(ref, obs) {
		actuels[e.ID] = e
	}
	var avis []Avis
	for i, id := range ids {
		e, ok := actuels[id]
		if !ok {
			return fmt.Errorf("%w : la dérive %s n'est plus constatée (rien à accepter)", ErrAcceptation, id)
		}
		if e.Observed != observes[i] {
			return fmt.Errorf("%w : l'état de %s (%s) a changé depuis la relecture : préparez de nouveau l'acceptation", ErrAcceptation, e.Subject, e.Check)
		}
	}
	for _, id := range ids {
		e := actuels[id]
		s.adopter(ref, obs, e, t, ordreID)
		since := t
		if o := ref.Open[id]; o != nil {
			since = o.Since
		}
		delete(ref.Open, id)
		avis = append(avis, Avis{V: 1, Kind: "drift", Project: s.projet(), Status: "resolved", ID: e.ID, Subject: e.Subject, Check: e.Check, Severity: e.Severity,
			Since: since, Resolution: "accepted", OrderID: ordreID, At: t})
	}
	ref.SetAt, ref.SetByOrder = t, ordreID
	if err := s.ecrireReference(ref); err != nil {
		return err
	}
	s.mu.Lock()
	if s.acceptes == nil {
		s.acceptes = map[string][]Avis{}
	}
	s.acceptes[ordreID] = avis
	s.mu.Unlock()
	return nil
}

// Publier : à l'exécution de core.drift.accept (après le reçu), les avis de fin signés partent ; renvoie les
// dérives closes (pour le déroulé).
func (s *Surveillant) Publier(ordreID string) []Avis {
	s.mu.Lock()
	avis := s.acceptes[ordreID]
	delete(s.acceptes, ordreID)
	s.mu.Unlock()
	for _, a := range avis {
		s.signerEtPoster(a)
	}
	if len(avis) > 0 {
		// Le dernier passage ne compte plus ces dérives comme ouvertes (le suivant le confirmera, attestation comprise).
		clos := map[string]bool{}
		for _, a := range avis {
			clos[a.ID] = true
		}
		s.mu.Lock()
		if p := s.dernier; p != nil {
			var restent []Ecart
			for _, e := range p.ecarts {
				if !clos[e.ID] {
					restent = append(restent, e)
				}
			}
			p.ecarts = restent
		}
		s.mu.Unlock()
		if s.Fin != nil {
			s.Fin()
		}
	}
	return avis
}

// Abandonner : le reçu n'a pas pu partir ; les avis préparés sont oubliés (la référence, elle, est écrite : la dérive
// réapparaît comme close au prochain passage, sans avis — elle l'a été par un ordre authentique et vérifié).
func (s *Surveillant) Abandonner(ordreID string) {
	s.mu.Lock()
	delete(s.acceptes, ordreID)
	s.mu.Unlock()
}

// adopter : la référence du sujet prend, pour le contrôle accepté, la valeur observée.
func (s *Surveillant) adopter(ref *Reference, obs *observation, e Ecart, t int64, ordreID string) {
	o := obs.sujets[e.Subject]
	r := ref.Subjects[e.Subject]
	switch {
	case e.Check == CtrlInconnu || r == nil:
		if o != nil {
			n := *o
			r = &n
		}
	case o == nil:
		r.Absent, r.Running = true, false
	default:
		switch e.Check {
		case CtrlImage:
			r.Image, r.ImageID = o.Image, o.ImageID
		case CtrlConteneur:
			r.Container, r.ContainerID, r.Running, r.StartedAt, r.Restarts, r.Absent = o.Container, o.ContainerID, o.Running, o.StartedAt, o.Restarts, false
		case CtrlRedemarre:
			r.StartedAt, r.Restarts, r.Running = o.StartedAt, o.Restarts, o.Running
		case CtrlEnv:
			r.Vars = o.Vars
		case CtrlContenu:
			if e.Subject == "manifest" {
				// Calculé AVANT que la référence du manifeste ne change : ce que l'ordre a signé (Observed revu).
				ajoutes, retires := composeSuivantManifeste(ref, obs)
				for _, k := range ajoutes {
					n := *obs.sujets[k]
					n.SetAt, n.SetByOrder = t, ordreID
					ref.Subjects[k] = &n
				}
				for _, k := range retires {
					delete(ref.Subjects, k)
				}
			}
			r.SHA256, r.Vars, r.Keys, r.Members, r.Unreadable, r.Absent = o.SHA256, o.Vars, o.Keys, o.Members, o.Unreadable, o.Absent
		}
	}
	if r == nil {
		return
	}
	r.SetAt, r.SetByOrder = t, ordreID
	ref.Subjects[e.Subject] = r
}

// ── Référence initiale et ancrages implicites ────────────────────────────────

func (s *Surveillant) referenceInitiale(obs *observation, t int64) *Reference {
	r := &Reference{Version: 1, Origin: "initial", CreatedAt: t, SetAt: t, Subjects: map[string]*Sujet{}, Open: map[string]*Ouvert{}}
	for k, o := range obs.sujets {
		if strings.HasPrefix(k, "container/") || strings.HasPrefix(k, "app/") {
			// Conteneur étiqueté au nom du projet que l'agent n'a pas mis en ligne : jamais dans la référence d'office.
			// Service « app » : sa référence vient du dernier déploiement signé (ancrerImplicite).
			continue
		}
		n := *o
		n.SetAt = t
		r.Subjects[k] = &n
	}
	return r
}

// ancrerImplicite :
//   - un service « app » dont le conteneur en ligne (deploiements.json, écrit après un ordre signé) n'est plus celui
//     de la référence : un déploiement, un retour arrière ou une remise en ligne signés ont eu lieu (ici ou par
//     `kantama agent appliquer`) ; la référence prend le nouveau conteneur ;
//   - un redémarrage par la politique « restart » de Docker (compteur de redémarrages augmenté) ou au démarrage du
//     serveur : ce n'est pas une dérive, la référence prend la nouvelle heure de démarrage.
func (s *Surveillant) ancrerImplicite(ref *Reference, obs *observation, t int64) {
	for k, d := range obs.deploiements {
		r := ref.Subjects[k]
		if r != nil && r.Container == d.Container && !r.Absent {
			continue
		}
		n := *d
		if o := obs.sujets[k]; o != nil && o.Container == d.Container {
			n = *o
			n.Image, n.ImageID, n.Commit, n.Order = d.Image, d.ImageID, d.Commit, d.Order
		} else {
			n.Running = true
		}
		n.SetAt, n.SetByOrder = t, d.Order
		ref.Subjects[k] = &n
	}
	boot := int64(0)
	if s.DemarrageMachine != nil {
		boot = s.DemarrageMachine()
	}
	for k, r := range ref.Subjects {
		o := obs.sujets[k]
		if r.Kind == "file" || o == nil || o.ContainerID != r.ContainerID && r.ContainerID != "" || o.StartedAt == r.StartedAt || !o.Running {
			continue
		}
		parPolitique := o.Restarts > r.Restarts
		auDemarrage := boot > 0 && depuisDemarrage(o.StartedAt, boot) && !depuisDemarrage(r.StartedAt, boot)
		if parPolitique || auDemarrage {
			r.StartedAt, r.Restarts, r.Running = o.StartedAt, o.Restarts, true
		}
	}
}

// depuisDemarrage : `debut` (RFC 3339) tombe dans les 10 minutes qui suivent le démarrage du serveur.
func depuisDemarrage(debut string, boot int64) bool {
	d, err := time.Parse(time.RFC3339Nano, debut)
	if err != nil {
		return false
	}
	return d.Unix() >= boot && d.Unix() <= boot+600
}

// ── Comparaison ─────────────────────────────────────────────────────────────

func (s *Surveillant) comparer(ref *Reference, obs *observation) []Ecart {
	var l []Ecart
	ajoutes, retires := composeSuivantManifeste(ref, obs)
	for k, r := range ref.Subjects {
		o := obs.sujets[k]
		if slices.Contains(retires, k) {
			continue // plus déclaré par le kantama.yaml en dérive : rapporté avec lui
		}
		switch r.Kind {
		case "file":
			if o == nil {
				o = &Sujet{Kind: "file", File: r.File, Absent: true}
			}
			l = append(l, s.comparerFichier(k, r, o)...)
		default:
			if _, deploye := obs.deploiements[k]; r.Kind == "app" && !deploye {
				continue // service retiré du manifeste, ou plus aucune version en ligne connue
			}
			l = append(l, s.comparerConteneur(k, r, o)...)
		}
	}
	for k, o := range obs.sujets {
		if ref.Subjects[k] != nil || o.Kind == "file" && o.Absent || slices.Contains(ajoutes, k) {
			continue
		}
		if o.Kind == "file" {
			l = append(l, s.comparerFichier(k, &Sujet{Kind: "file", File: o.File, Absent: true}, o)...)
			continue
		}
		actual := map[string]any{"container": o.Container, "image": o.Image, "image_id": o.ImageID, "running": o.Running}
		l = append(l, nouvelEcart(k, CtrlInconnu, GraviteAlerte, map[string]any{"known": false}, actual,
			fmt.Sprintf("conteneur %s (%s) inconnu de la référence : il n'a été mis en place par aucun ordre signé", o.Container, court(o.Image))))
	}
	if len(ajoutes)+len(retires) > 0 {
		for i := range l {
			if l[i].Subject == "manifest" && l[i].Check == CtrlContenu {
				l[i] = avecFichiersCompose(l[i], ajoutes, retires, obs)
			}
		}
	}
	sort.Slice(l, func(i, j int) bool {
		if l[i].Subject != l[j].Subject {
			return l[i].Subject < l[j].Subject
		}
		return l[i].Check < l[j].Check
	})
	return l
}

// prefixeFichierCompose : clé des sujets « fichier compose déclaré ».
const prefixeFichierCompose = "compose-file/"

// composeSuivantManifeste : quand kantama.yaml lui-même est en dérive (son empreinte n'est plus celle de la
// référence), les fichiers compose qu'il déclare en plus (observés, inconnus de la référence) et ceux qu'il ne
// déclare plus (dans la référence, plus observés) sont la conséquence de ce changement, pas des fichiers
// « apparus » ou « supprimés hors de Kantama » : ils sont rapportés dans la dérive du manifeste et suivent son
// sort (core.drift.accept du manifeste les adopte ou les retire de la référence). Hors dérive du manifeste,
// rien de changé : un fichier compose sans référence est signalé comme avant.
//
// Cas typique : `compose: docker-compose.prod.yml` devenu `compose: [docker-compose.yml, docker-compose.prod.yml]`.
// Une référence écrite avant la liste (un seul fichier) se relit telle quelle : mêmes clés, mêmes empreintes.
func composeSuivantManifeste(ref *Reference, obs *observation) (ajoutes, retires []string) {
	r, o := ref.Subjects["manifest"], obs.sujets["manifest"]
	if r == nil || o == nil || r.Absent == o.Absent && r.SHA256 == o.SHA256 {
		return nil, nil
	}
	for k, x := range obs.sujets {
		if strings.HasPrefix(k, prefixeFichierCompose) && ref.Subjects[k] == nil && !x.Absent {
			ajoutes = append(ajoutes, k)
		}
	}
	for k := range ref.Subjects {
		if strings.HasPrefix(k, prefixeFichierCompose) && obs.sujets[k] == nil {
			retires = append(retires, k)
		}
	}
	sort.Strings(ajoutes)
	sort.Strings(retires)
	return ajoutes, retires
}

// avecFichiersCompose : la dérive du manifeste porte aussi les fichiers compose déclarés en plus (chemin →
// empreinte) et en moins ; son état observé (ce que l'acceptation signe) les couvre donc.
func avecFichiersCompose(e Ecart, ajoutes, retires []string, obs *observation) Ecart {
	actual := map[string]any{}
	for k, v := range e.Actual {
		actual[k] = v
	}
	if len(ajoutes) > 0 {
		m := map[string]any{}
		for _, a := range ajoutes {
			m[strings.TrimPrefix(a, prefixeFichierCompose)] = obs.sujets[a].SHA256
		}
		actual["compose_files_added"] = m
	}
	if len(retires) > 0 {
		l := make([]string, 0, len(retires))
		for _, r := range retires {
			l = append(l, strings.TrimPrefix(r, prefixeFichierCompose))
		}
		actual["compose_files_removed"] = l
	}
	e.Actual, e.Observed = actual, Empreinte(actual)
	e.Detail += fmt.Sprintf(" ; il déclare %d fichier(s) compose en plus et %d en moins, acceptés avec lui", len(ajoutes), len(retires))
	return e
}

func nouvelEcart(sujet, controle, gravite string, attendu, observe map[string]any, detail string) Ecart {
	return Ecart{ID: IDEcart(sujet, controle), Subject: sujet, Check: controle, Severity: gravite, Expected: attendu, Actual: observe, Observed: Empreinte(observe), Detail: detail}
}

func court(image string) string {
	if strings.HasPrefix(image, "sha256:") && len(image) > 19 {
		return image[:19]
	}
	return image
}

func (s *Surveillant) comparerConteneur(k string, r, o *Sujet) []Ecart {
	nom := r.Container
	if r.Service != "" {
		nom = r.Service
		if r.Env != "" {
			nom += " (" + r.Env + ")"
		}
	}
	attenduConteneur := map[string]any{"container": r.Container, "image": r.Image, "image_id": r.ImageID}
	if r.Commit != "" {
		attenduConteneur["commit"] = r.Commit
	}
	if r.Absent {
		if o == nil {
			return nil
		}
		return []Ecart{nouvelEcart(k, CtrlConteneur, GraviteAlerte, map[string]any{"absent": true},
			map[string]any{"container": o.Container, "image_id": o.ImageID, "running": o.Running}, fmt.Sprintf("%s : conteneur de nouveau présent (%s)", nom, o.Container))}
	}
	if o == nil {
		return []Ecart{nouvelEcart(k, CtrlConteneur, GraviteAlerte, attenduConteneur, map[string]any{"state": "absent"},
			fmt.Sprintf("%s : conteneur %s absent (retiré hors de Kantama)", nom, r.Container))}
	}
	var l []Ecart
	remplace := r.ContainerID != "" && o.ContainerID != r.ContainerID
	switch {
	case remplace:
		l = append(l, nouvelEcart(k, CtrlConteneur, GraviteAlerte, map[string]any{"container": r.Container, "container_id": court12(r.ContainerID)},
			map[string]any{"container": o.Container, "container_id": court12(o.ContainerID), "running": o.Running, "started_at": o.StartedAt},
			fmt.Sprintf("%s : conteneur remplacé hors de Kantama (%s → %s)", nom, court12(r.ContainerID), court12(o.ContainerID))))
	case r.Running && !o.Running:
		l = append(l, nouvelEcart(k, CtrlConteneur, GraviteAlerte, map[string]any{"container": r.Container, "running": true},
			map[string]any{"container": o.Container, "running": false, "state": "stopped"},
			fmt.Sprintf("%s : conteneur %s arrêté hors de Kantama", nom, o.Container)))
	}
	if o.ImageID != r.ImageID && r.ImageID != "" {
		l = append(l, nouvelEcart(k, CtrlImage, GraviteAlerte, attenduConteneur, map[string]any{"container": o.Container, "image": o.Image, "image_id": o.ImageID},
			fmt.Sprintf("%s : image %s au lieu de %s", nom, court(o.ImageID), court(r.ImageID))))
	}
	if !remplace && r.Running && o.Running && o.StartedAt != r.StartedAt {
		l = append(l, nouvelEcart(k, CtrlRedemarre, GraviteAlerte, map[string]any{"started_at": r.StartedAt, "restart_count": r.Restarts},
			map[string]any{"started_at": o.StartedAt, "restart_count": o.Restarts},
			fmt.Sprintf("%s : redémarré hors de Kantama (démarré le %s ; la politique « restart » de Docker n'y est pour rien)", nom, o.StartedAt)))
	}
	if r.Vars != nil {
		if aj, re, ch := diffNoms(r.Vars, o.Vars); len(aj)+len(re)+len(ch) > 0 {
			l = append(l, nouvelEcart(k, CtrlEnv, GraviteAlerte, map[string]any{"names": noms(r.Vars), "sha256": empreinteNoms(r.Vars)},
				map[string]any{"names": noms(o.Vars), "sha256": empreinteNoms(o.Vars), "added": aj, "removed": re, "changed": ch},
				fmt.Sprintf("%s : variables d'environnement changées hors de Kantama (%s)", nom, resumeDiff(aj, re, ch))))
		}
	}
	return l
}

func court12(id string) string {
	if len(id) > 12 {
		return id[:12]
	}
	return id
}

func (s *Surveillant) comparerFichier(k string, r, o *Sujet) []Ecart {
	if o.Absent == r.Absent && o.SHA256 == r.SHA256 {
		return nil
	}
	gravite := GraviteAlerte
	quoi := map[string]string{"trust": "liste de confiance de l'agent", "policy": "politique de l'agent", "manifest": "kantama.yaml"}[k]
	if k == "trust" || k == "policy" {
		gravite = GravitePanne
	}
	if quoi == "" {
		quoi = r.File
		if quoi == "" {
			quoi = o.File
		}
	}
	attendu := map[string]any{"sha256": r.SHA256, "absent": r.Absent}
	observe := map[string]any{"sha256": o.SHA256, "absent": o.Absent}
	detail := fmt.Sprintf("%s modifié hors de Kantama", quoi)
	switch {
	case o.Absent:
		detail = fmt.Sprintf("%s supprimé hors de Kantama", quoi)
	case r.Absent:
		detail = fmt.Sprintf("%s apparu hors de Kantama", quoi)
	}
	if r.File != "" {
		attendu["file"] = r.File
	}
	if o.File != "" {
		observe["file"] = o.File
	}
	if strings.HasPrefix(k, "variables/") {
		aj, re, ch := diffNoms(r.Vars, o.Vars)
		attendu["names"], observe["names"] = noms(r.Vars), noms(o.Vars)
		observe["added"], observe["removed"], observe["changed"] = aj, re, ch
		if len(aj)+len(re)+len(ch) > 0 && !o.Absent && !r.Absent {
			detail += " (" + resumeDiff(aj, re, ch) + ")"
		}
	}
	if k == "trust" {
		aj, re := diffListes(r.Keys, o.Keys)
		attendu["keys"], observe["keys"] = r.Keys, o.Keys
		observe["added_keys"], observe["removed_keys"] = aj, re
		ma, mr := diffListes(r.Members, o.Members)
		observe["members_added"], observe["members_removed"] = ma, mr
		if o.Unreadable {
			observe["unreadable"] = true
		}
		detail += fmt.Sprintf(" : %d passkey(s) ajoutée(s), %d retirée(s) sans ordre signé ; l'agent ne relit sa liste qu'à son démarrage", len(aj), len(re))
	}
	if k == "policy" && o.Unreadable {
		observe["unreadable"] = true
		detail += " (illisible : l'agent refuse tout ordre hors gouvernance et gestes de secours)"
	}
	if k == "manifest" {
		observe["running"] = s.EnService
		if o.SHA256 != s.EnService {
			detail += " ; l'agent applique toujours la version chargée à son démarrage"
		}
	}
	return []Ecart{nouvelEcart(k, CtrlContenu, gravite, attendu, observe, detail)}
}

func noms(m map[string]string) []string {
	l := make([]string, 0, len(m))
	for k := range m {
		l = append(l, k)
	}
	sort.Strings(l)
	return l
}

func empreinteNoms(m map[string]string) string {
	data, _ := json.Marshal(m)
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:8])
}

func diffNoms(avant, apres map[string]string) (ajoutes, retires, changes []string) {
	ajoutes, retires, changes = []string{}, []string{}, []string{}
	for k, v := range apres {
		if w, ok := avant[k]; !ok {
			ajoutes = append(ajoutes, k)
		} else if w != v {
			changes = append(changes, k)
		}
	}
	for k := range avant {
		if _, ok := apres[k]; !ok {
			retires = append(retires, k)
		}
	}
	sort.Strings(ajoutes)
	sort.Strings(retires)
	sort.Strings(changes)
	return
}

func diffListes(avant, apres []string) (ajoutes, retires []string) {
	a, b := map[string]bool{}, map[string]bool{}
	for _, x := range avant {
		a[x] = true
	}
	for _, x := range apres {
		b[x] = true
	}
	ajoutes, retires = []string{}, []string{}
	for _, x := range apres {
		if !a[x] {
			ajoutes = append(ajoutes, x)
		}
	}
	for _, x := range avant {
		if !b[x] {
			retires = append(retires, x)
		}
	}
	sort.Strings(ajoutes)
	sort.Strings(retires)
	return
}

func resumeDiff(aj, re, ch []string) string {
	var p []string
	if len(aj) > 0 {
		p = append(p, "ajoutées : "+strings.Join(aj, ", "))
	}
	if len(re) > 0 {
		p = append(p, "retirées : "+strings.Join(re, ", "))
	}
	if len(ch) > 0 {
		p = append(p, "valeur changée : "+strings.Join(ch, ", "))
	}
	return strings.Join(p, " ; ")
}
