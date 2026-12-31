// Package ordre vérifie les ordres signés reçus du serveur central.
//
// Principe : on signe des octets, on analyse ce qu'on a signé. Le défi WebAuthn
// est le condensé des octets exacts de l'ordre ; l'agent recalcule ce défi,
// vérifie les passkeys contre SA liste de confiance, puis seulement analyse.
// Le central transporte : il ne peut ni modifier un ordre, ni en fabriquer un.
package ordre

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/garde"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/politique"
	"kantama/agent/internal/webauthn"
)

// Domaine sépare les défis d'ordre de tout autre usage des passkeys.
const Domaine = "kantama/ordre/v1"

const (
	tailleMax = 64 << 10
	dureeMax  = 300 // secondes
	// DureeDiffereMax (lot G) : plafond d'un ordre « en différé » (deferred: true), 72 h. Le central en
	// propose moins (réglage de l'espace) ; l'agent n'accepte jamais plus.
	DureeDiffereMax = 72 * 3600
	decalageTolere  = 30 // secondes d'avance d'horloge acceptées
	approbationsMax = 5
	octetsNonceMin  = 16
)

var reID = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// Erreurs, repérables avec errors.Is.
var (
	ErrFormat         = errors.New("ordre mal formé")
	ErrDestinataire   = errors.New("ordre destiné à un autre agent")
	ErrExpire         = errors.New("ordre expiré")
	ErrAvenir         = errors.New("ordre émis dans le futur")
	ErrDuree          = errors.New("durée de validité excessive")
	ErrAvantDemarrage = errors.New("ordre antérieur au démarrage de l'agent")
	ErrHorsCatalogue  = errors.New("action, projet ou environnement hors de la liste fermée")
	ErrSignatures     = errors.New("signatures insuffisantes ou invalides")
	ErrRejeu          = errors.New("ordre déjà exécuté")
	// ErrDiffere (lot G) : « deferred » mal formé, action jamais différable, ou ordre ordinaire remis par fichier.
	ErrDiffere = errors.New("ordre en différé refusé")
	// ErrProcedure (lot J) : étapes signées différentes de la procédure que l'agent lit dans SON manifeste.
	ErrProcedure = errors.New("procédure refusée")
	// ErrPlanifie (lot J) : « not_before » mal formé, sans « deferred », remis par fichier, ou heure pas encore venue.
	ErrPlanifie = errors.New("ordre planifié refusé")
	// ErrUrgence (lot L) : « emergency » mal formé, délai de carence pas écoulé, opposition signée, ou ordre d'urgence
	// remis autrement que par la connexion. La politique qui ne le permet pas répond politique.ErrUrgence.
	ErrUrgence = errors.New("ordre d'urgence refusé")
)

// Justification d'un ordre d'urgence (lot L) : dans les octets signés, de 10 à 300 caractères, sans caractère de contrôle.
const (
	JustificationMin = 10
	JustificationMax = 300
)

// Urgence (lot L) : ce qu'un ordre d'urgence porte dans ses octets signés. La justification est signée par chaque
// gestionnaire ; not_before = issued_at + délai de carence (signé) ; expires_at ≤ not_before + fenêtre.
type Urgence struct {
	Reason    string `json:"reason"`
	NotBefore int64  `json:"not_before"`
}

// FenetreMax (lot J) : un ordre planifié s'exécute au plus tard une heure après son heure signée (not_before) ;
// au-delà de expires_at (signé), jamais.
const FenetreMax = 3600

// Etape (lot J) : une étape d'une procédure, dans les octets signés (action et paramètres exacts).
type Etape struct {
	Action string         `json:"action"`
	Params map[string]any `json:"params"`
}

// EtapeAcceptee (lot J) : une étape vérifiée contre la liste fermée et la procédure du manifeste de l'agent.
type EtapeAcceptee struct {
	Action  *manifeste.Action
	Params  map[string]any
	Valeurs map[string]string
}

// Origine d'un ordre (lot G) : par la connexion au central, ou par un fichier (`kantama agent appliquer`).
const (
	ViaConnexion = "connexion"
	ViaFichier   = "fichier"
)

// Ordre : le contenu signé.
type Ordre struct {
	V         int            `json:"v"`
	ID        string         `json:"id"`
	Agent     string         `json:"agent"`
	Project   string         `json:"project"`
	Env       string         `json:"env"`
	Action    string         `json:"action"`
	Params    map[string]any `json:"params"`
	IssuedAt  int64          `json:"issued_at"`
	ExpiresAt int64          `json:"expires_at"`
	Nonce     string         `json:"nonce"`
	// Verified (écrans fidèles, D83) : paramètres gardés (« montant inhabituel ») vérifiés par
	// l'humain avant de signer, avec l'heure de la vérification. Fait partie des octets signés.
	Verified map[string]int64 `json:"verified,omitempty"`
	// Deferred (lot G) : ordre « en différé », valable jusqu'à 72 h (DureeDiffereMax) au lieu de 5 minutes.
	// Fait partie des octets signés ; présent, il vaut toujours true (une seule écriture possible). Un agent
	// antérieur au lot G refuse tout ordre qui le porte (champ inconnu), et la durée seule ne passe pas :
	// sans ce champ, un ordre de plus de 5 minutes est refusé comme avant.
	Deferred *bool `json:"deferred,omitempty"`
	// Steps (lot J) : les étapes EXACTES d'une procédure (core.procedure.run seulement), dans l'ordre. Un agent
	// antérieur au lot J refuse tout ordre qui porte ce champ (décodage strict).
	Steps []Etape `json:"steps,omitempty"`
	// NotBefore (lot J) : heure signée avant laquelle l'agent n'exécute pas l'ordre (ordre planifié). Exige
	// « deferred: true » et not_before < expires_at ≤ not_before + 1 h (fenêtre d'exécution signée). Un agent
	// antérieur au lot J le refuse en entier : il ne l'exécute jamais tout de suite.
	NotBefore *int64 `json:"not_before,omitempty"`
	// Emergency (lot L) : ordre d'urgence (bris de glace) : justification et fin du délai de carence, signées. L'agent ne
	// l'accepte que si SA politique prévoit l'urgence ici (section emergency), signé par assez de gestionnaires distincts
	// autorisés, après la carence, sans opposition. Un agent antérieur au lot L le refuse en entier (décodage strict).
	Emergency *Urgence `json:"emergency,omitempty"`
}

// EstUrgence : l'ordre porte « emergency ».
func (o Ordre) EstUrgence() bool { return o.Emergency != nil }

// EstPlanifie : l'ordre porte une heure d'exécution signée (not_before).
func (o Ordre) EstPlanifie() bool { return o.NotBefore != nil }

// EstDiffere : l'ordre porte « deferred: true ».
func (o Ordre) EstDiffere() bool { return o.Deferred != nil && *o.Deferred }

// Enveloppe : ce que le central transmet.
type Enveloppe struct {
	Order     string               `json:"order"`
	Approvals []webauthn.Assertion `json:"approvals"`
}

// Accepte : un ordre vérifié, prêt à exécuter.
type Accepte struct {
	Ordre       Ordre
	Action      *manifeste.Action
	Valeurs     map[string]string
	Signataires []string // identifiants des passkeys
	SHA256      string   // empreinte hexadécimale des octets signés (rempli par la connexion)
	// PieceJointe (lot 5) : octets transmis à côté de l'enveloppe (lot de variables chiffré). Rien de ce
	// qu'elle contient n'est cru sur parole : l'ordre signé en porte l'empreinte, revérifiée avant usage.
	PieceJointe []byte
	// Via (lot G) : ViaConnexion ou ViaFichier ; le reçu et le résultat signés le disent (« via: file »).
	Via string
	// Membres (lot B, lu au lot J) : membres distincts qui ont signé (une étape rejugée peut en exiger plus).
	Membres int
	// Procedure, Etapes (lot J) : la procédure du manifeste de l'agent et ses étapes vérifiées, dans l'ordre signé.
	Procedure *manifeste.Procedure
	Etapes    []EtapeAcceptee
	// Planifie (lot J) : ordre authentique dont l'heure n'est pas venue ; reçu « scheduled », gardé sur le disque,
	// revérifié (Rejuger) puis exécuté à son heure. Brut : l'enveloppe telle que reçue, gardée pour ce moment-là.
	Planifie bool
	Brut     []byte
	// Urgence (lot L) : ordre d'urgence accepté ; les règles de la politique qu'il franchit (reçu et résultat les disent).
	Urgence *politique.Franchi
}

// Defi calcule le défi WebAuthn d'un ordre.
func Defi(octets []byte) []byte {
	h := sha256.New()
	h.Write([]byte(Domaine))
	h.Write([]byte{0})
	h.Write(octets)
	return h.Sum(nil)
}

// Verificateur vérifie les ordres destinés à un agent.
type Verificateur struct {
	agent      string
	manifeste  *manifeste.Manifeste
	catalogue  map[string]*manifeste.Action
	confiance  *confiance.Liste
	politique  webauthn.Politique
	demarrage  int64
	maintenant func() time.Time
	historique *garde.Historique
	espace     *garde.EtatEspace
	registre   *Registre
	regles     *politique.Etat
	opposition *Oppositions
	via        string

	mu  sync.Mutex
	vus map[string]int64 // id → expiration
}

// Options du vérificateur.
type Options struct {
	Agent      string // empreinte de l'agent
	Manifeste  *manifeste.Manifeste
	Confiance  *confiance.Liste
	Politique  webauthn.Politique
	Demarrage  time.Time
	Maintenant func() time.Time  // nil → time.Now
	Historique *garde.Historique // garde « montant inhabituel » (nil : seuils fixes seulement)
	// Espace (cycle de vie, lot D) : résilié (core.space.close), l'agent refuse tout ordre authentique sauf
	// la réouverture. nil : jamais résilié (essais).
	Espace *garde.EtatEspace
	// Registre (lot G) : identifiants des ordres acceptés, gardés SUR LE DISQUE jusqu'à leur expiration
	// signée, partagés entre la connexion et `kantama agent appliquer`. nil : mémoire seulement (essais).
	Registre *Registre
	// Regles (lot I) : politique de l'agent — gel, plages horaires, règles par environnement, lues sur le disque à chaque ordre et
	// appliquées ICI, quel que soit le transport. nil : aucune politique (essais).
	Regles *politique.Etat
	// Oppositions (lot L) : oppositions signées aux ordres d'urgence, sur le disque. nil : aucun ordre d'urgence accepté.
	Oppositions *Oppositions
	// Via (lot G) : ViaConnexion (défaut) ou ViaFichier. Par fichier, seuls les ordres en différé et la
	// fermeture de l'espace sont acceptés, et la règle « émis après le démarrage » ne s'applique pas
	// (l'anti-rejeu repose alors sur le registre écrit, obligatoire).
	Via string
}

// Nouveau crée un vérificateur.
func Nouveau(o Options) *Verificateur {
	if o.Maintenant == nil {
		o.Maintenant = time.Now
	}
	return &Verificateur{
		agent:      o.Agent,
		manifeste:  o.Manifeste,
		catalogue:  o.Manifeste.Catalogue(),
		confiance:  o.Confiance,
		politique:  o.Politique,
		demarrage:  o.Demarrage.Unix(),
		maintenant: o.Maintenant,
		historique: o.Historique,
		espace:     o.Espace,
		registre:   o.Registre,
		regles:     o.Regles,
		opposition: o.Oppositions,
		via:        via(o.Via),
		vus:        map[string]int64{},
	}
}

func via(v string) string {
	if v == ViaFichier {
		return ViaFichier
	}
	return ViaConnexion
}

func echec(base error, format string, a ...any) error {
	return fmt.Errorf("%w : %s", base, fmt.Sprintf(format, a...))
}

// Verifier contrôle une enveloppe reçue et renvoie l'ordre accepté.
func (v *Verificateur) Verifier(brut []byte) (*Accepte, error) {
	return v.verifier(brut, v.maintenant(), false)
}

// Rejuger (lot J) : un ordre planifié, gardé sur le disque depuis sa réception, est revérifié EN ENTIER à l'instant
// `t` (horloge de l'agent) avant de s'exécuter : signatures contre la liste de confiance d'alors (une passkey retirée
// entre-temps ne compte plus), espace, procédure du manifeste, politique jugée à cette heure-là, et
// not_before ≤ heure < expires_at. Il est au registre des ordres vus depuis sa réception : pas de second passage.
func (v *Verificateur) Rejuger(brut []byte, t time.Time) (*Accepte, error) {
	return v.verifier(brut, t, true)
}

// verifier : `t` est l'heure de l'agent ; `execution` (lot J) : un ordre planifié rejugé à son heure.
func (v *Verificateur) verifier(brut []byte, t time.Time, execution bool) (*Accepte, error) {
	if len(brut) > tailleMax {
		return nil, echec(ErrFormat, "enveloppe trop grande")
	}
	var env Enveloppe
	if err := DecoderStrict(brut, &env); err != nil {
		return nil, echec(ErrFormat, "enveloppe : %v", err)
	}
	octets, err := webauthn.Decoder64(env.Order)
	if err != nil {
		return nil, echec(ErrFormat, "order : %v", err)
	}
	var o Ordre
	if err := DecoderStrict(octets, &o); err != nil {
		return nil, echec(ErrFormat, "ordre : %v", err)
	}

	// 1. Forme et destinataire.
	if o.V != 1 {
		return nil, echec(ErrFormat, "version %d", o.V)
	}
	if !reID.MatchString(o.ID) {
		return nil, echec(ErrFormat, "id invalide")
	}
	if n, err := webauthn.Decoder64(o.Nonce); err != nil || len(n) < octetsNonceMin {
		return nil, echec(ErrFormat, "nonce d'au moins %d octets attendu", octetsNonceMin)
	}
	if o.Agent != v.agent {
		return nil, ErrDestinataire
	}

	// 2. Dates. Seule la fermeture de l'espace (core.space.close, lot D) peut vivre jusqu'à 31 jours et
	// dater d'avant le démarrage : elle ne fait que retirer du pouvoir, et doit atteindre un agent injoignable
	// au moment de la résiliation. Son rejeu est borné par l'état de l'espace (garde.EtatEspace).
	// Lot G : un ordre en différé (deferred: true, signé) vit jusqu'à 72 h et peut dater d'avant le démarrage ;
	// son rejeu est borné par le registre écrit sur le disque, obligatoire pour lui.
	maintenant := t.Unix()
	// Lot J : l'heure d'un ordre planifié se lit à l'horloge de JUGEMENT de l'agent (celle de sa politique).
	heure := v.regles.Heure(t).Unix()
	if execution {
		maintenant = heure
	}
	if v.registre != nil && !execution {
		v.registre.Purger(maintenant)
	}
	duree, fermeture, differe := int64(dureeMax), o.Action == garde.ActionFermeture, o.EstDiffere()
	if o.Deferred != nil && !*o.Deferred {
		return nil, echec(ErrFormat, "deferred : absent ou true, jamais false")
	}
	if differe && fermeture {
		return nil, echec(ErrDiffere, "la fermeture de l'espace a sa propre validité, sans deferred")
	}
	if differe && v.registre == nil {
		return nil, echec(ErrDiffere, "registre des ordres vus absent : cet agent ne peut pas garantir l'anti-rejeu")
	}
	urgence := o.EstUrgence()
	if urgence {
		// Lot L : forme de l'urgence, avant tout le reste (le jugement par la politique vient après les signatures).
		u := *o.Emergency
		n := utf8.RuneCountInString(strings.TrimSpace(u.Reason))
		switch {
		case n < JustificationMin || utf8.RuneCountInString(u.Reason) > JustificationMax || strings.IndexFunc(u.Reason, unicode.IsControl) >= 0:
			return nil, echec(ErrUrgence, "justification signée attendue (%d à %d caractères, sans caractère de contrôle)", JustificationMin, JustificationMax)
		case differe || o.EstPlanifie() || fermeture:
			return nil, echec(ErrUrgence, "un ordre d'urgence n'est ni en différé, ni planifié, ni une fermeture")
		case o.Action == manifeste.ActionProcedure || o.Steps != nil:
			return nil, echec(ErrUrgence, "une procédure n'est jamais un ordre d'urgence")
		case v.via == ViaFichier:
			return nil, echec(ErrUrgence, "un ordre d'urgence passe par la connexion (l'alerte part d'abord à tous les gestionnaires), jamais par fichier")
		case v.registre == nil || v.opposition == nil:
			return nil, echec(ErrUrgence, "registre des ordres vus ou des oppositions absent : cet agent ne peut pas garantir l'urgence")
		case u.NotBefore < o.IssuedAt || u.NotBefore-o.IssuedAt > politique.CarenceMax:
			return nil, echec(ErrUrgence, "délai de carence signé invalide (not_before entre issued_at et issued_at + 24 h)")
		case o.ExpiresAt <= u.NotBefore || o.ExpiresAt-u.NotBefore > politique.FenetreUrgenceMax:
			return nil, echec(ErrUrgence, "fenêtre d'exécution signée invalide (expires_at au plus 1 h après la carence)")
		}
	}
	if v.via == ViaFichier && !differe && !fermeture {
		return nil, echec(ErrDiffere, "par fichier, seuls les ordres en différé et la fermeture de l'espace s'appliquent ; les autres passent par la connexion")
	}
	planifie := o.EstPlanifie()
	if planifie {
		// Lot J : l'heure fait partie des octets signés ; la fenêtre aussi (expires_at). L'agent attend lui-même.
		nb := *o.NotBefore
		switch {
		case !differe:
			return nil, echec(ErrPlanifie, "not_before exige deferred: true")
		case nb < o.IssuedAt || nb >= o.ExpiresAt || o.ExpiresAt-nb > FenetreMax:
			return nil, echec(ErrPlanifie, "fenêtre d'exécution invalide (not_before ≥ issued_at, not_before < expires_at ≤ not_before + %d s)", FenetreMax)
		case v.via == ViaFichier:
			return nil, echec(ErrPlanifie, "un ordre planifié passe par la connexion : l'agent le garde et l'exécute à son heure")
		}
	}
	if execution {
		if !planifie {
			return nil, echec(ErrPlanifie, "seul un ordre planifié se rejuge à son heure")
		}
		if heure < *o.NotBefore {
			return nil, echec(ErrPlanifie, "son heure n'est pas venue")
		}
	}
	switch {
	case fermeture:
		duree = garde.DureeFermeture
	case differe:
		duree = DureeDiffereMax
	case urgence:
		// Lot L : carence (24 h au plus) puis fenêtre (1 h au plus) ; le registre écrit borne le rejeu.
		duree = politique.CarenceMax + politique.FenetreUrgenceMax
	}
	sansDemarrage := fermeture || differe || urgence || v.via == ViaFichier
	switch {
	case o.IssuedAt > maintenant+decalageTolere:
		return nil, ErrAvenir
	case o.ExpiresAt <= maintenant:
		return nil, ErrExpire
	case o.ExpiresAt <= o.IssuedAt || o.ExpiresAt-o.IssuedAt > duree:
		return nil, ErrDuree
	case o.IssuedAt <= v.demarrage && !sansDemarrage:
		return nil, ErrAvantDemarrage
	}
	if urgence && maintenant < o.Emergency.NotBefore {
		// Lot L : l'agent impose le délai de carence signé (son horloge) ; refusé, l'ordre n'entre pas au registre.
		return nil, echec(ErrUrgence, "délai de carence en cours : pas avant le %s", time.Unix(o.Emergency.NotBefore, 0).UTC().Format("2006-01-02 15:04:05 UTC"))
	}

	// 3. Liste fermée.
	if o.Project != v.manifeste.Project.Name {
		return nil, echec(ErrHorsCatalogue, "projet %q", o.Project)
	}
	envConnu := false
	for _, e := range v.manifeste.Environments {
		envConnu = envConnu || e == o.Env
	}
	if !envConnu {
		return nil, echec(ErrHorsCatalogue, "environnement %q", o.Env)
	}
	action := v.catalogue[o.Action]
	if action == nil || !action.DisponibleEn(o.Env) {
		return nil, echec(ErrHorsCatalogue, "action %q", o.Action)
	}
	if differe {
		// Lot G : l'agent décide, d'après SON manifeste, ce qui peut attendre (le central ne fait que proposer).
		if err := manifeste.Differable(action); err != nil {
			return nil, echec(ErrDiffere, "%v", err)
		}
	}
	valeurs, err := action.ValiderParams(o.Params)
	if err != nil {
		return nil, err
	}
	if err := v.historique.Controler(action, valeurs, o.Verified); err != nil {
		return nil, echec(manifeste.ErrParams, "%v", err)
	}
	// Lot J : une procédure porte ses étapes exactes ; aucune autre action n'en porte. Ici, la procédure de l'agent
	// (son niveau, ses étapes pour la politique) ; les étapes SIGNÉES sont comparées à elle après les signatures :
	// une étape ajoutée, retirée ou réordonnée après la signature est d'abord une signature invalide.
	var proc *manifeste.Procedure
	if o.Action == manifeste.ActionProcedure {
		proc = v.manifeste.ProcedureNommee(valeurs["procedure"])
		if proc == nil || !proc.DisponibleEn(o.Env) {
			return nil, echec(ErrHorsCatalogue, "procédure %q en %s", valeurs["procedure"], o.Env)
		}
	} else if o.Steps != nil {
		return nil, echec(ErrFormat, "steps est réservé à %s", manifeste.ActionProcedure)
	}

	// 4. Signatures : toutes valides, toutes distinctes, en nombre suffisant. Équipe (lot B) : chaque
	// passkey doit appartenir à un membre signataire dans cet environnement (ou, pour la confiance de
	// l'agent, dans tous), et l'action peut exiger plusieurs membres distincts (signers).
	requis := 1
	if action.NiveauEn(o.Env) == manifeste.Double {
		requis = 2
	}
	membresRequis := action.SignatairesEn(o.Env)
	if proc != nil {
		// Lot J : le niveau et les membres de l'étape la plus exigeante.
		niveau, n := manifeste.NiveauProcedure(proc, v.catalogue, o.Env)
		if niveau == manifeste.Double {
			requis = 2
		}
		membresRequis = max(membresRequis, n)
	}
	// Lot I : la politique de l'agent juge l'ordre à SON heure (un ordre en différé, à l'heure où il s'applique).
	// Une règle min_signers exige des membres distincts en plus ; un refus (gel, plage, deny) ne part qu'après
	// la vérification des signatures : seul un ordre authentique reçoit un reçu « refusé par la politique ».
	// Lot J : une procédure est jugée étape par étape (une étape interdite la fait refuser AVANT la première) ;
	// un ordre planifié dont l'heure n'est pas venue n'est pas jugé à sa réception, mais à son heure (Rejuger).
	enAttente := planifie && !execution && heure < *o.NotBefore
	minPolitique, refusPolitique := 0, error(nil)
	var franchi *politique.Franchi
	switch {
	case urgence:
		// Lot L : la section emergency de SA politique doit prévoir cet ordre ; chaque règle qui le refuserait doit être
		// franchissable ; elle fixe les gestionnaires distincts exigés (et lesquels).
		f, err := v.regles.ExigerUrgence(o.Env, o.Action, o.Emergency.NotBefore-o.IssuedAt, o.ExpiresAt-o.Emergency.NotBefore, t)
		if err != nil {
			refusPolitique = err
		} else {
			franchi, minPolitique = &f, f.Signers
		}
	case enAttente:
	case proc != nil:
		for i, e := range proc.Steps {
			m, err := v.regles.Exiger(o.Env, e.Action, t)
			if err != nil && refusPolitique == nil {
				refusPolitique = fmt.Errorf("%w (étape %d/%d, %s : aucune étape n'a été exécutée)", err, i+1, len(proc.Steps), e.Action)
			}
			minPolitique = max(minPolitique, m)
		}
	default:
		minPolitique, refusPolitique = v.regles.Exiger(o.Env, o.Action, t)
	}
	parPolitique := minPolitique > membresRequis
	membresRequis = max(membresRequis, minPolitique)
	requis = max(requis, membresRequis)
	if len(env.Approvals) > approbationsMax {
		return nil, echec(ErrSignatures, "trop d'approbations")
	}
	defi := Defi(octets)
	gouvernance := manifeste.Gouvernance(o.Action)
	signataires := make([]string, 0, len(env.Approvals))
	membres := map[string]bool{}
	for _, a := range env.Approvals {
		for _, s := range signataires {
			if s == a.CredentialID {
				return nil, echec(ErrSignatures, "la même passkey ne compte qu'une fois")
			}
		}
		cle, ok := v.confiance.Trouver(a.CredentialID)
		if !ok {
			return nil, echec(ErrSignatures, "%v", confiance.ErrInconnue)
		}
		// Lot E : une passkey créée sur un domaine personnalisé n'est vérifiée que contre la politique de
		// CE domaine, ajoutée par un ordre signé (core.rp.add) ; les autres, contre la politique épinglée.
		pol, err := v.confiance.PolitiqueDe(cle, v.politique)
		if err != nil {
			return nil, echec(ErrSignatures, "%s : %v", cle.Label, err)
		}
		if err := webauthn.Verifier(a, cle, defi, pol); err != nil {
			return nil, echec(ErrSignatures, "%s : %v", cle.Label, err)
		}
		// Lot L : un ordre d'urgence ne se signe que par des gestionnaires (propriétaire, ou membre qui signe partout),
		// comme la confiance de l'agent ; et, si la politique les nomme, par ceux-là seulement.
		if err := v.confiance.PeutSigner(cle, o.Env, gouvernance || urgence, v.manifeste.Environments); err != nil {
			if urgence {
				return nil, echec(ErrSignatures, "%v ; un ordre d'urgence se signe par des gestionnaires", err)
			}
			return nil, echec(ErrSignatures, "%v", err)
		}
		if franchi != nil && len(franchi.Members) > 0 {
			qui := cle.Member
			if qui == "" {
				qui = politique.Proprietaire
			}
			if !slicesContient(franchi.Members, qui) {
				return nil, echec(ErrSignatures, "« %s » n'est pas autorisé à signer en urgence par la politique de l'agent", cle.Label)
			}
		}
		signataires = append(signataires, a.CredentialID)
		membres[cle.Member] = true
	}
	if len(signataires) < requis && urgence && franchi != nil {
		return nil, echec(ErrSignatures, "%d gestionnaires distincts requis pour un ordre d'urgence, %d", membresRequis, len(membres))
	}
	if len(signataires) < requis {
		return nil, echec(ErrSignatures, "%d passkey(s) distincte(s) requise(s), %d fournie(s)", requis, len(signataires))
	}
	if len(membres) < membresRequis {
		if urgence {
			return nil, echec(ErrSignatures, "%d gestionnaires distincts requis pour un ordre d'urgence, %d", membresRequis, len(membres))
		}
		if parPolitique {
			return nil, echec(ErrSignatures, "%d membres distincts requis par la politique de l'agent pour %s en %s, %d", membresRequis, o.Action, o.Env, len(membres))
		}
		return nil, echec(ErrSignatures, "%d membres distincts requis, %d", membresRequis, len(membres))
	}

	// 4 bis. Lot J : les étapes signées sont exactement celles de la procédure de l'agent.
	var etapes []EtapeAcceptee
	if proc != nil {
		if etapes, err = v.etapes(o, proc, differe); err != nil {
			return nil, err
		}
	}

	// 5. Espace résilié (lot D) : un ordre authentique est refusé quand même, sauf la réouverture.
	if err := v.espace.Admet(o.Action, o.IssuedAt); err != nil {
		return nil, err
	}
	// 5 bis. Politique (lot I) : gel, hors des plages, action interdite. Lot L : urgence non prévue ou règle non
	// franchissable.
	if refusPolitique != nil {
		return nil, refusPolitique
	}
	if confiance.Retrait(o.Action) {
		// D75 (révisée le 2026-11-17) : un retrait de la liste de confiance se signe par min(2, passkeys de gouvernance
		// restantes), jamais par une passkey qu'il retire. L'agent l'impose lui-même : une passkey de gouvernance volée
		// ne peut plus, seule, retirer les autres. Jugé après la politique (qui refuse toute gouvernance en urgence), avant
		// l'anti-rejeu : un retrait trop peu signé n'est pas un ordre authentique.
		if err := v.confiance.ControlerSignaturesRetrait(o.Action, valeurs, signataires, v.manifeste.Environments); err != nil {
			return nil, echec(ErrSignatures, "%v", err)
		}
	}
	// 5 ter. Lot L : opposition signée pendant la carence (elle vise cet ordre, dans cet environnement).
	if urgence {
		v.opposition.Purger(maintenant)
		if op, oppose, err := v.opposition.Opposee(o.ID, o.Env); err != nil {
			return nil, echec(ErrUrgence, "%v", err)
		} else if oppose {
			return nil, echec(ErrUrgence, "opposition signée le %s (ordre %s)", time.Unix(op.SetAt, 0).UTC().Format("2006-01-02 15:04:05 UTC"), op.SetByOrder)
		}
	}

	acc := &Accepte{Ordre: o, Action: action, Valeurs: valeurs, Signataires: signataires, Via: v.via, Membres: len(membres),
		Procedure: proc, Etapes: etapes, Planifie: enAttente, Brut: brut, Urgence: franchi}
	if execution {
		// Lot J : inscrit au registre (sur le disque) dès sa réception ; il ne s'exécute qu'une fois.
		return acc, nil
	}

	// 6. Anti-rejeu (après les signatures : on ne mémorise que des ordres authentiques). Lot G : d'abord le
	// registre écrit (partagé entre processus, survit au redémarrage), puis la mémoire.
	v.mu.Lock()
	defer v.mu.Unlock()
	for id, exp := range v.vus {
		if exp <= maintenant {
			delete(v.vus, id)
		}
	}
	if _, deja := v.vus[o.ID]; deja {
		return nil, ErrRejeu
	}
	if v.registre != nil {
		h := sha256.Sum256(octets)
		if err := v.registre.Retenir(Vu{ID: o.ID, ExpiresAt: o.ExpiresAt, SHA256: hex.EncodeToString(h[:]), Via: v.via, At: maintenant}, maintenant); err != nil {
			if errors.Is(err, ErrRejeu) {
				return nil, err
			}
			return nil, echec(ErrRejeu, "%v ; ordre refusé par prudence", err)
		}
	}
	v.vus[o.ID] = o.ExpiresAt
	if urgence {
		// Lot L : une opposition inscrite pendant la vérification (deux processus) l'emporte encore.
		if _, oppose, err := v.opposition.Opposee(o.ID, o.Env); err != nil || oppose {
			return nil, echec(ErrUrgence, "opposition signée pendant la vérification")
		}
	}

	return acc, nil
}

func slicesContient(l []string, x string) bool {
	for _, y := range l {
		if y == x {
			return true
		}
	}
	return false
}

// Registre : le registre des ordres vus (lot L : une opposition n'est plus possible après la réception de l'ordre visé).
func (v *Verificateur) Registre() *Registre { return v.registre }

// etapes (lot J) : les étapes signées doivent être EXACTEMENT celles de la procédure que l'agent lit dans son
// manifeste (même empreinte, même nombre, même ordre, mêmes actions, mêmes paramètres fixés) ; les paramètres
// choisis à la préparation sont validés comme ceux d'un ordre seul.
func (v *Verificateur) etapes(o Ordre, proc *manifeste.Procedure, differe bool) ([]EtapeAcceptee, error) {
	if e := proc.Empreinte(); e != fmt.Sprint(o.Params["procedure_sha256"]) {
		return nil, echec(ErrProcedure, "l'empreinte signée n'est pas celle de la procédure %q de cet agent (kantama.yaml modifié depuis la préparation ?)", proc.ID)
	}
	if len(o.Steps) != len(proc.Steps) {
		return nil, echec(ErrProcedure, "%d étape(s) signée(s), %d déclarée(s) dans la procédure %q", len(o.Steps), len(proc.Steps), proc.ID)
	}
	sortie := make([]EtapeAcceptee, len(o.Steps))
	for i, e := range o.Steps {
		decl := proc.Steps[i]
		if e.Action != decl.Action {
			return nil, echec(ErrProcedure, "étape %d : %s signée, %s déclarée", i+1, e.Action, decl.Action)
		}
		a := v.catalogue[e.Action]
		if a == nil || !a.DisponibleEn(o.Env) || manifeste.InterditeEnProcedure(a) != "" {
			return nil, echec(ErrHorsCatalogue, "étape %d : action %q", i+1, e.Action)
		}
		if differe {
			if err := manifeste.Differable(a); err != nil {
				return nil, echec(ErrDiffere, "étape %d : %v", i+1, err)
			}
		}
		vals, err := a.ValiderParams(e.Params)
		if err != nil {
			return nil, fmt.Errorf("étape %d (%s) : %w", i+1, e.Action, err)
		}
		for nom, fixe := range decl.Fixes() {
			if vals[nom] != fixe {
				return nil, echec(ErrProcedure, "étape %d (%s) : %s vaut %q dans la procédure, pas %q", i+1, e.Action, nom, fixe, vals[nom])
			}
		}
		sortie[i] = EtapeAcceptee{Action: a, Params: e.Params, Valeurs: vals}
	}
	return sortie, nil
}

// DecoderStrict : champs inconnus refusés, clés en double refusées, nombres
// exacts, rien après l'objet.
func DecoderStrict(data []byte, cible any) error {
	if err := sansDoublons(data); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	dec.UseNumber()
	if err := dec.Decode(cible); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("données après l'objet")
	}
	return nil
}

// sansDoublons refuse un JSON dont un objet répète une clé : deux lecteurs
// (l'écran de confiance et l'agent) ne doivent jamais pouvoir lire deux ordres
// différents dans les mêmes octets.
func sansDoublons(data []byte) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	var parcourir func() error
	parcourir = func() error {
		t, err := dec.Token()
		if err != nil {
			return err
		}
		d, ok := t.(json.Delim)
		if !ok {
			return nil
		}
		switch d {
		case '{':
			vues := map[string]bool{}
			for dec.More() {
				k, err := dec.Token()
				if err != nil {
					return err
				}
				cle := k.(string)
				if vues[cle] {
					return fmt.Errorf("clé %q en double", cle)
				}
				vues[cle] = true
				if err := parcourir(); err != nil {
					return err
				}
			}
			_, err = dec.Token()
			return err
		case '[':
			for dec.More() {
				if err := parcourir(); err != nil {
					return err
				}
			}
			_, err = dec.Token()
			return err
		}
		return nil
	}
	return parcourir()
}
