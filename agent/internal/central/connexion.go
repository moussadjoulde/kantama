package central

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"kantama/agent/internal/horsligne"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
)

// Codes de fermeture définitifs : inutile de se reconnecter.
const (
	FermeturePreuve   websocket.StatusCode = 4401 // preuve invalide
	FermetureInterdit websocket.StatusCode = 4403 // agent non approuvé ou révoqué
	FermetureDoublon  websocket.StatusCode = 4409 // une autre connexion du même agent a pris la place
)

// ErrDefinitif : le central a fermé la connexion pour une raison qui ne se règle
// pas en réessayant.
var ErrDefinitif = errors.New("connexion refusée par le central")

// Verifieur vérifie une enveloppe d'ordre (ordre.Verificateur en production).
type Verifieur interface {
	Verifier(brut []byte) (*ordre.Accepte, error)
}

// OptionsConnexion de Connecter.
type OptionsConnexion struct {
	Etat       *Etat
	Identite   *identite.Identite
	Version    string
	Verifieur  Verifieur
	Inventaire func(ctx context.Context) ([]Service, ResumeManifeste)
	Accepte    func(*ordre.Accepte) // appelé pour chaque ordre accepté (exécution : lot 3 déploiement, lot 4 métier)
	// Reserver (facultatif) : après la vérification, avant le reçu. Une erreur refuse l'ordre
	// (ex. : la même action tourne déjà dans cet environnement). Liberer rend la place si le reçu
	// n'a pas pu partir.
	Reserver func(*ordre.Accepte) error
	Liberer  func(*ordre.Accepte)
	// Deploiements : état des services déployables (lot 3), joint à l'inventaire. `rafraichir`
	// met d'abord les dépôts Git à jour.
	Deploiements func(ctx context.Context, rafraichir bool) any
	// Previsualisations : branches disponibles et prévisualisations en ligne (lot 3b), lues après
	// Deploiements (qui a mis les dépôts à jour).
	Previsualisations func(ctx context.Context) any
	// Source (déploiement compose) : arbre, derniers commits de la branche déclarée, historique des déploiements.
	// `rafraichir` : `git fetch` d'abord (bouton « Actualiser »).
	Source func(ctx context.Context, rafraichir bool) any
	// Variables (lot 5) : état des fichiers de variables (noms, versions, révisions ; aucune valeur).
	Variables func() any
	// Decouverte (étape 3) : services Docker observés non déclarés et kantama.yaml proposé (aucune valeur de variable).
	Decouverte func() any
	// InventaireDemande : un signal ici renvoie l'inventaire par la file d'envoi (ex. la découverte, lue en arrière-plan
	// après l'inventaire de connexion, vient d'aboutir ou de changer). Canal à tampon : un signal en attente suffit.
	InventaireDemande <-chan struct{}
	// SecureCode (lot 1) : état de l'analyse de sécurité (inventaire « security_scan ») et demande d'une analyse
	// (message « security_scan » du central, lecture seule, non signé : l'agent n'analyse que si kantama.yaml le déclare).
	SecuriteEtat     func() any
	AnalyserSecurite func()
	// Assistant de diagnostic (lot 1) : état (inventaire « assistant ») et réponse à une demande « diagnostic_request »
	// (non signée : l'assistant ne fait que lire et expliquer ; il n'exécute rien). Le résultat part par la file d'envoi.
	AssistantEtat func() any
	Diagnostiquer func(ctx context.Context, demande json.RawMessage) map[string]any
	// Sauvegardes (lot 5) : sauvegardes déclarées, copies gardées, derniers essais (métadonnées).
	Sauvegardes func() any
	// Connecteurs (lot 6) : dernier état lu de chaque plateforme (jamais un jeton). Rafraichir (facultatif)
	// relit les plateformes sur demande du central (bouton « Actualiser ») avant le nouvel inventaire.
	Connecteurs func() any
	Rafraichir  func(ctx context.Context)
	// CleChiffrement (lot 5) : annonce de la clé publique de chiffrement, signée par l'identité de
	// l'agent ; envoyée à chaque connexion, avant l'inventaire.
	CleChiffrement          []byte
	CleChiffrementSignature []byte
	Boite                   *Boite // messages des exécutions (déroulé, résultats signés)
	// Topologie (écrans fidèles) : carte du projet (machine, fichiers compose, conteneurs), dans l'inventaire.
	Topologie func(ctx context.Context) any
	// EtatProjet (écrans fidèles) : pause ou retrait du projet sur cet agent, dans l'inventaire.
	EtatProjet func() any
	// EtatEspace (lot D) : espace résilié sur cet agent (core.space.close), dans l'inventaire « space_state ».
	EtatEspace func() any
	// Confiance (équipe, lot B) : ce que la liste de confiance contient (identifiants tronqués, membres et
	// leurs environnements), dans l'inventaire. Informatif : le central ne peut pas la modifier.
	Confiance func() any
	// Politique (lot I) : la politique de l'agent (gels, plages, règles, empreinte, heure de jugement), dans
	// l'inventaire « policy ». Sa présence dit au central que cet agent applique les politiques.
	Politique func() any
	// Procedures, Planifies (lot J) : procédures déclarées (avec leur empreinte) et file des ordres planifiés, dans
	// l'inventaire « procedures » et « schedule ». Leur présence dit au central que cet agent les connaît.
	Procedures func() any
	Planifies  func() any
	// Derive, Images (lot K) : surveillance de la dérive (référence, dérives ouvertes, attestation signée du dernier
	// passage) et inventaire des images, dans l'inventaire « drift » et « images ». VerifierDerive : un passage à la
	// demande du central (« drift_check », lecture seule, sans signature nécessaire).
	Derive         func() any
	Images         func() any
	VerifierDerive func()
	// VerifierFumee : relance les tests de fumée (source.smoke) à la demande du central (« smoke_check », lecture
	// seule, sans signature) ; le rapport repart par la file d'envoi (« smoke_report »). nil : pas de tests déclarés.
	VerifierFumee func(ctx context.Context) map[string]any
	// FumeeEtat : les vérifications déclarées, dans l'inventaire (« smoke ») ; sa présence dit au central qu'il
	// peut demander « smoke_check ».
	FumeeEtat func() any
	// Journaux (écrans fidèles) : répond à une demande « logs_request » du central (lecture seule,
	// lignes masquées par l'agent avant l'envoi).
	Journaux func(ctx context.Context, demande json.RawMessage) map[string]any
	// Lot N2 : recherche Loki à la demande (« loki_request », flux déclaré, lignes masquées) et relecture des sources
	// de suivi (« observability_refresh »). Lecture seule, sans signature.
	ChercherLoki func(ctx context.Context, demande json.RawMessage) map[string]any
	// LireSQL (lot N6) : console de base de données en lecture seule (« sql_request »), réponse masquée par l'agent.
	LireSQL func(ctx context.Context, demande json.RawMessage) map[string]any
	// Bases (lot N6) : bases déclarées (sans aucun secret), dans l'inventaire (« databases »).
	Bases func() any
	// Fichiers (lot N8) : fichiers de configuration déclarés (taille, empreinte, date ; jamais le contenu), dans l'inventaire
	// (« config_files ») ; LireFichier : lecture à la demande (« config_request »), contenu masqué par l'agent.
	Fichiers    func() any
	LireFichier func(ctx context.Context, demande json.RawMessage) map[string]any
	// Securite (lot N9) : relevé de la sécurité de l'hôte (message « host_security », non signé), refait sur « Actualiser ».
	Securite func() map[string]any
	// DNS (lot N10) : relevé des enregistrements DNS attendus (message « dns_report », non signé), refait sur « Actualiser ».
	DNS func(ctx context.Context) map[string]any
	// Interrupteurs (lot N3) : état de chaque interrupteur déclaré, dans l'inventaire (« switches »).
	Interrupteurs   func(ctx context.Context) any
	ActualiserSuivi func(ctx context.Context)
	Sortie          io.Writer
	Maintenant      func() time.Time // nil → time.Now
	AttenteMax      time.Duration    // 0 → 30 s
	// HorsLigne (lot G) : rapports signés des ordres appliqués par fichier (`kantama agent appliquer`),
	// remontés à chaque connexion puis à chaque battement, effacés à l'accusé de réception du central.
	HorsLigne *horsligne.Boite
	// Via (lot G) : origine des ordres que traite Traiter (ordre.ViaConnexion par défaut).
	Via string
}

// Recu : les octets signés renvoyés au central pour chaque ordre.
type Recu struct {
	V           int    `json:"v"`
	OrderID     string `json:"order_id"`
	OrderSHA256 string `json:"order_sha256"`
	Agent       string `json:"agent"`
	Status      string `json:"status"` // accepted, refused ; lot J : scheduled (gardé, exécuté à son heure signée)
	Reason      string `json:"reason,omitempty"`
	At          int64  `json:"at"`
	// Via (lot G) : « file » pour un ordre remis par fichier (`kantama agent appliquer`), absent sinon.
	// Signé par l'agent : le central ne peut ni l'ajouter ni le retirer.
	Via string `json:"via,omitempty"`
	// Emergency (lot L) : ordre d'urgence accepté, et les règles de la politique qu'il franchit.
	Emergency *MarqueUrgence `json:"emergency,omitempty"`
}

type message struct {
	Type      string          `json:"type"`
	Nonce     string          `json:"nonce,omitempty"`
	Heartbeat int             `json:"heartbeat,omitempty"`
	Envelope  json.RawMessage `json:"envelope,omitempty"`
	// Attachment (lot 5) : base64url du lot de variables chiffré d'un ordre core.secrets.apply,
	// hors de l'enveloppe (décodée strictement) ; l'ordre signé en porte l'empreinte.
	Attachment string `json:"attachment,omitempty"`
	// Request (écrans fidèles) : demande de journaux (« logs_request »).
	Request json.RawMessage `json:"request,omitempty"`
	// OrderID, ReceiptSHA256 (lot G) : accusé de réception d'un rapport hors ligne (« offline_ack »).
	OrderID       string `json:"order_id,omitempty"`
	ReceiptSHA256 string `json:"receipt_sha256,omitempty"`
	// Queue (lot H, « ready ») : le central accuse réception des éléments de la file d'envoi (1) ; absent :
	// central plus ancien. E, N (« queue_ack ») : époque de la file et rang du dernier élément traité.
	Queue int    `json:"queue,omitempty"`
	E     string `json:"e,omitempty"`
	N     int64  `json:"n,omitempty"`
}

// Connecter maintient la connexion sortante jusqu'à l'annulation de ctx, en se
// reconnectant avec une attente exponentielle plafonnée. Renvoie une erreur
// enveloppant ErrDefinitif si le central refuse l'agent.
func Connecter(ctx context.Context, o OptionsConnexion) error {
	if o.Maintenant == nil {
		o.Maintenant = time.Now
	}
	if o.AttenteMax == 0 {
		o.AttenteMax = 30 * time.Second
	}
	attente := time.Second
	for {
		pret, err := session(ctx, o)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, ErrDefinitif) {
			return err
		}
		if pret {
			attente = time.Second
		}
		o.dire("Connexion perdue (%v) ; nouvel essai dans %s.\n", err, attente)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(attente):
		}
		attente *= 2
		if attente > o.AttenteMax {
			attente = o.AttenteMax
		}
	}
}

func (o OptionsConnexion) dire(format string, a ...any) {
	if o.Sortie != nil {
		fmt.Fprintf(o.Sortie, format, a...)
	}
}

// URLConnexion convertit l'URL du central en URL WebSocket.
func URLConnexion(central string) string {
	u := normaliser(central)
	switch {
	case strings.HasPrefix(u, "https://"):
		u = "wss://" + strings.TrimPrefix(u, "https://")
	case strings.HasPrefix(u, "http://"):
		u = "ws://" + strings.TrimPrefix(u, "http://")
	}
	return u + "/v1/agents/connexion"
}

// session : une connexion, de la poignée de main à la coupure. `pret` indique
// que l'authentification a abouti (pour remettre l'attente à zéro).
// Reconnait vérifie qu'un central (nouvelle adresse) reconnaît cet agent : défi signé par l'identité de l'agent,
// réponse « ready ». Sert à changer l'adresse du central (changement de domaine principal) sans ré-enrôlement :
// une adresse qui mène ailleurs (autre central, faute de frappe) ne connaît pas l'agent et est refusée.
// La connexion d'essai est refermée aussitôt ; le central l'accepte comme une reconnexion ordinaire.
func Reconnait(ctx context.Context, url string, id *identite.Identite, agentID, version string) error {
	ctx, annuler := context.WithTimeout(ctx, 30*time.Second)
	defer annuler()
	c, _, err := websocket.Dial(ctx, URLConnexion(url), nil)
	if err != nil {
		return err
	}
	defer c.CloseNow()
	var defi message
	if err := lire(ctx, c, &defi); err != nil {
		return err
	}
	nonce, err := webauthn.Decoder64(defi.Nonce)
	if defi.Type != "challenge" || err != nil || len(nonce) < 16 {
		return errors.New("défi de connexion invalide")
	}
	sig := id.SignerDomaine(identite.DomaineConnexion, nonce)
	if err := ecrire(ctx, c, map[string]any{"type": "auth", "agent_id": agentID, "signature": webauthn.Encoder64(sig), "version": version}); err != nil {
		return err
	}
	var pret message
	if err := lire(ctx, c, &pret); err != nil {
		return fmt.Errorf("ce central ne reconnaît pas l'agent %s : %w", agentID, err)
	}
	if pret.Type != "ready" {
		return fmt.Errorf("réponse inattendue : %q", pret.Type)
	}
	c.Close(websocket.StatusNormalClosure, "vérification terminée")
	return nil
}

func session(ctx context.Context, o OptionsConnexion) (pret bool, err error) {
	ctx, annuler := context.WithCancel(ctx)
	defer annuler()
	c, _, err := websocket.Dial(ctx, URLConnexion(o.Etat.Central), nil)
	if err != nil {
		return false, err
	}
	defer c.CloseNow()
	c.SetReadLimit(256 << 10)
	definitif := func(err error) error {
		switch websocket.CloseStatus(err) {
		case FermeturePreuve, FermetureInterdit, FermetureDoublon:
			return fmt.Errorf("%w (code %d) : %v", ErrDefinitif, websocket.CloseStatus(err), err)
		}
		return err
	}

	// 1. Défi → preuve signée.
	var defi message
	if err := lire(ctx, c, &defi); err != nil {
		return false, definitif(err)
	}
	nonce, err := webauthn.Decoder64(defi.Nonce)
	if defi.Type != "challenge" || err != nil || len(nonce) < 16 {
		return false, errors.New("défi de connexion invalide")
	}
	sig := o.Identite.SignerDomaine(identite.DomaineConnexion, nonce)
	if err := ecrire(ctx, c, map[string]any{"type": "auth", "agent_id": o.Etat.AgentID, "signature": webauthn.Encoder64(sig), "version": o.Version}); err != nil {
		return false, err
	}
	var pretMsg message
	if err := lire(ctx, c, &pretMsg); err != nil {
		return false, definitif(err)
	}
	if pretMsg.Type != "ready" {
		return false, fmt.Errorf("réponse inattendue : %q", pretMsg.Type)
	}
	battement := time.Duration(pretMsg.Heartbeat) * time.Second
	if battement <= 0 {
		battement = 15 * time.Second
	}
	o.dire("Connecté au central (%s), battement toutes les %s.\n", o.Etat.Central, battement)

	// 2. Clé de chiffrement (lot 5), puis inventaire à la connexion.
	if len(o.CleChiffrement) > 0 {
		if err := ecrire(ctx, c, map[string]any{"type": "key", "key": webauthn.Encoder64(o.CleChiffrement), "signature": webauthn.Encoder64(o.CleChiffrementSignature)}); err != nil {
			return true, err
		}
	}
	// Lot G : ce qui a été appliqué par fichier pendant la coupure remonte AVANT l'inventaire (qui peut
	// prendre plusieurs secondes) : le central l'inscrit avant de rejouer ses ordres en attente.
	envoyes := map[string]bool{}
	remonter := func() error {
		if o.HorsLigne == nil {
			return nil
		}
		for _, r := range o.HorsLigne.Lister() {
			if envoyes[r.OrderID+r.Receipt] {
				continue
			}
			if err := ecrire(ctx, c, map[string]any{"type": "offline", "report": r}); err != nil {
				return err
			}
			envoyes[r.OrderID+r.Receipt] = true
			o.dire("Rapport hors ligne de l'ordre %s remonté au central.\n", r.OrderID)
		}
		return nil
	}
	if err := remonter(); err != nil {
		return true, err
	}
	if o.Inventaire != nil {
		if err := ecrire(ctx, c, o.MessageInventaire(ctx, true)); err != nil {
			return true, err
		}
	}

	// 2 bis. File d'envoi : ce qui attend depuis la coupure (relu du disque après un redémarrage), dans l'ordre,
	// puis au fil de l'eau. Lot H : effacé à l'accusé du central s'il en donne (`queue` dans « ready »).
	if o.Boite != nil {
		o.Boite.Session(pretMsg.Queue >= 1)
		if e := o.Boite.Etat(); e.Attente > 0 {
			o.dire("File d'envoi : %d élément(s) en attente (dont %d signé(s)), remis au central.\n", e.Attente, e.Signes)
		}
		envoyer := func(ctx context.Context, v any) error { return ecrire(ctx, c, v) }
		go func() {
			for {
				if o.Boite.vider(ctx, envoyer) != nil {
					annuler()
					return
				}
				select {
				case <-ctx.Done():
					return
				case <-o.Boite.signal:
				}
			}
		}()
		if o.InventaireDemande != nil && o.Inventaire != nil {
			go func() {
				for {
					select {
					case <-ctx.Done():
						return
					case <-o.InventaireDemande:
						o.Boite.Poster(o.MessageInventaire(ctx, false))
					}
				}
			}()
		}
	}

	// 3. Battements.
	var mu sync.Mutex
	go func() {
		t := time.NewTicker(battement)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				hb := map[string]any{"type": "heartbeat", "at": o.Maintenant().Unix()}
				if o.Boite != nil {
					hb["queue"] = o.Boite.Etat() // lot H : état de la file d'envoi, montré dans la console
				}
				if ecrire(ctx, c, hb) != nil {
					annuler()
					return
				}
				// Lot G : un fichier appliqué pendant que la connexion tient remonte au battement suivant.
				mu.Lock()
				err := remonter()
				mu.Unlock()
				if err != nil {
					annuler()
					return
				}
			}
		}
	}()

	// 4. Ordres → vérification → reçu signé.
	for {
		var m message
		if err := lire(ctx, c, &m); err != nil {
			return true, definitif(err)
		}
		if m.Type == "refresh" && o.Inventaire != nil && o.Boite != nil {
			// Demande du central (bouton « Actualiser ») : lecture seule, sans signature nécessaire.
			go func() {
				if o.Rafraichir != nil {
					o.Rafraichir(ctx)
				}
				if o.Securite != nil {
					o.Boite.Poster(o.Securite())
				}
				if o.DNS != nil {
					o.Boite.Poster(o.DNS(ctx))
				}
				o.Boite.Poster(o.MessageInventaire(ctx, true))
			}()
			continue
		}
		if m.Type == "logs_request" && o.Journaux != nil && o.Boite != nil {
			// Lecture seule, à la demande : ni ordre ni signature ; les lignes sont masquées ici.
			demande := m.Request
			go func() { o.Boite.Poster(o.Journaux(ctx, demande)) }()
			continue
		}
		if m.Type == "loki_request" && o.ChercherLoki != nil && o.Boite != nil {
			demande := m.Request
			go func() { o.Boite.Poster(o.ChercherLoki(ctx, demande)) }()
			continue
		}
		if m.Type == "sql_request" && o.LireSQL != nil && o.Boite != nil {
			demande := m.Request
			go func() { o.Boite.Poster(o.LireSQL(ctx, demande)) }()
			continue
		}
		if m.Type == "config_request" && o.LireFichier != nil && o.Boite != nil {
			demande := m.Request
			go func() { o.Boite.Poster(o.LireFichier(ctx, demande)) }()
			continue
		}
		if m.Type == "observability_refresh" && o.ActualiserSuivi != nil {
			go o.ActualiserSuivi(ctx)
			continue
		}
		if m.Type == "security_scan" && o.AnalyserSecurite != nil {
			o.AnalyserSecurite()
			continue
		}
		if m.Type == "diagnostic_request" && o.Diagnostiquer != nil && o.Boite != nil {
			// Assistant de diagnostic : lecture seule ; la réponse (jamais le contexte envoyé à Anthropic) repart par la file.
			demande := m.Request
			go func() { o.Boite.Poster(o.Diagnostiquer(ctx, demande)) }()
			continue
		}
		if m.Type == "drift_check" && o.VerifierDerive != nil {
			// Lot K : « Vérifier maintenant » : un passage de la dérive (lecture seule), puis un nouvel inventaire.
			o.VerifierDerive()
			continue
		}
		if m.Type == "smoke_check" && o.VerifierFumee != nil && o.Boite != nil {
			// « Relancer les vérifications » : lecture seule, hors de la boucle de lecture (les essais attendent).
			go func() {
				if rep := o.VerifierFumee(ctx); rep != nil {
					o.Boite.Poster(rep)
				}
			}()
			continue
		}
		if m.Type == "offline_ack" && o.HorsLigne != nil {
			// Lot G : le central a inscrit le rapport (ou l'a écarté après vérification) : il n'est plus renvoyé.
			o.HorsLigne.Retirer(m.OrderID, m.ReceiptSHA256)
			continue
		}
		if m.Type == "queue_ack" && o.Boite != nil {
			// Lot H : le central a traité ces éléments de la file (ou les a reconnus) : ils quittent le disque.
			o.Boite.Acquitter(m.E, m.N)
			continue
		}
		if m.Type != "order" {
			continue
		}
		recu, acc := o.Traiter(m.Envelope, m.Attachment)
		octets, _ := json.Marshal(recu)
		sig := o.Identite.SignerDomaine(identite.DomaineRecu, octets)
		if err := ecrire(ctx, c, map[string]any{"type": "receipt", "receipt": webauthn.Encoder64(octets), "signature": webauthn.Encoder64(sig)}); err != nil {
			if acc != nil && o.Liberer != nil {
				o.Liberer(acc)
			}
			return true, err
		}
		// L'exécution ne démarre qu'une fois le reçu parti : déroulé et résultat arrivent après lui.
		if acc != nil && o.Accepte != nil {
			o.Accepte(acc)
		}
	}
}

// MessageInventaire construit le message « inventory » (services, manifeste, déploiements).
func (o OptionsConnexion) MessageInventaire(ctx context.Context, rafraichir bool) map[string]any {
	services, resume := o.Inventaire(ctx)
	m := map[string]any{"type": "inventory", "services": services, "manifest": resume}
	if o.Variables != nil {
		m["variables"] = o.Variables()
	}
	if o.Decouverte != nil {
		if d := o.Decouverte(); d != nil {
			m["decouverte"] = d
		}
	}
	if o.SecuriteEtat != nil {
		m["security_scan"] = o.SecuriteEtat()
	}
	if o.AssistantEtat != nil {
		m["assistant"] = o.AssistantEtat()
	}
	if o.FumeeEtat != nil {
		m["smoke"] = o.FumeeEtat()
	}
	if o.Sauvegardes != nil {
		m["backups"] = o.Sauvegardes()
	}
	if o.Connecteurs != nil {
		m["connectors"] = o.Connecteurs()
	}
	if o.Topologie != nil {
		m["topology"] = o.Topologie(ctx)
	}
	if o.Interrupteurs != nil {
		m["switches"] = o.Interrupteurs(ctx)
	}
	if o.Bases != nil {
		m["databases"] = o.Bases()
	}
	if o.Fichiers != nil {
		m["config_files"] = o.Fichiers()
	}
	if o.EtatProjet != nil {
		m["project_state"] = o.EtatProjet()
	}
	if o.EtatEspace != nil {
		m["space_state"] = o.EtatEspace()
	}
	// Lot G : cet agent connaît les ordres en différé (deferred) et le transport par fichier.
	m["deferred_max"] = ordre.DureeDiffereMax
	if o.Confiance != nil {
		m["trust"] = o.Confiance()
	}
	if o.Politique != nil {
		m["policy"] = o.Politique()
	}
	if o.Procedures != nil {
		m["procedures"] = o.Procedures()
	}
	if o.Planifies != nil {
		m["schedule"] = o.Planifies()
	}
	if o.Derive != nil {
		m["drift"] = o.Derive()
	}
	if o.Images != nil {
		m["images"] = o.Images()
	}
	if o.Source != nil {
		ctx, annuler := context.WithTimeout(ctx, 60*time.Second)
		m["source"] = o.Source(ctx, rafraichir)
		annuler()
	}
	if o.Deploiements != nil {
		ctx, annuler := context.WithTimeout(ctx, 60*time.Second)
		defer annuler()
		m["deployments"] = o.Deploiements(ctx, rafraichir)
		if o.Previsualisations != nil {
			m["previews"] = o.Previsualisations(ctx)
		}
	}
	return m
}

// Traiter vérifie une enveloppe et construit le reçu correspondant ; renvoie aussi l'ordre
// accepté (nil sinon), à exécuter APRÈS l'envoi du reçu. Lot G : la même fonction sert à la connexion et à
// `kantama agent appliquer` (o.Via = ordre.ViaFichier, reçu « via: file »).
func (o OptionsConnexion) Traiter(env json.RawMessage, pieceJointe string) (Recu, *ordre.Accepte) {
	if o.Maintenant == nil {
		o.Maintenant = time.Now
	}
	r := Recu{V: 1, Agent: o.Identite.Empreinte(), At: o.Maintenant().Unix()}
	if o.Via == ordre.ViaFichier {
		r.Via = "file"
	}
	var brute struct {
		Order string `json:"order"`
	}
	if json.Unmarshal(env, &brute) == nil {
		if octets, err := webauthn.Decoder64(brute.Order); err == nil {
			h := sha256.Sum256(octets)
			r.OrderSHA256 = hex.EncodeToString(h[:])
			var id struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(octets, &id) == nil {
				r.OrderID = id.ID
			}
		}
	}
	acc, err := o.Verifieur.Verifier(env)
	if err != nil {
		r.Status, r.Reason = "refused", err.Error()
		o.dire("Ordre %s refusé : %v\n", r.OrderID, err)
		return r, nil
	}
	if pieceJointe != "" {
		if pj, err := webauthn.Decoder64(pieceJointe); err == nil {
			acc.PieceJointe = pj
		}
	}
	acc.SHA256 = r.OrderSHA256
	if o.Reserver != nil {
		if err := o.Reserver(acc); err != nil {
			r.Status, r.Reason = "refused", err.Error()
			o.dire("Ordre %s refusé : %v\n", r.OrderID, err)
			return r, nil
		}
	}
	r.Status = "accepted"
	r.Emergency = marqueUrgence(acc)
	if acc.Urgence != nil {
		o.dire("Ordre d'urgence %s accepté : %s en %s, règles franchies : %s\n", acc.Ordre.ID, acc.Ordre.Action, acc.Ordre.Env, strings.Join(acc.Urgence.Regles, ", "))
	}
	if acc.Planifie {
		// Lot J : vérifié, inscrit au registre et gardé sur le disque ; exécuté par l'agent à son heure signée.
		r.Status = "scheduled"
		o.dire("Ordre %s planifié : %s, à partir du %s\n", acc.Ordre.ID, acc.Ordre.Action, time.Unix(*acc.Ordre.NotBefore, 0).UTC().Format("2006-01-02 15:04:05 UTC"))
		return r, acc
	}
	o.dire("Ordre %s accepté : %s (%s)\n", acc.Ordre.ID, acc.Ordre.Action, strings.Join(acc.Signataires, ", "))
	return r, acc
}

func lire(ctx context.Context, c *websocket.Conn, cible any) error {
	_, data, err := c.Read(ctx)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, cible)
}

func ecrire(ctx context.Context, c *websocket.Conn, v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	ctx, annuler := context.WithTimeout(ctx, 10*time.Second)
	defer annuler()
	return c.Write(ctx, websocket.MessageText, data)
}
