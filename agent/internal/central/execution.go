package central

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/confiance"
	"kantama/agent/internal/connecteurs"
	"kantama/agent/internal/deploiement"
	"kantama/agent/internal/derive"
	"kantama/agent/internal/fichiers"
	"kantama/agent/internal/fumee"
	"kantama/agent/internal/garde"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/majagent"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/politique"
	"kantama/agent/internal/sauvegardes"
	"kantama/agent/internal/secrets"
	"kantama/agent/internal/sondes"
	"kantama/agent/internal/webauthn"
)

// ── Exécuteur ────────────────────────────────────────────────────────────────

// Resultat : les octets signés envoyés à la fin d'une exécution (domaine kantama/resultat/v1).
// Déploiement (lot 3) : commit, image. Action métier et redémarrage (lot 4) : cible, commande,
// code de sortie, durée, nombre de lignes et dernières lignes (masquées).
//
// Lot J : le résultat d'une procédure porte celui de CHAQUE étape (steps : même forme, sans les champs d'identité,
// avec « step ») ; celui d'un ordre planifié porte son heure signée (not_before). Une étape a pour statut
// succeeded, failed, refused (refusée à son départ : politique, place occupée) ou skipped (après un échec) ; un
// ordre planifié peut finir « cancelled » (annulé par un ordre signé avant son heure).
type Resultat struct {
	V           int      `json:"v,omitempty"`
	OrderID     string   `json:"order_id,omitempty"`
	OrderSHA256 string   `json:"order_sha256,omitempty"`
	Agent       string   `json:"agent,omitempty"`
	Step        int      `json:"step,omitempty"` // lot J : rang de l'étape (1…), dans « steps » seulement
	Action      string   `json:"action"`
	Status      string   `json:"status"` // succeeded, failed ; lot J : refused, skipped (étape), cancelled (planifié)
	Reason      string   `json:"reason,omitempty"`
	Commit      string   `json:"commit,omitempty"`
	Image       string   `json:"image,omitempty"`
	ImageID     string   `json:"image_id,omitempty"`
	Branch      string   `json:"branch,omitempty"`     // prévisualisations (lot 3b)
	Host        string   `json:"host,omitempty"`       // adresse de la prévisualisation
	ExpiresAt   int64    `json:"expires_at,omitempty"` // échéance de la prévisualisation
	Target      string   `json:"target,omitempty"`
	Command     []string `json:"command,omitempty"`
	ExitCode    *int     `json:"exit_code,omitempty"`
	DurationMs  *int64   `json:"duration_ms,omitempty"`
	Lines       *int     `json:"lines,omitempty"`
	Tail        []string `json:"tail,omitempty"`
	// Lot 5 (core.secrets.apply) : noms seulement, jamais une valeur.
	Service  string   `json:"service,omitempty"`
	Revision *int     `json:"revision,omitempty"` // révision du fichier après application
	Set      []string `json:"set,omitempty"`      // variables écrites (ajoutées ou remplacées)
	Unset    []string `json:"unset,omitempty"`    // variables retirées
	File     string   `json:"file,omitempty"`     // fichier de variables sur le serveur
	// Effect : « redeployed » (service app remis en ligne), « recreated » (service compose recréé),
	// « no_version_online » (rien en ligne : la prochaine mise en ligne lira les variables),
	// « restart_required » (le fichier compose ne cite pas encore le fichier de variables).
	Effect string `json:"effect,omitempty"`
	// Lot 5 (core.backup.run, core.backup.test) : métadonnées seulement (taille, empreinte du fichier
	// chiffré, durée, tables, essai) ; jamais un octet de la sauvegarde.
	Backup *sauvegardes.Bilan `json:"backup,omitempty"`
	// AgentUpdate : mise à jour du binaire de l'agent (core.agent.update).
	AgentUpdate *majagent.Bilan `json:"agent_update,omitempty"`
	// Lot 6 (core.<fournisseur>.*) : connecteur, cible et réponse du fournisseur ; jamais le jeton.
	Connector  *connecteurs.Bilan `json:"connector,omitempty"`
	StartedAt  int64              `json:"started_at"`
	FinishedAt int64              `json:"finished_at"`
	// Via (lot G) : « file » pour un ordre appliqué par fichier, hors ligne ; absent sinon.
	Via string `json:"via,omitempty"`
	// PolicySHA256 (lot I) : empreinte de politique.json après un ordre de gel ou de politique.
	PolicySHA256 string `json:"policy_sha256,omitempty"`
	// Lot J : procédure exécutée et résultat de chaque étape, dans l'ordre signé ; heure signée d'un ordre planifié.
	Procedure string     `json:"procedure,omitempty"`
	Steps     []Resultat `json:"steps,omitempty"`
	NotBefore int64      `json:"not_before,omitempty"`
	// Lot L : ordre d'urgence exécuté, et les règles de la politique qu'il a franchies (signé par l'agent).
	Emergency *MarqueUrgence `json:"emergency,omitempty"`
	// Déploiement compose (core.compose.deploy, core.compose.rollback) : arbre, commit, services, santé, gestes après
	// déploiement, jusqu'où il est allé.
	Compose *deploiement.BilanCompose `json:"compose,omitempty"`
	// Switch (lot N3) : interrupteur basculé, état voulu, relu avant et après.
	Switch *BilanInterrupteur `json:"switch,omitempty"`
	// Config (lot N8) : fichier de configuration modifié (empreintes avant, voulue, après ; test, rechargement, ancien remis).
	Config *fichiers.Bilan `json:"config,omitempty"`
}

// MarqueUrgence (lot L) : ce que le reçu et le résultat signés disent d'un ordre d'urgence : les règles franchies
// (freeze, windows, deny ; vide si aucune ne le bloquait au moment du jugement).
type MarqueUrgence struct {
	Bypassed []string `json:"bypassed"`
}

func marqueUrgence(acc *ordre.Accepte) *MarqueUrgence {
	if acc == nil || acc.Urgence == nil {
		return nil
	}
	return &MarqueUrgence{Bypassed: append([]string{}, acc.Urgence.Regles...)}
}

// Executeur exécute les ordres acceptés : déploiements (lot 3), actions métier et redémarrages
// (lot 4), ajout et retrait d'une passkey de la liste de confiance (core.trust.add, signé par deux
// appareils déjà de confiance ; core.trust.remove, jamais la dernière).
type Executeur struct {
	// MiseAJour : remplacement du binaire (core.agent.update) ; nil : non pris en charge.
	MiseAJour *majagent.MiseAJour
	// Relancer : relance le processus sur le nouveau binaire (défaut majagent.Relancer ; remplaçable en test).
	Relancer func(binaire string)
	Moteur   *deploiement.Moteur // nil : aucun service « app »
	// Pile (déploiement compose) : nil si le manifeste n'a pas de bloc source.
	Pile *deploiement.Pile
	// Fumee : lance les tests de fumée (source.smoke) ; nil : un lanceur par défaut (remplaçable en test).
	Fumee   *fumee.Lanceur
	Actions *actions.Executant // nil : actions métier non exécutées
	Coffre  *secrets.Coffre    // nil : variables non prises en charge (lot 5)
	// Sauvegardes (lot 5) : nil si le manifeste n'en déclare aucune.
	Sauvegardes *sauvegardes.Gestionnaire
	// Connecteurs (lot 6) : nil si le manifeste n'en déclare aucun.
	Connecteurs *connecteurs.Gestionnaire
	// Suivi (lot N2) : relit les sources de suivi tout de suite (après un nouveau jeton) ; nil sans bloc observability.
	Suivi func()
	// Interrupteurs (lot N3) : le manifeste qui déclare les interrupteurs (bloc switches) ; nil : core.switch.set non exécuté.
	Interrupteurs *manifeste.Manifeste
	// Fichiers (lot N8) : fichiers de configuration déclarés (bloc config_files) ; nil : core.config.apply non exécuté.
	Fichiers *fichiers.Gestionnaire
	// Projet et Garde (écrans fidèles, D83-D84) : pause/retrait du projet, historique des montants.
	Projet *garde.EtatProjet
	Garde  *garde.Historique
	// Espace (lot D) : résiliation de l'espace sur cet agent (core.space.close / reopen), la même que celle
	// du vérificateur. nil : core.space.* non exécutés.
	Espace   *garde.EtatEspace
	Identite *identite.Identite
	// Confiance : la liste de passkeys de l'agent (la même que celle du vérificateur) ; nil → core.trust.* non exécutés.
	Confiance *confiance.Liste
	// Envs : environnements du manifeste (lot B : la liste doit rester signable par quelqu'un qui signe partout).
	Envs []string
	// Politique (lot I) : la politique de l'agent (la même que celle du vérificateur) ; nil → core.freeze.* et
	// core.policy.* non exécutés. Catalogue : la liste fermée, contre laquelle une politique est contrôlée.
	Politique *politique.Etat
	Catalogue map[string]*manifeste.Action
	// RPPrincipal (lot E) : RP ID épinglé à l'enrôlement ; core.rp.add ne peut ni l'ajouter ni le retirer.
	RPPrincipal string
	// Planifies (lot J) : ordres planifiés gardés sur le disque jusqu'à leur heure ; nil : aucun ordre planifié
	// accepté (`appliquer`, essais). Rejuger : le vérificateur, qui revérifie un ordre planifié à son heure.
	Planifies *Planifies
	Rejuger   func(brut []byte, t time.Time) (*ordre.Accepte, error)
	// Sondes (lot J, core.probe.check) : les sondes de santé du manifeste, telles que l'agent les appelle.
	Sondes func() []sondes.Cible
	// Derive (lot K) : la surveillance de la dérive ; après chaque ordre exécuté, la référence des sujets que cet ordre
	// change légitimement est reprise ; core.drift.accept l'est avant le reçu. nil : dérive non surveillée.
	Derive *derive.Surveillant
	// Oppositions, Registre (lot L) : oppositions signées aux ordres d'urgence (core.emergency.veto) et registre des
	// ordres vus (une opposition arrive trop tard si l'ordre visé a déjà été reçu). nil : opposition non exécutée.
	Oppositions *ordre.Oppositions
	Registre    *ordre.Registre
	Boite       *Boite
	Sortie      io.Writer
	Maintenant  func() time.Time
	Delai       time.Duration // déploiements : 0 → 20 min (une action métier suit son run.timeout)
	Fin         func()        // appelé après chaque exécution (nouvel inventaire)

	enCours  sync.WaitGroup
	actifs   atomic.Int32 // lot K : exécutions en cours (la dérive ne regarde pas pendant ce temps)
	mu       sync.Mutex
	occupes  map[string]bool
	prepares map[string]*secrets.Prepare // lots déchiffrés entre le reçu et l'écriture (par ordre)
	annules  map[string]Planifie         // lot J : ordre planifié retiré avant le reçu de son annulation (par ordre d'annulation)
}

func (e *Executeur) maintenant() time.Time {
	if e.Maintenant != nil {
		return e.Maintenant()
	}
	return time.Now()
}

// Occupe (lot K) : une exécution est en cours (un passage de la dérive verrait un état transitoire).
func (e *Executeur) Occupe() bool { return e.actifs.Load() > 0 }

// Prend indique si l'action est exécutée par l'agent.
func (e *Executeur) Prend(action string) bool {
	switch {
	case action == "core.deploy" || action == "core.rollback" || action == "core.preview.deploy" || action == "core.preview.remove":
		return e.Moteur != nil
	case composeAction(action):
		return e.Pile != nil
	case action == "core.trust.remove" || action == "core.trust.add" || action == "core.member.set" || action == "core.member.remove" ||
		action == "core.rp.add" || action == "core.rp.remove":
		return e.Confiance != nil
	case strings.HasPrefix(action, "core.trust."):
		return false
	case action == "core.secrets.apply":
		return e.Coffre != nil
	case action == "core.backup.run" || action == "core.backup.test":
		return e.Sauvegardes != nil
	case connecteurs.FournisseurAction(action) != "":
		return e.Connecteurs != nil
	case strings.HasPrefix(action, "core.project."):
		return e.Projet != nil
	case action == garde.ActionFermeture || action == garde.ActionReouverture:
		return e.Espace != nil
	case strings.HasPrefix(action, politique.PrefixeGel) || strings.HasPrefix(action, politique.PrefixePolitiq):
		return e.Politique != nil
	case action == manifeste.ActionProcedure:
		return true // chaque étape est contrôlée avant le reçu (Reserver)
	case action == manifeste.ActionAnnulation:
		return e.Planifies != nil
	case action == manifeste.ActionOpposition:
		return e.Oppositions != nil
	case action == manifeste.ActionSonde:
		return e.Sondes != nil
	case action == manifeste.ActionInterrupteur:
		return e.Interrupteurs != nil
	case action == manifeste.ActionConfig:
		return e.Fichiers != nil
	case action == manifeste.ActionAccepterDerive:
		return e.Derive != nil
	case action == manifeste.ActionMiseAJour:
		return e.MiseAJour != nil
	}
	return e.Actions != nil // core.service.restart et actions déclarées
}

// cleOccupation : une seule exécution à la fois par (environnement, action) — par (environnement,
// service) pour un redémarrage. Les déploiements ont leur propre verrou (moteur), qui les fait attendre.
func cleOccupation(acc *ordre.Accepte) string {
	o := acc.Ordre
	switch o.Action {
	case "core.deploy", "core.rollback", "core.preview.deploy", "core.preview.remove", "core.backup.run", "core.backup.test":
		return "" // déploiements : verrou du moteur ; sauvegardes : celui du gestionnaire (partagé avec le planning)
	case "core.service.restart", "core.secrets.apply", manifeste.ActionSonde:
		return o.Env + "/" + o.Action + "/" + acc.Valeurs["service"]
	case manifeste.ActionArreter, manifeste.ActionDemarrer, manifeste.ActionEchelle, manifeste.ActionRecreer:
		return o.Env + "/core.service/" + acc.Valeurs["service"] // un geste à la fois par service (arrêt, démarrage, échelle)
	case manifeste.ActionComposeDeploy, manifeste.ActionComposeRollback:
		return o.Env + "/core.compose" // un déploiement compose à la fois, retour arrière compris
	case manifeste.ActionConfig:
		return o.Env + "/core.config/" + acc.Valeurs["file"] // un geste à la fois par fichier
	case manifeste.ActionMiseAJour:
		return manifeste.ActionMiseAJour // une seule mise à jour à la fois, tous environnements confondus
	}
	return o.Env + "/" + o.Action
}

// Reserver est appelé APRÈS la vérification et AVANT le reçu : si la même action tourne déjà dans
// cet environnement, l'ordre est refusé (reçu signé à l'appui) plutôt que mis en file. Un ordre
// signé ne doit pas s'exécuter plus tard que ce que son signataire a vu.
func (e *Executeur) Reserver(acc *ordre.Accepte) error {
	if a := acc.Ordre.Action; a == garde.ActionFermeture || a == garde.ActionReouverture {
		// Lot D : la fermeture (ou la réouverture) est écrite sur le disque AVANT le reçu « accepted » : aucun
		// ordre reçu juste après ne peut passer entre les deux. Ni la pause ni le retrait du projet ne
		// l'empêchent (fermer ne fait que retirer du pouvoir).
		if e.Espace == nil {
			return errors.New("cet agent ne gère pas la résiliation de l'espace")
		}
		if err := e.Espace.Admet(a, acc.Ordre.IssuedAt); err != nil {
			return err
		}
		return e.Espace.Appliquer(a, acc.Ordre.IssuedAt, acc.Ordre.ID, e.maintenant())
	}
	if acc.Ordre.Action == manifeste.ActionAnnulation {
		// Lot J : l'ordre planifié est retiré de la file AVANT le reçu « accepted » : il ne peut plus partir après. Annuler
		// ne fait que retirer du pouvoir : ni la pause du projet ni une place occupée ne l'empêchent.
		return e.annulerPlanifie(acc)
	}
	if acc.Ordre.Action == manifeste.ActionOpposition {
		// Lot L : l'opposition est écrite AVANT le reçu « accepted » : l'ordre d'urgence visé, s'il arrive ensuite, est
		// refusé. S'opposer ne fait que retirer du pouvoir : ni la pause du projet ni une place occupée ne l'empêchent.
		return e.opposer(acc)
	}
	if e.Projet != nil {
		if err := e.Projet.Admet(acc.Ordre.Action); err != nil {
			return err
		}
	}
	if acc.Ordre.Action == manifeste.ActionAccepterDerive {
		// Lot K : l'état observé devient la référence AVANT le reçu « accepted », s'il est exactement celui que l'ordre
		// désigne (empreinte par dérive) ; sinon refus, rien ne change. Rien n'est touché sur le serveur.
		if e.Derive == nil {
			return errors.New("cet agent ne surveille pas la dérive")
		}
		ctx, annuler := context.WithTimeout(context.Background(), time.Minute)
		defer annuler()
		return e.Derive.Accepter(ctx, strings.Split(acc.Valeurs["drifts"], ","), strings.Split(acc.Valeurs["observed"], ","), acc.Ordre.ID)
	}
	if acc.Ordre.Action == manifeste.ActionProcedure {
		// Lot J : une étape que cet agent ne sait pas exécuter fait refuser la procédure AVANT la première étape.
		for i, et := range acc.Etapes {
			if !e.Prend(et.Action.ID) {
				return fmt.Errorf("étape %d/%d : cet agent n'exécute pas %s ; aucune étape n'a été exécutée", i+1, len(acc.Etapes), et.Action.ID)
			}
		}
	}
	if acc.Planifie {
		// Lot J : ordre planifié dont l'heure n'est pas venue : gardé sur le disque (synchronisé) AVANT le reçu
		// « scheduled » ; rien n'est réservé ni exécuté maintenant.
		return e.garderPlanifie(acc)
	}
	if acc.Ordre.Action == "core.secrets.apply" && e.Coffre == nil {
		return errors.New("cet agent ne gère pas les variables")
	}
	if a := acc.Ordre.Action; strings.HasPrefix(a, politique.PrefixeGel) || strings.HasPrefix(a, politique.PrefixePolitiq) {
		// Lot I : la politique est écrite sur le disque AVANT le reçu « accepted » : aucun ordre reçu juste après
		// ne passe entre les deux. Refus (desserrer à une seule passkey, pièce jointe différente…) : rien n'est écrit.
		if e.Politique == nil {
			return errors.New("cet agent ne gère pas de politique")
		}
		err := e.appliquerPolitique(acc)
		if err == nil && e.Derive != nil {
			// Lot K : la politique écrite par un ordre signé est la nouvelle référence (avant même le reçu).
			e.Derive.Apres(context.Background(), acc.Ordre.Action, acc.Ordre.Env, acc.Valeurs, acc.Ordre.ID)
		}
		return err
	}
	if !e.Prend(acc.Ordre.Action) {
		return nil
	}
	if confiance.Retrait(acc.Ordre.Action) {
		// D75 (révisée le 2026-11-17) : les signatures sont rejugées contre la liste d'AUJOURD'HUI (un autre retrait
		// a pu passer depuis la vérification) ; trop peu de passkeys restantes : refusé avant le reçu.
		if err := e.Confiance.ControlerSignaturesRetrait(acc.Ordre.Action, acc.Valeurs, acc.Signataires, e.Envs); err != nil {
			return err
		}
	}
	if acc.Ordre.Action == "core.trust.remove" {
		// Refusé AVANT le reçu : passkey inconnue, la dernière (l'agent n'accepterait plus aucun ordre), ou
		// celle sans laquelle plus personne ne pourrait signer la confiance (lot B).
		if err := e.Confiance.ControlerRetrait(acc.Valeurs["credential_id"], e.Envs); err != nil {
			return err
		}
	}
	if acc.Ordre.Action == "core.member.set" {
		m := confiance.Membre{ID: acc.Valeurs["member"], Name: acc.Valeurs["name"], Sign: manifeste.EnvsSignes(acc.Valeurs["sign"])}
		if err := e.Confiance.ControlerMembre(m, e.Envs); err != nil {
			return err
		}
	}
	if acc.Ordre.Action == "core.member.remove" {
		if err := e.Confiance.ControlerRetraitMembre(acc.Valeurs["member"], e.Envs); err != nil {
			return err
		}
	}
	if acc.Ordre.Action == "core.trust.add" {
		if _, ok := e.Confiance.Trouver(acc.Valeurs["credential_id"]); ok {
			return confiance.ErrDouble
		}
		if rp := acc.Valeurs["rp_id"]; rp != "" {
			if _, err := e.Confiance.PolitiqueDe(webauthn.Cle{RPID: rp}, webauthn.Politique{}); err != nil {
				return err
			}
		}
	}
	if acc.Ordre.Action == "core.rp.add" {
		rp := confiance.RP{RPID: acc.Valeurs["rp_id"], Origins: manifeste.Origines(acc.Valeurs["origins"])}
		if err := e.Confiance.ControlerAjoutRP(rp, e.RPPrincipal); err != nil {
			return err
		}
	}
	if acc.Ordre.Action == "core.rp.remove" {
		if err := e.Confiance.ControlerRetraitRP(acc.Valeurs["rp_id"], e.Envs); err != nil {
			return err
		}
	}
	if connecteurs.FournisseurAction(acc.Ordre.Action) != "" {
		// Lot 6 : le connecteur se signe dans SON environnement, son jeton doit être là, un geste à la fois.
		return e.Connecteurs.Reserver(acc.Ordre.Action, acc.Ordre.Env, acc.Valeurs)
	}
	if acc.Ordre.Action == manifeste.ActionInterrupteur {
		// Lot N3 : interrupteur déclaré et disponible dans l'environnement de l'ordre.
		if err := e.reserverInterrupteur(acc, e.Interrupteurs); err != nil {
			return err
		}
	}
	if acc.Ordre.Action == manifeste.ActionConfig {
		// Lot N8 : fichier déclaré et modifiable, environnement, contenu joint conforme à l'empreinte signée, fichier actuel
		// identique au contenu lu par le signataire. Refus : reçu « refused », rien n'est écrit.
		if err := e.Fichiers.Controler(acc.Ordre.Env, acc.Valeurs, acc.PieceJointe); err != nil {
			return err
		}
	}
	if acc.Ordre.Action == "core.secrets.apply" && e.Coffre.Magasin.Manifeste != nil {
		// Lot 6 : le jeton d'un connecteur ne vit que dans l'environnement de ce connecteur.
		if c := e.Coffre.Magasin.Manifeste.ConnecteurNomme(acc.Valeurs["service"]); c != nil && c.Env != acc.Ordre.Env {
			return fmt.Errorf("le jeton du connecteur %s se règle en %s, pas en %s", c.Name, c.Env, acc.Ordre.Env)
		}
		// Lot N2 : de même pour le jeton d'une source de suivi.
		if o := e.Coffre.Magasin.Manifeste.SourceSuiviNommee(acc.Valeurs["service"]); o != nil && o.Env != acc.Ordre.Env {
			return fmt.Errorf("le jeton de la source de suivi %s se règle en %s, pas en %s", o.Name, o.Env, acc.Ordre.Env)
		}
		// Assistant de diagnostic : sa clé ne vit que dans l'environnement déclaré (assistant.env).
		if m := e.Coffre.Magasin.Manifeste; m.EstCibleAssistant(acc.Valeurs["service"]) && m.Assistant.Env != acc.Ordre.Env {
			return fmt.Errorf("la clé de l'assistant se règle en %s, pas en %s", m.Assistant.Env, acc.Ordre.Env)
		}
		// Copies hors site : la clé secrète du stockage ne vit que dans l'environnement de sa destination.
		if h := e.Coffre.Magasin.Manifeste.HorsSiteNomme(acc.Valeurs["service"]); h != nil && h.Env != acc.Ordre.Env {
			return fmt.Errorf("la clé du stockage hors site %s se règle en %s, pas en %s", h.Name, h.Env, acc.Ordre.Env)
		}
	}
	if a := acc.Ordre.Action; a == "core.backup.run" || a == "core.backup.test" {
		// Lot 5 : la sauvegarde se signe dans SON environnement ; une seule opération à la fois par
		// sauvegarde (le planning compris). Refus : reçu « refused », rien n'est lancé.
		b := e.Sauvegardes.Manifeste.SauvegardeNommee(acc.Valeurs["backup"])
		if b == nil {
			return fmt.Errorf("sauvegarde %q inconnue", acc.Valeurs["backup"])
		}
		if b.Env != acc.Ordre.Env {
			return fmt.Errorf("la sauvegarde %q se signe en %s, pas en %s", b.Name, b.Env, acc.Ordre.Env)
		}
		return e.Sauvegardes.Reserver(b.Name)
	}
	k := cleOccupation(acc)
	if k == "" {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.occupes == nil {
		e.occupes = map[string]bool{}
	}
	if e.occupes[k] {
		return fmt.Errorf("une exécution de %s est déjà en cours en %s", acc.Ordre.Action, acc.Ordre.Env)
	}
	e.occupes[k] = true
	if acc.Ordre.Action == "core.secrets.apply" {
		// Lot 5 : le lot est vérifié (empreinte signée, destinataire, clé, révision) et déchiffré
		// AVANT le reçu. Refusé : reçu « refused », rien n'est écrit.
		p, err := e.Coffre.Preparer(acc.PieceJointe, acc.Valeurs["batch"], acc.Ordre.Project, acc.Ordre.Env, acc.Valeurs["service"])
		if err != nil {
			delete(e.occupes, k)
			return err
		}
		if e.prepares == nil {
			e.prepares = map[string]*secrets.Prepare{}
		}
		e.prepares[acc.Ordre.ID] = p
	}
	return nil
}

// Liberer rend la place réservée (exécution finie, ou reçu qui n'a pas pu partir).
func (e *Executeur) Liberer(acc *ordre.Accepte) {
	if acc.Ordre.Action == manifeste.ActionAccepterDerive && e.Derive != nil {
		e.Derive.Abandonner(acc.Ordre.ID)
		return
	}
	if a := acc.Ordre.Action; (a == "core.backup.run" || a == "core.backup.test") && e.Sauvegardes != nil {
		e.Sauvegardes.Liberer(acc.Valeurs["backup"])
		return
	}
	if connecteurs.FournisseurAction(acc.Ordre.Action) != "" && e.Connecteurs != nil {
		e.Connecteurs.Liberer(acc.Valeurs)
		return
	}
	if k := cleOccupation(acc); k != "" {
		e.mu.Lock()
		delete(e.occupes, k)
		delete(e.prepares, acc.Ordre.ID) // valeurs en clair : gardées le moins longtemps possible
		e.mu.Unlock()
	}
}

// Lancer démarre l'exécution en arrière-plan (le reçu « accepted » est déjà parti).
func (e *Executeur) Lancer(acc *ordre.Accepte) {
	if acc.Planifie || !e.Prend(acc.Ordre.Action) {
		return
	}
	e.enCours.Add(1)
	go func() {
		defer e.enCours.Done()
		e.executer(acc)
		// La place est rendue AVANT le nouvel inventaire : il ne doit pas annoncer une opération en cours.
		e.Liberer(acc)
		if e.Fin != nil {
			e.Fin()
		}
	}()
}

// Attendre : fin de toutes les exécutions en cours (tests, arrêt propre).
func (e *Executeur) Attendre() { e.enCours.Wait() }

func (e *Executeur) executer(acc *ordre.Accepte) {
	e.actifs.Add(1)
	defer e.actifs.Add(-1)
	rapport := e.rapporteur(acc.Ordre.ID)
	var r Resultat
	if acc.Ordre.Action == manifeste.ActionProcedure {
		r = e.executerProcedure(acc, rapport)
	} else {
		r = e.executerUn(acc, rapport, "fin")
	}
	if e.Derive != nil {
		// Lot K : ce que l'ordre vient de changer (par l'agent) devient la référence de la dérive.
		ctx, annuler := context.WithTimeout(context.Background(), 2*time.Minute)
		if acc.Ordre.Action == manifeste.ActionProcedure {
			for i, et := range acc.Etapes {
				if composeAction(et.Action.ID) && (i >= len(r.Steps) || !r.Steps[i].Compose.Touche()) {
					continue // déploiement compose refusé avant de toucher à quoi que ce soit : la référence ne bouge pas
				}
				e.Derive.Apres(ctx, et.Action.ID, acc.Ordre.Env, et.Valeurs, acc.Ordre.ID)
			}
		} else if !composeAction(acc.Ordre.Action) || r.Compose.Touche() {
			e.Derive.Apres(ctx, acc.Ordre.Action, acc.Ordre.Env, acc.Valeurs, acc.Ordre.ID)
		}
		annuler()
	}
	r.V, r.OrderID, r.OrderSHA256, r.Agent = 1, acc.Ordre.ID, acc.SHA256, e.Identite.Empreinte()
	if acc.Via == ordre.ViaFichier {
		r.Via = "file"
	}
	if acc.Ordre.NotBefore != nil {
		r.NotBefore = *acc.Ordre.NotBefore
	}
	r.Emergency = marqueUrgence(acc)
	e.poster(r)
	if acc.Ordre.Action == manifeste.ActionMiseAJour && r.Status == "succeeded" {
		e.relancerApresEnvoi()
	}
}

// relancerApresEnvoi : le résultat signé est sur le disque (file persistante) ; on attend au plus 10 s qu'il soit
// remis et acquitté, puis le processus repart sur le nouveau binaire.
func (e *Executeur) relancerApresEnvoi() {
	for i := 0; i < 20 && e.Boite.Etat().Signes > 0; i++ {
		time.Sleep(500 * time.Millisecond)
	}
	relancer := e.Relancer
	if relancer == nil {
		relancer = majagent.Relancer
	}
	relancer(e.MiseAJour.Binaire)
}

// opposer (lot L) : inscrit l'opposition à un ordre d'urgence, si cet ordre n'a pas déjà été reçu par l'agent.
func (e *Executeur) opposer(acc *ordre.Accepte) error {
	if e.Oppositions == nil {
		return errors.New("cet agent ne gère pas l'accès d'urgence")
	}
	cible, t := acc.Valeurs["order_id"], e.maintenant()
	if e.Registre != nil {
		if vu, ok := e.Registre.Lire(cible); ok {
			return fmt.Errorf("l'ordre %s a déjà été reçu par l'agent le %s : trop tard pour s'y opposer", cible, time.Unix(vu.At, 0).UTC().Format("2006-01-02 15:04:05 UTC"))
		}
	}
	return e.Oppositions.Inscrire(ordre.Opposition{OrderID: cible, Env: acc.Ordre.Env, SetAt: t.Unix(), SetByOrder: acc.Ordre.ID,
		ExpiresAt: t.Unix() + politique.CarenceMax + politique.FenetreUrgenceMax})
}

// rapporteur : les lignes du déroulé d'un ordre (non signées, informatives), numérotées, masquées.
func (e *Executeur) rapporteur(ordreID string) func(etape, ligne string) {
	var mu sync.Mutex
	seq := 0
	return func(etape, ligne string) {
		mu.Lock()
		seq++
		n := seq
		mu.Unlock()
		ligne = e.masquer(ligne)
		if len(ligne) > 2000 {
			ligne = ligne[:2000] + "…"
		}
		e.Boite.Poster(map[string]any{"type": "execution", "order_id": ordreID, "seq": n, "at": e.maintenant().UnixMilli(), "step": etape, "line": ligne})
	}
}

// poster : le résultat signé (domaine kantama/resultat/v1), par la file d'envoi.
func (e *Executeur) poster(r Resultat) {
	octets, _ := json.Marshal(r)
	sig := e.Identite.SignerDomaine(identite.DomaineResultat, octets)
	e.Boite.Poster(map[string]any{"type": "result", "result": webauthn.Encoder64(octets), "signature": webauthn.Encoder64(sig)})
	if e.Sortie != nil {
		fmt.Fprintf(e.Sortie, "Ordre %s exécuté : %s %s\n", r.OrderID, r.Status, r.Reason)
	}
}

// executerUn exécute UNE action (un ordre seul, ou une étape de procédure) et renvoie son résultat, sans
// l'identité de l'ordre (ajoutée par l'appelant). `fin` : l'étape du déroulé de la dernière ligne (« fin » pour
// un ordre seul, « etape_fin » pour une étape).
func (e *Executeur) executerUn(acc *ordre.Accepte, rapport func(etape, ligne string), fin string) Resultat {
	o := acc.Ordre
	debut := e.maintenant()
	r := Resultat{Action: o.Action, Status: "succeeded"}
	var err error
	switch o.Action {
	case "core.deploy", "core.rollback", "core.preview.deploy", "core.preview.remove":
		delai := e.Delai
		if delai == 0 {
			delai = 20 * time.Minute
		}
		ctx, annuler := context.WithTimeout(context.Background(), delai)
		defer annuler()
		debutLigne := fmt.Sprintf("%s · %s · %s", o.Action, o.Env, acc.Valeurs["service"])
		if b := acc.Valeurs["branch"]; b != "" {
			debutLigne += " · branche " + b
		}
		rapport("debut", debutLigne)
		var res deploiement.Resultat
		switch o.Action {
		case "core.deploy":
			res, err = e.Moteur.Deployer(ctx, o.Env, acc.Valeurs["service"], acc.Valeurs["commit"], o.ID, rapport)
		case "core.rollback":
			res, err = e.Moteur.Revenir(ctx, o.Env, acc.Valeurs["service"], o.ID, rapport)
		case "core.preview.deploy":
			res, err = e.Moteur.Previsualiser(ctx, o.Env, acc.Valeurs["service"], acc.Valeurs["branch"], acc.Valeurs["commit"], o.ID, rapport)
		case "core.preview.remove":
			res, err = e.Moteur.RetirerPrevisu(ctx, o.Env, acc.Valeurs["service"], acc.Valeurs["branch"], o.ID, rapport)
		}
		r.Commit, r.Image, r.ImageID = res.Commit, res.Image, res.ImageID
		r.Branch, r.Host, r.ExpiresAt = res.Branche, res.Hote, res.Echeance
		if err != nil {
			r.Branch = acc.Valeurs["branch"]
		}
		if errors.Is(err, context.DeadlineExceeded) {
			err = errors.New("délai d'exécution dépassé")
		}
	case manifeste.ActionComposeDeploy, manifeste.ActionComposeRollback:
		err = e.deployerCompose(acc, &r, rapport)
	case "core.secrets.apply":
		err = e.appliquerVariables(acc, &r, rapport)
	case "core.trust.remove":
		id := acc.Valeurs["credential_id"]
		rapport("debut", fmt.Sprintf("%s · passkey %s…", o.Action, id[:min(16, len(id))]))
		if _, err = e.Confiance.RetirerSigne(o.Action, acc.Valeurs, acc.Signataires, e.Envs); err == nil {
			rapport("sortie", fmt.Sprintf("passkey retirée de la liste de confiance · %d restante(s)", e.Confiance.Taille()))
		}
		r.Target = "liste de confiance"
	case "core.trust.add":
		id := acc.Valeurs["credential_id"]
		rapport("debut", fmt.Sprintf("%s · %s · passkey %s…", o.Action, acc.Valeurs["label"], id[:min(16, len(id))]))
		alg := webauthn.AlgES256
		if acc.Valeurs["alg"] == "RS256" {
			alg = webauthn.AlgRS256
		}
		cle := webauthn.Cle{ID: id, Alg: alg, PublicKey: acc.Valeurs["public_key"], Label: acc.Valeurs["label"], AddedAt: e.maintenant().Unix(), Member: acc.Valeurs["member"],
			RPID: acc.Valeurs["rp_id"]}
		if err = e.Confiance.Ajouter(cle); err == nil {
			rapport("sortie", fmt.Sprintf("passkey « %s » ajoutée à la liste de confiance · %d au total", acc.Valeurs["label"], e.Confiance.Taille()))
			if cle.Member != "" {
				if _, ok := e.Confiance.Membre(cle.Member); !ok {
					rapport("sortie", "membre sans droit de signature sur cet agent tant que core.member.set n'est pas signé")
				}
			}
		}
		r.Target = "liste de confiance"
	case "core.member.set":
		m := confiance.Membre{ID: acc.Valeurs["member"], Name: acc.Valeurs["name"], Sign: manifeste.EnvsSignes(acc.Valeurs["sign"]), SetAt: e.maintenant().Unix()}
		rapport("debut", fmt.Sprintf("%s · %s", o.Action, m.Name))
		if err = e.Confiance.DefinirMembre(m, e.Envs); err == nil {
			ou := "aucun environnement (voir et préparer seulement)"
			if len(m.Sign) > 0 {
				ou = strings.Join(m.Sign, ", ")
			}
			rapport("sortie", fmt.Sprintf("« %s » signe en : %s", m.Name, ou))
		}
		r.Target = "liste de confiance"
	case "core.rp.add":
		rp := confiance.RP{RPID: acc.Valeurs["rp_id"], Origins: manifeste.Origines(acc.Valeurs["origins"]), AddedAt: e.maintenant().Unix()}
		rapport("debut", fmt.Sprintf("%s · %s", o.Action, rp.RPID))
		if err = e.Confiance.AjouterRP(rp, e.RPPrincipal); err == nil {
			rapport("sortie", fmt.Sprintf("domaine %s accepté, depuis : %s ; ses passkeys signeront une fois ajoutées (core.trust.add)", rp.RPID, strings.Join(rp.Origins, ", ")))
		}
		r.Target = "liste de confiance"
	case "core.rp.remove":
		id := acc.Valeurs["rp_id"]
		rapport("debut", fmt.Sprintf("%s · %s", o.Action, id))
		var n int
		if n, err = e.Confiance.RetirerSigne(o.Action, acc.Valeurs, acc.Signataires, e.Envs); err == nil {
			rapport("sortie", fmt.Sprintf("domaine %s retiré avec %d passkey(s) · %d restante(s)", id, n, e.Confiance.Taille()))
		}
		r.Target = "liste de confiance"
	case "core.member.remove":
		id := acc.Valeurs["member"]
		rapport("debut", fmt.Sprintf("%s · membre %s", o.Action, id))
		var n int
		if n, err = e.Confiance.RetirerSigne(o.Action, acc.Valeurs, acc.Signataires, e.Envs); err == nil {
			rapport("sortie", fmt.Sprintf("membre retiré avec %d passkey(s) · %d restante(s)", n, e.Confiance.Taille()))
		}
		r.Target = "liste de confiance"
	case garde.ActionFermeture, garde.ActionReouverture:
		// Déjà appliqué (et écrit) avant le reçu : il ne reste qu'à le dire.
		rapport("debut", fmt.Sprintf("%s · %s", o.Action, o.Project))
		if o.Action == garde.ActionFermeture {
			rapport("sortie", "espace résilié : cet agent refuse désormais tout ordre, sauf une réouverture signée ; services et sauvegardes intacts")
		} else {
			rapport("sortie", "espace rouvert : cet agent accepte de nouveau les ordres signés")
		}
		r.Target = "espace"
	case politique.ActionGeler, politique.ActionDegeler, politique.ActionDefinir, politique.ActionEffacer:
		// Déjà appliqué (et écrit) avant le reçu : il ne reste qu'à le dire.
		rapport("debut", fmt.Sprintf("%s · %s", o.Action, o.Env))
		for _, l := range e.lignesPolitique(acc) {
			rapport("sortie", l)
		}
		r.Target = "politique de l'agent"
		if inv := e.Politique.Inventaire(e.maintenant()); inv["sha256"] != nil {
			r.PolicySHA256, _ = inv["sha256"].(string)
		}
	case manifeste.ActionMiseAJour:
		ctx, annuler := context.WithTimeout(context.Background(), 15*time.Minute)
		var b majagent.Bilan
		b, err = e.MiseAJour.Appliquer(ctx, acc.Valeurs["version"], acc.Valeurs["sha256"], majagent.Rapport(rapport))
		annuler()
		r.AgentUpdate, r.Target = &b, "agent"
		if err == nil {
			r.Effect = "agent_restarting"
		}
	case "core.project.pause", "core.project.resume", "core.project.remove":
		rapport("debut", fmt.Sprintf("%s · %s", o.Action, o.Project))
		err = e.Projet.Appliquer(o.Action, e.maintenant())
		if err == nil && o.Action == "core.project.remove" {
			rapport("sortie", "agent détaché du projet : plus aucun ordre accepté ; conteneurs et sauvegardes intacts")
		}
	case "core.backup.run", "core.backup.test":
		nom := acc.Valeurs["backup"]
		var b sauvegardes.Bilan
		if o.Action == "core.backup.run" {
			rapport("debut", fmt.Sprintf("%s · %s · %s", o.Action, o.Env, nom))
			b, err = e.Sauvegardes.Sauvegarder(context.Background(), nom, sauvegardes.ParOrdre, o.ID, sauvegardes.Rapport(rapport))
		} else {
			rapport("debut", fmt.Sprintf("%s · %s · %s · hors production, conteneur jetable", o.Action, o.Env, nom))
			b, err = e.Sauvegardes.Essayer(context.Background(), nom, acc.Valeurs["id"], sauvegardes.ParOrdre, o.ID, sauvegardes.Rapport(rapport))
		}
		r.Backup = &b
	case manifeste.ActionAnnulation:
		err = e.direAnnulation(acc, &r, rapport)
	case manifeste.ActionOpposition:
		// Lot L : déjà écrite avant le reçu ; il ne reste qu'à le dire.
		rapport("debut", fmt.Sprintf("%s · %s", o.Action, o.Env))
		rapport("sortie", fmt.Sprintf("opposition inscrite : l'ordre d'urgence %s sera refusé s'il arrive en %s", acc.Valeurs["order_id"], o.Env))
		r.Target = "oppositions"
	case manifeste.ActionSonde:
		err = e.attendreSonde(acc, &r, rapport)
	case manifeste.ActionInterrupteur:
		err = e.basculer(acc, e.Interrupteurs, &r, rapport)
	case manifeste.ActionConfig:
		// Lot N8 : copie, écriture en place, test, rechargement ; ancien contenu remis en cas d'échec.
		rapport("debut", fmt.Sprintf("%s · %s · %s", o.Action, o.Env, acc.Valeurs["file"]))
		ctx, annuler := context.WithTimeout(context.Background(), 10*time.Minute)
		var b fichiers.Bilan
		b, err = e.Fichiers.Appliquer(ctx, o.ID, o.Env, acc.Valeurs, acc.PieceJointe, actions.Rapport(rapport))
		annuler()
		r.Config, r.Target = &b, "fichier "+b.Path
	case manifeste.ActionAccepterDerive:
		// Lot K : la référence a été reprise avant le reçu ; les avis de fin signés partent maintenant.
		rapport("debut", fmt.Sprintf("%s · %s", o.Action, o.Project))
		for _, a := range e.Derive.Publier(o.ID) {
			rapport("sortie", fmt.Sprintf("dérive close : %s · %s — l'état observé est la nouvelle référence", a.Subject, a.Check))
		}
		r.Target = "référence de dérive"
	case "core.vercel.redeploy", "core.vercel.promote", "core.cloudflare.purge", "core.github.rerun", "core.github.dispatch",
		"core.hetzner.snapshot", "core.hetzner.snapshot_delete":
		// Lot 6 : geste sur une plateforme, par l'API fixe du fournisseur, avec le jeton que l'agent seul connaît.
		rapport("debut", fmt.Sprintf("%s · %s · connecteur %s", o.Action, o.Env, acc.Valeurs["connector"]))
		var b connecteurs.Bilan
		b, err = e.Connecteurs.Agir(context.Background(), o.Action, acc.Valeurs, connecteurs.Rapport(rapport))
		r.Connector = &b
		// L'état de la plateforme est relu aussitôt (le nouvel inventaire part après l'exécution).
		e.Connecteurs.LireUn(context.Background(), acc.Valeurs["connector"], false)
	default:
		// Action métier ou redémarrage : le délai est celui de la déclaration (run.timeout).
		var b actions.Bilan
		if o.Action == manifeste.ActionArreter || o.Action == manifeste.ActionDemarrer || o.Action == manifeste.ActionEchelle {
			// Lot N7 : conteneurs d'un service compose déclaré.
			n, _ := strconv.Atoi(acc.Valeurs["replicas"])
			rapport("debut", fmt.Sprintf("%s · %s · %s", o.Action, o.Env, acc.Valeurs["service"]))
			b, err = e.Actions.Conteneurs(context.Background(), o.Action, acc.Valeurs["service"], n, o.ID, rapport)
		} else if o.Action == manifeste.ActionRecreer {
			// Image seule : pull, recréation, attente de l'état sain (la référence de dérive suit : Derive.Apres).
			rapport("debut", fmt.Sprintf("%s · %s · %s", o.Action, o.Env, acc.Valeurs["service"]))
			b, err = e.Actions.RecreerImage(context.Background(), o.Env, acc.Valeurs["service"], o.ID, rapport)
		} else if o.Action == "core.service.restart" {
			rapport("debut", fmt.Sprintf("%s · %s · %s", o.Action, o.Env, acc.Valeurs["service"]))
			b, err = e.Actions.Redemarrer(context.Background(), o.Env, acc.Valeurs["service"], o.ID, rapport)
		} else {
			rapport("debut", fmt.Sprintf("%s · %s", o.Action, o.Env))
			b, err = e.Actions.Executer(context.Background(), actions.Demande{OrdreID: o.ID, Env: o.Env, Action: acc.Action, Valeurs: acc.Valeurs}, rapport)
		}
		duree, lignes := b.Duree.Milliseconds(), b.Lignes
		r.Target, r.Command, r.ExitCode, r.DurationMs, r.Lines, r.Tail = b.Cible, b.Commande, b.Code, &duree, &lignes, b.Fin
	}
	r.StartedAt, r.FinishedAt = debut.Unix(), e.maintenant().Unix()
	if err == nil && r.Status == "succeeded" && e.Garde != nil {
		_ = e.Garde.Retenir(acc.Action, acc.Valeurs) // moyenne de la garde « montant inhabituel »
	}
	if err != nil {
		r.Status, r.Reason = "failed", actions.Masquer(e.masquer(err.Error()))
		rapport(fin, "échec : "+r.Reason)
	} else {
		rapport(fin, "terminé")
	}
	return r
}

// masquer : les valeurs des secrets que l'agent connaît n'apparaissent dans aucune ligne envoyée.
func (e *Executeur) masquer(ligne string) string {
	if e.Coffre == nil {
		return ligne
	}
	return actions.MasquerValeurs(ligne, e.Coffre.Magasin.Valeurs())
}

// appliquerVariables (lot 5) : écrit le fichier de variables du service, puis le remet en ligne
// (service « app » : nouveau conteneur de la même image) ou le recrée (service « compose » qui cite ce
// fichier). Aucune valeur n'entre dans le déroulé ni dans le résultat signé : seulement des noms.
func (e *Executeur) appliquerVariables(acc *ordre.Accepte, r *Resultat, rapport func(etape, ligne string)) error {
	o := acc.Ordre
	service := acc.Valeurs["service"]
	r.Service = service
	e.mu.Lock()
	p := e.prepares[o.ID]
	delete(e.prepares, o.ID)
	e.mu.Unlock()
	if p == nil {
		return errors.New("lot introuvable : il n'a pas été préparé avant le reçu")
	}
	rapport("debut", fmt.Sprintf("%s · %s · %s · %d variable(s) à écrire, %d à retirer", o.Action, o.Env, service, len(p.Valeurs), len(p.Retraits)))
	b, err := e.Coffre.Magasin.Appliquer(p, o.ID)
	if err != nil {
		return err
	}
	rev := b.Revision
	r.Revision, r.Set, r.Unset, r.File = &rev, b.Ecrites, b.Retirees, b.Fichier
	rapport("variables", fmt.Sprintf("révision %d écrite dans %s (lecture et écriture réservées à l'agent)", rev, b.Fichier))
	if len(b.Ecrites) > 0 {
		rapport("variables", "écrites : "+strings.Join(b.Ecrites, ", "))
	}
	if len(b.Retirees) > 0 {
		rapport("variables", "retirées : "+strings.Join(b.Retirees, ", "))
	}
	if c := e.Coffre.Magasin.Manifeste.ConnecteurNomme(service); c != nil {
		// Lot 6 : le jeton d'un connecteur ; l'agent relit aussitôt la plateforme avec lui.
		r.Effect = "connector_reloaded"
		if e.Connecteurs != nil {
			rapport("variables", "lecture de "+c.Provider+" avec le nouveau jeton")
			e.Connecteurs.LireUn(context.Background(), c.Name, true)
		}
		return nil
	}
	if src := e.Coffre.Magasin.Manifeste.SourceSuiviNommee(service); src != nil {
		// Lot N2 : le jeton d'une source de suivi ; l'agent relit aussitôt la source avec lui.
		r.Effect = "observability_reloaded"
		if e.Suivi != nil {
			rapport("variables", "lecture de "+src.Name+" avec le nouveau jeton")
			go e.Suivi()
		}
		return nil
	}
	if h := e.Coffre.Magasin.Manifeste.HorsSiteNomme(service); h != nil {
		// Copies hors site : la clé est lue à chaque envoi ; rien à redémarrer.
		r.Effect = "offsite_key_saved"
		rapport("variables", "clé du stockage hors site "+h.Name+" enregistrée : elle servira à la prochaine copie")
		return nil
	}
	if e.Coffre.Magasin.Manifeste.EstCibleAssistant(service) {
		// Assistant de diagnostic : la clé est lue à chaque demande ; rien à redémarrer.
		r.Effect = "assistant_key_saved"
		rapport("variables", "clé de l'assistant enregistrée : elle servira au prochain diagnostic")
		return nil
	}
	s := e.Coffre.Magasin.Manifeste.ServiceNomme(service)
	if s == nil {
		return fmt.Errorf("service %q inconnu", service)
	}
	switch {
	case s.Deployable() && e.Moteur != nil:
		ctx, annuler := context.WithTimeout(context.Background(), 5*time.Minute)
		defer annuler()
		res, err := e.Moteur.Relancer(ctx, o.Env, service, o.ID, rapport)
		switch {
		case errors.Is(err, deploiement.ErrAucuneVersion):
			r.Effect = "no_version_online"
			rapport("variables", "aucune version en ligne en "+o.Env+" : la prochaine mise en ligne lira ces variables")
		case err != nil:
			return fmt.Errorf("variables écrites (révision %d), mais le service n'a pas été remis en ligne : %w", rev, err)
		default:
			r.Effect, r.Commit, r.Image, r.ImageID = "redeployed", res.Commit, res.Image, res.ImageID
		}
	case s.Kind == "compose" && e.Actions != nil:
		bl, reference, err := e.Actions.Recreer(context.Background(), o.Env, service, o.ID, rapport)
		r.Target, r.Command, r.ExitCode = bl.Cible, bl.Commande, bl.Code
		switch {
		case err != nil:
			return fmt.Errorf("variables écrites (révision %d), mais le service n'a pas été recréé : %w", rev, err)
		case !reference:
			r.Effect = "restart_required"
			rapport("variables", "le fichier compose de "+service+" ne cite pas encore ce fichier : ajoutez-le à son env_file (format: raw), puis recréez le service")
		default:
			r.Effect = "recreated"
		}
	default:
		r.Effect = "restart_required"
	}
	return nil
}

// ── Sauvegardes planifiées (lot 5) ───────────────────────────────────────────

// AvisSauvegarde : une sauvegarde ou une restauration d'essai faite par le planning, sans ordre
// (domaine kantama/avis/v1, comme le retrait d'une prévisualisation échue). Métadonnées seulement.
type AvisSauvegarde struct {
	V       int                `json:"v"`
	Agent   string             `json:"agent"`
	Kind    string             `json:"kind"` // backup.run, backup.test
	Project string             `json:"project"`
	Env     string             `json:"env"`
	Status  string             `json:"status"` // succeeded, failed
	Reason  string             `json:"reason,omitempty"`
	Backup  *sauvegardes.Bilan `json:"backup"`
	At      int64              `json:"at"`
}

// AvisSauvegardes : à passer au planning des sauvegardes ; chaque opération planifiée part au central
// dans un avis signé, suivi d'un nouvel inventaire.
func (e *Executeur) AvisSauvegardes(kind string, b sauvegardes.Bilan, err error) {
	g := e.Sauvegardes
	env := ""
	if d := g.Manifeste.SauvegardeNommee(b.Name); d != nil {
		env = d.Env
	}
	a := AvisSauvegarde{V: 1, Agent: e.Identite.Empreinte(), Kind: kind, Project: g.Manifeste.Project.Name, Env: env, Status: "succeeded", Backup: &b, At: e.maintenant().Unix()}
	if err != nil {
		a.Status, a.Reason = "failed", actions.Masquer(e.masquer(err.Error()))
	}
	octets, _ := json.Marshal(a)
	sig := e.Identite.SignerDomaine(identite.DomaineAvis, octets)
	e.Boite.Poster(map[string]any{"type": "notice", "notice": webauthn.Encoder64(octets), "signature": webauthn.Encoder64(sig)})
	if e.Sortie != nil {
		fmt.Fprintf(e.Sortie, "Sauvegarde planifiée %s (%s) : %s %s\n", b.Name, kind, a.Status, a.Reason)
	}
	if e.Fin != nil {
		e.Fin()
	}
}

// ── Prévisualisations échues (lot 3b) ────────────────────────────────────────

// Avis : un fait constaté par l'agent sans ordre (domaine kantama/avis/v1). Seul type à ce lot :
// « preview.expired », une prévisualisation retirée d'office à son échéance.
type Avis struct {
	V         int    `json:"v"`
	Agent     string `json:"agent"`
	Kind      string `json:"kind"`
	Project   string `json:"project"`
	Env       string `json:"env"`
	Service   string `json:"service"`
	Branch    string `json:"branch"`
	Commit    string `json:"commit"`
	Host      string `json:"host"`
	ExpiresAt int64  `json:"expires_at"`
	At        int64  `json:"at"`
}

// Surveiller retire les prévisualisations échues tout de suite (l'agent a pu être arrêté), puis à
// chaque `periode`, jusqu'à l'annulation de ctx. Chaque retrait part au central dans un avis signé,
// suivi d'un nouvel inventaire.
func (e *Executeur) Surveiller(ctx context.Context, periode time.Duration) {
	if periode <= 0 {
		periode = time.Minute
	}
	t := time.NewTicker(periode)
	defer t.Stop()
	for {
		e.Echeances(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// Echeances : un passage de retrait des prévisualisations échues.
func (e *Executeur) Echeances(ctx context.Context) {
	if e.Moteur == nil {
		return
	}
	retirees := 0
	errs := e.Moteur.Expirer(ctx, func(p deploiement.Previsu) {
		retirees++
		a := Avis{V: 1, Agent: e.Identite.Empreinte(), Kind: "preview.expired", Project: e.Moteur.Manifeste.Project.Name, Env: p.Env,
			Service: p.Service, Branch: p.Branche, Commit: p.Commit, Host: p.Hote, ExpiresAt: p.Echeance, At: e.maintenant().Unix()}
		octets, _ := json.Marshal(a)
		sig := e.Identite.SignerDomaine(identite.DomaineAvis, octets)
		e.Boite.Poster(map[string]any{"type": "notice", "notice": webauthn.Encoder64(octets), "signature": webauthn.Encoder64(sig)})
		if e.Sortie != nil {
			fmt.Fprintf(e.Sortie, "Prévisualisation échue retirée : %s (%s) sur %s\n", p.Branche, p.Commit[:12], p.Hote)
		}
	})
	for _, err := range errs {
		if e.Sortie != nil {
			fmt.Fprintf(e.Sortie, "Prévisualisation échue non retirée : %v\n", err)
		}
	}
	if retirees > 0 && e.Fin != nil {
		e.Fin()
	}
}

// ── Politique de l'agent (lot I) ─────────────────────────────────────────────

// appliquerPolitique : gel, levée du gel, politique définie ou effacée, écrit avant le reçu.
func (e *Executeur) appliquerPolitique(acc *ordre.Accepte) error {
	o, t := acc.Ordre, e.maintenant()
	switch o.Action {
	case politique.ActionGeler:
		until, err := strconv.ParseInt(acc.Valeurs["until"], 10, 64)
		if err != nil {
			return errors.New("fin du gel illisible")
		}
		_, err = e.Politique.Geler(o.Env, until, acc.Valeurs["reason"], o.ID, t)
		return err
	case politique.ActionDegeler:
		_, err := e.Politique.Degeler(o.Env, t)
		return err
	case politique.ActionEffacer:
		return e.Politique.Effacer(o.ID, t)
	case politique.ActionDefinir:
		d, err := e.documentPolitique(acc)
		if err != nil {
			return err
		}
		// Serrer : une passkey ; desserrer quoi que ce soit : deux appareils (l'agent compare à SA politique).
		if desserre := e.Politique.Comparer(d); len(desserre) > 0 && len(acc.Signataires) < 2 {
			return fmt.Errorf("cette politique desserre (%s) : deux appareils requis", strings.Join(desserre, " ; "))
		}
		return e.Politique.Definir(d, o.ID, t)
	}
	return errors.New("action de politique inconnue")
}

// documentPolitique : la pièce jointe de core.policy.set, dont l'ordre signé porte l'empreinte ; décodée
// strictement et contrôlée contre le manifeste de l'agent. Rien de ce que le central joint n'est cru sur parole.
func (e *Executeur) documentPolitique(acc *ordre.Accepte) (politique.Document, error) {
	var d politique.Document
	if len(acc.PieceJointe) == 0 {
		return d, errors.New("politique absente : l'ordre signé en porte l'empreinte, la pièce jointe manque")
	}
	if politique.EmpreinteDocument(acc.PieceJointe) != acc.Valeurs["policy_sha256"] {
		return d, errors.New("la politique jointe n'est pas celle que l'ordre signe (empreinte différente) : rien n'est changé")
	}
	if err := ordre.DecoderStrict(acc.PieceJointe, &d); err != nil {
		return d, fmt.Errorf("politique illisible : %v", err)
	}
	actions := map[string]bool{}
	for id := range e.Catalogue {
		actions[id] = true
	}
	if err := politique.Controler(d, e.Envs, actions); err != nil {
		return d, fmt.Errorf("politique refusée : %v", err)
	}
	return d, nil
}

// lignesPolitique : le déroulé d'un ordre de politique déjà appliqué.
func (e *Executeur) lignesPolitique(acc *ordre.Accepte) []string {
	p, err := e.Politique.Lire()
	if err != nil {
		return []string{err.Error()}
	}
	loc, _ := time.LoadLocation(p.Timezone)
	if loc == nil {
		loc = time.UTC
	}
	o := acc.Ordre
	switch o.Action {
	case politique.ActionGeler:
		for _, g := range p.Freezes {
			if g.Env == o.Env {
				l := fmt.Sprintf("%s gelé jusqu'au %s : l'agent refuse tout ordre en %s, sauf les gestes de secours (%s)", o.Env, politique.DateLocale(g.Until, loc), o.Env, strings.Join(politique.Secours, ", "))
				if g.SetByOrder != o.ID {
					l += " ; le gel en place durait plus longtemps : il est gardé"
				}
				return []string{l}
			}
		}
	case politique.ActionDegeler:
		return []string{"gel de " + o.Env + " levé : l'agent juge de nouveau les ordres selon le reste de sa politique"}
	case politique.ActionEffacer:
		return []string{"politique effacée : plus aucun gel, plage horaire ni règle sur cet agent"}
	case politique.ActionDefinir:
		return []string{fmt.Sprintf("politique en vigueur : fuseau %s, %d plage(s) horaire(s), %d règle(s) ; %d gel(s) gardé(s)", p.Timezone, len(p.Windows), len(p.Rules), len(p.Freezes))}
	}
	return nil
}

// ── Déploiement compose ──────────────────────────────────────────────────────

func composeAction(action string) bool {
	return action == manifeste.ActionComposeDeploy || action == manifeste.ActionComposeRollback
}

// GesteDeclare : les gestes après déploiement d'un projet compose sont des actions déclarées (sans paramètre),
// exécutées comme elles (argv dans le service, délai de leur run.timeout), sous l'ordre de déploiement.
func (e *Executeur) GesteDeclare(catalogue map[string]*manifeste.Action) func(ctx context.Context, env, id, ordreID string, rapport deploiement.Rapport) error {
	return func(ctx context.Context, env, id, ordreID string, rapport deploiement.Rapport) error {
		a := catalogue[id]
		if a == nil || a.Run == nil || e.Actions == nil {
			return fmt.Errorf("geste %q absent de kantama.yaml", id)
		}
		_, err := e.Actions.Executer(ctx, actions.Demande{OrdreID: ordreID, Env: env, Action: a, Valeurs: map[string]string{}}, actions.Rapport(rapport))
		return err
	}
}

// LancerFumee : les tests de fumée déclarés (source.smoke), ou nil s'il n'y en a pas. Lecture seule : sert après un
// déploiement réussi et à la demande du central (« smoke_check », sans signature).
func (e *Executeur) LancerFumee(ctx context.Context, rapport func(etape, ligne string)) *fumee.Rapport {
	if e.Pile == nil || e.Pile.Manifeste == nil || e.Pile.Manifeste.Source == nil || e.Pile.Manifeste.Source.Smoke == nil {
		return nil
	}
	l := e.Fumee
	if l == nil {
		l = &fumee.Lanceur{}
	}
	sm := e.Pile.Manifeste.Source.Smoke
	if rapport != nil {
		rapport("sortie", fmt.Sprintf("tests de fumée : %d vérification(s), %d essai(s) chacune", len(sm.Checks), sm.Retries))
	}
	rep := l.Lancer(ctx, sm)
	if rapport != nil {
		for _, v := range rep.Checks {
			etat := "ok"
			if !v.OK {
				etat = "ÉCHEC · " + v.Reason
			}
			rapport("sortie", fmt.Sprintf("  %s · %s · %d ms · %s", v.Name, v.URL, v.DurationMs, etat))
		}
		rapport("sortie", "tests de fumée : "+map[string]string{fumee.Passe: "réussis", fumee.Echoue: "EN ÉCHEC (retour arrière proposé à signer)"}[rep.Status])
	}
	return &rep
}

// DelaiCompose : un déploiement compose (fetch, reconstruction, attente de l'état sain, gestes) au plus.
const DelaiCompose = 60 * time.Minute

// deployerCompose : core.compose.deploy et core.compose.rollback. Le résultat signé porte le commit, les services,
// leur santé, les gestes après déploiement et jusqu'où l'agent est allé ; jamais un retour arrière automatique.
func (e *Executeur) deployerCompose(acc *ordre.Accepte, r *Resultat, rapport func(etape, ligne string)) error {
	o := acc.Ordre
	ctx, annuler := context.WithTimeout(context.Background(), DelaiCompose)
	defer annuler()
	services := manifeste.ServicesListe(acc.Valeurs["services"])
	quoi := "déploiement"
	if o.Action == manifeste.ActionComposeRollback {
		quoi = "retour arrière"
	}
	rapport("debut", fmt.Sprintf("%s · %s · %s %s · %s", o.Action, o.Env, quoi, acc.Valeurs["commit"][:12], strings.Join(services, ", ")))
	b, err := e.Pile.Deployer(ctx, deploiement.DemandeCompose{Env: o.Env, Commit: acc.Valeurs["commit"], Services: services,
		Retour: o.Action == manifeste.ActionComposeRollback, OrdreID: o.ID}, rapport)
	// Tests de fumée (source.smoke) : seulement après un déploiement réussi. Un échec ne change pas l'issue de l'ordre
	// (le commit tourne bien) : il est porté par le bilan signé, et le central propose le retour arrière, à signer.
	if err == nil {
		if rep := e.LancerFumee(ctx, rapport); rep != nil {
			b.Smoke = rep
		}
	}
	r.Compose, r.Commit = &b, b.Commit
	duree := b.DurationMs
	r.DurationMs = &duree
	if err != nil { // dernières lignes de la reconstruction, masquées : seulement utiles à un échec
		for _, l := range b.Fin {
			r.Tail = append(r.Tail, actions.Masquer(e.masquer(l)))
		}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		err = fmt.Errorf("délai d'exécution dépassé (%s)", DelaiCompose)
	}
	return err
}
