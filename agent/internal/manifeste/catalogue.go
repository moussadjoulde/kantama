package manifeste

import (
	"fmt"
	"regexp"
	"slices"
	"strings"

	"kantama/agent/internal/webauthn"
)

var reBase64URL = `[A-Za-z0-9_-]+`

var unUn int64 = 1

// motifMembre : identifiant d'un membre (même motif que confiance.MotifMembre).
const motifMembre = `[A-Za-z0-9_-]{1,32}`

// motifOrdre : identifiant d'un ordre (même motif que ordre.reID).
const motifOrdre = `[A-Za-z0-9_-]{16,64}`

// ServicesSondables (lot J) : services qui ont une sonde de santé (health.http, health.docker, ou service « app » et
// son contrôle de santé) ; core.probe.check ne vise qu'eux.
func (m *Manifeste) ServicesSondables() []string {
	var noms []string
	for _, s := range m.Services {
		if (s.Health != nil && (s.Health.HTTP != "" || s.Health.Docker)) || s.Deployable() {
			noms = append(noms, s.Name)
		}
	}
	return noms
}

// motifEnvs : environnements séparés par des virgules (noms de kantama.yaml).
const motifEnvs = `[a-z][a-z0-9-]{0,31}(?:,[a-z][a-z0-9-]{0,31})*`

// motifOrigines : origines web d'un domaine personnalisé, séparées par des virgules (lot E).
const motifOrigines = `https?://[a-z0-9.-]+(?::[0-9]{1,5})?(?:,https?://[a-z0-9.-]+(?::[0-9]{1,5})?){0,3}`

// Origines découpe le paramètre « origins » de core.rp.add.
func Origines(v string) []string {
	if v == "" {
		return []string{}
	}
	return strings.Split(v, ",")
}

// EnvsSignes découpe le paramètre « sign » de core.member.set.
func EnvsSignes(v string) []string {
	if v == "" {
		return []string{}
	}
	return strings.Split(v, ",")
}

// Gouvernance : l'action touche la liste de confiance de l'agent (lot B), l'état de l'espace sur lui
// (résiliation, lot D), sa politique (gel, plages, règles, lot I) ou sa référence de dérive (lot K). Seules les passkeys du propriétaire et des
// membres signataires dans tous les environnements la signent ; jamais en différé ; jamais jugée par la politique.
func Gouvernance(action string) bool {
	return strings.HasPrefix(action, "core.trust.") || strings.HasPrefix(action, "core.member.") || strings.HasPrefix(action, "core.space.") ||
		strings.HasPrefix(action, "core.rp.") || strings.HasPrefix(action, "core.freeze.") || strings.HasPrefix(action, "core.policy.") ||
		strings.HasPrefix(action, "core.drift.")
}

// Differable (lot G, ordres en différé) : nil si l'action peut être signée « en différé » (validité jusqu'à
// 72 h, transmise par fichier à un agent coupé du central). Sinon, la raison du refus. Restent à 5 minutes :
//   - la gouvernance (confiance, membres, domaines, espace) : changer qui signe ne s'anticipe pas, et un
//     ordre de confiance différé ne pourrait plus être révoqué tant que l'agent est injoignable ;
//   - l'état du projet (pause, reprise, retrait) ;
//   - core.secrets.apply : le lot chiffré vise une révision du fichier de variables, qui aura changé ;
//   - une action déclarée « irreversible » : son effet ne se défait pas, elle se signe sur un contexte frais ;
//   - l'annulation d'un ordre planifié (lot J). Une procédure (core.procedure.run) est différable si TOUTES ses étapes
//     le sont : le vérificateur le contrôle étape par étape.
//
// Le nombre de signatures n'entre pas en jeu : toutes sont réunies avant que l'ordre existe en fichier, et
// l'agent les revérifie à l'identique.
func Differable(a *Action) error {
	switch {
	case a == nil:
		return fmt.Errorf("action inconnue")
	case Gouvernance(a.ID):
		return fmt.Errorf("%s touche la confiance, l'espace ou la politique : jamais en différé", a.ID)
	case strings.HasPrefix(a.ID, "core.project."):
		return fmt.Errorf("%s change l'état du projet : jamais en différé", a.ID)
	case a.ID == "core.secrets.apply":
		return fmt.Errorf("core.secrets.apply vise une révision précise des variables : jamais en différé")
	case a.ID == ActionConfig:
		return fmt.Errorf("%s vise un contenu précis du fichier (empreinte signée) : jamais en différé", a.ID)
	case a.ID == ActionAnnulation:
		return fmt.Errorf("%s retire un ordre planifié tout de suite : jamais en différé", a.ID)
	case a.ID == ActionOpposition:
		return fmt.Errorf("%s s'oppose à un ordre d'urgence pendant sa carence : jamais en différé", a.ID)
	case a.Irreversible:
		return fmt.Errorf("%s est déclarée irréversible : elle se signe au moment de l'exécuter, jamais en différé", a.ID)
	}
	return nil
}

// Catalogue renvoie la liste fermée des actions de l'agent : les actions du
// socle (exécutées par l'agent lui-même, Run nul) et celles du manifeste.
func (m *Manifeste) Catalogue() map[string]*Action {
	c := make(map[string]*Action, len(m.Actions)+3)
	for _, a := range socle(m) {
		c[a.ID] = a
	}
	for _, a := range m.Actions {
		c[a.ID] = a
	}
	return c
}

func motif(p string) *regexp.Regexp { return regexp.MustCompile(`^(?:` + p + `)$`) }

func socle(m *Manifeste) []*Action {
	idPasskey := &Param{
		Name: "credential_id", Label: "Passkey", Type: TypeString, Required: true,
		Pattern: reBase64URL, MaxLength: 1024, motif: motif(reBase64URL),
	}
	// Équipe (lot B) : membre de l'espace (identifiant opaque donné par le central). Absent dans
	// core.trust.add : la passkey est celle du propriétaire, comme avant le lot B.
	membre := func(requis bool) *Param {
		return &Param{Name: "member", Label: "Membre", Type: TypeString, Required: requis,
			Pattern: motifMembre, MaxLength: 32, motif: motif(motifMembre)}
	}
	// Domaine personnalisé (lot E) : RP ID d'un domaine de client (ops.client.com).
	rp := func(requis bool) *Param {
		return &Param{Name: "rp_id", Label: "Domaine", Type: TypeString, Required: requis,
			Pattern: webauthn.MotifRP, MaxLength: 253, motif: motif(webauthn.MotifRP)}
	}
	actions := []*Action{
		{
			ID: "core.trust.add", Label: "Ajouter une passkey de confiance", Level: Double,
			Params: []*Param{
				idPasskey,
				{Name: "alg", Label: "Algorithme", Type: TypeChoice, Required: true, Choices: []string{"ES256", "RS256"}},
				{Name: "public_key", Label: "Clé publique", Type: TypeString, Required: true,
					Pattern: reBase64URL, MaxLength: 2048, motif: motif(reBase64URL)},
				{Name: "label", Label: "Nom de l'appareil", Type: TypeString, Required: true, MaxLength: 64},
				membre(false),
				rp(false),
			},
		},
		{
			ID: "core.trust.remove", Label: "Retirer une passkey de confiance", Level: Single,
			Params: []*Param{idPasskey},
		},
		// Équipe (lot B) : environnements où un membre signe (liste séparée par des virgules ; absente :
		// nulle part, le membre peut seulement voir ou préparer). Deux appareils, comme un ajout.
		{
			ID: "core.member.set", Label: "Définir les droits de signature d'un membre", Level: Double,
			Description: "Le membre ne pourra signer que dans ces environnements, sur cet agent.",
			Params: []*Param{
				membre(true),
				{Name: "name", Label: "Nom du membre", Type: TypeString, Required: true, MaxLength: 64},
				{Name: "sign", Label: "Signe en", Type: TypeString, Required: false, Pattern: motifEnvs, MaxLength: 1024, motif: motif(motifEnvs)},
			},
			controle: func(v map[string]string) error {
				for _, e := range EnvsSignes(v["sign"]) {
					if !slices.Contains(m.Environments, e) {
						return fmt.Errorf("environnement %q inconnu", e)
					}
				}
				return nil
			},
		},
		{
			ID: "core.member.remove", Label: "Retirer un membre et ses passkeys", Level: Single,
			Description: "Toutes les passkeys du membre sortent de la liste de confiance de cet agent.",
			Params:      []*Param{membre(true)},
		},
		// Domaine personnalisé (lot E) : ce que l'agent accepte (RP ID et origines) ne change QUE par ces
		// ordres signés, jamais par le central seul. Ajouter : deux appareils, comme une passkey ; retirer :
		// un seul (cela ne fait que réduire ce qui est accepté).
		{
			ID: "core.rp.add", Label: "Accepter les signatures faites depuis un domaine", Level: Double,
			Description: "L'agent acceptera les passkeys créées sur ce domaine, depuis ces origines exactes. Elles ne signeront qu'une fois ajoutées à la liste de confiance.",
			Params: []*Param{
				rp(true),
				{Name: "origins", Label: "Origines", Type: TypeString, Required: true, Pattern: motifOrigines, MaxLength: 1024, motif: motif(motifOrigines)},
			},
			controle: func(v map[string]string) error { return webauthn.ControlerRP(v["rp_id"], Origines(v["origins"])) },
		},
		{
			ID: "core.rp.remove", Label: "Ne plus accepter un domaine", Level: Single,
			Description: "Le domaine et toutes les passkeys créées sur lui sortent de la liste de confiance de cet agent.",
			Params:      []*Param{rp(true)},
		},
	}
	if len(m.Services) > 0 {
		noms := make([]string, len(m.Services))
		for i, s := range m.Services {
			noms[i] = s.Name
		}
		actions = append(actions, &Action{
			ID: "core.service.restart", Label: "Redémarrer un service", Level: Single,
			Params: []*Param{{Name: "service", Label: "Service", Type: TypeChoice, Required: true, Choices: noms}},
		})
	}
	// Lot 3 : déploiement par l'agent. Une passkey suffit (décision D10) : c'est le commit
	// EXACT qui est signé, et le retour arrière doit rester immédiat.
	if apps := m.ServicesDeployables(); len(apps) > 0 {
		service := &Param{Name: "service", Label: "Service", Type: TypeChoice, Required: true, Choices: apps}
		actions = append(actions,
			&Action{
				ID: "core.deploy", Label: "Déployer un commit", Level: Single,
				Description: "Construit l'image sur le serveur à partir de ce commit, puis bascule le trafic une fois le contrôle de santé passé.",
				Params: []*Param{service, {Name: "commit", Label: "Commit", Type: TypeString, Required: true,
					Pattern: MotifCommit, MaxLength: 40, motif: motif(MotifCommit)}},
			},
			&Action{
				ID: "core.rollback", Label: "Revenir à la version précédente", Level: Single,
				Description: "Rebascule le trafic sur le conteneur précédent, sans reconstruire.",
				Params:      []*Param{service},
			},
		)
	}
	// Déploiement compose : déployer un commit de la branche déclarée, ou revenir à un commit déjà déployé.
	actions = append(actions, actionsCompose(m)...)
	// Cycle de vie (lot D) : résiliation de l'espace. Fermé, l'agent refuse tout ordre (même valablement
	// signé) sauf la réouverture ; la surveillance et les sauvegardes planifiées continuent, rien n'est effacé.
	actions = append(actions,
		&Action{ID: "core.space.close", Label: "Fermer l'espace sur cet agent (résiliation)", Level: Single, Params: []*Param{},
			Description: "L'espace Kantama est résilié : l'agent refuse ensuite tout ordre, sauf une réouverture signée. Les services et les sauvegardes ne sont pas touchés."},
		&Action{ID: "core.space.reopen", Label: "Rouvrir l'espace sur cet agent", Level: Single, Params: []*Param{},
			Description: "L'agent accepte de nouveau les ordres signés."},
	)
	// Lot I : politique de l'agent (gel, plages horaires, règles par environnement), appliquée par lui seul.
	// Serrer se signe à une passkey, desserrer à deux (core.policy.set : l'agent compare et exige deux appareils
	// si la nouvelle politique desserre quoi que ce soit). L'environnement gelé est celui de l'ordre (signé).
	actions = append(actions,
		&Action{ID: "core.freeze.set", Label: "Geler l'environnement", Level: Single,
			Description: "L'agent refuse tout ordre dans cet environnement jusqu'à la date signée, sauf les gestes de secours (revenir en arrière, redémarrer).",
			Params: []*Param{
				{Name: "until", Label: "Jusqu'au", Type: TypeInt, Required: true, Min: &unUn},
				{Name: "reason", Label: "Raison", Type: TypeString, Required: true, MaxLength: 120},
			}},
		&Action{ID: "core.freeze.lift", Label: "Lever le gel de l'environnement", Level: Double, Params: []*Param{},
			Description: "L'agent accepte de nouveau les ordres dans cet environnement, selon le reste de sa politique."},
		&Action{ID: "core.policy.set", Label: "Définir la politique de l'agent", Level: Single,
			Description: "Fuseau, plages horaires et règles par environnement, joints à l'ordre ; deux appareils si la nouvelle politique desserre quoi que ce soit.",
			Params: []*Param{{Name: "policy_sha256", Label: "Empreinte de la politique", Type: TypeString, Required: true,
				Pattern: MotifEmpreinteLot, MaxLength: 64, motif: motif(MotifEmpreinteLot)}}},
		&Action{ID: "core.policy.clear", Label: "Effacer la politique de l'agent", Level: Double, Params: []*Param{},
			Description: "Plus aucun gel, plage horaire ni règle sur cet agent."},
	)
	// Lot K : accepter l'état observé comme nouvelle référence de la dérive (gouvernance, deux appareils).
	actions = append(actions, actionAccepterDerive())
	// Mise à jour de l'agent : version et empreinte du binaire de CE système, signées ; l'agent refuse d'autres octets.
	actions = append(actions, &Action{ID: ActionMiseAJour, Label: "Mettre à jour l'agent", Level: Single,
		Description: "L'agent télécharge la version publiée, vérifie qu'elle a l'empreinte signée, l'essaie sur le kantama.yaml en place, la met à la place de l'ancienne (gardée) et se relance.",
		Params: []*Param{
			{Name: "version", Label: "Version", Type: TypeString, Required: true, Pattern: MotifVersion, MaxLength: 32, motif: motif(MotifVersion)},
			{Name: "sha256", Label: "Empreinte du binaire", Type: TypeString, Required: true, Pattern: MotifEmpreinteLot, MaxLength: 64, motif: motif(MotifEmpreinteLot)},
		}})
	// Lot J : annuler un ordre planifié pas encore exécuté (une passkey : annuler serre). L'agent le retire de sa file
	// AVANT le reçu ; jamais en différé, jamais jugé par la politique (on doit toujours pouvoir annuler).
	actions = append(actions, &Action{ID: ActionAnnulation, Label: "Annuler un ordre planifié", Level: Single,
		Description: "L'agent retire de sa file l'ordre planifié désigné, s'il ne s'est pas encore exécuté ; il ne s'exécutera jamais.",
		Params: []*Param{{Name: "order_id", Label: "Ordre planifié", Type: TypeString, Required: true,
			Pattern: motifOrdre, MaxLength: 64, motif: motif(motifOrdre)}}})
	// Lot L : s'opposer à un ordre d'urgence pendant son délai de carence (une passkey : s'opposer serre). L'agent inscrit
	// l'opposition AVANT le reçu ; l'ordre d'urgence visé, s'il arrive ensuite dans cet environnement, est refusé.
	actions = append(actions, &Action{ID: ActionOpposition, Label: "S'opposer à un ordre d'urgence", Level: Single,
		Description: "L'agent refusera l'ordre d'urgence désigné s'il arrive ensuite dans cet environnement.",
		Params: []*Param{{Name: "order_id", Label: "Ordre d'urgence", Type: TypeString, Required: true,
			Pattern: motifOrdre, MaxLength: 64, motif: motif(motifOrdre)}}})
	// Lot J : procédures déclarées (bloc procedures), signées en un seul ordre. Le niveau et les membres exigés sont
	// ceux de l'étape la plus exigeante (l'agent les calcule) ; « single » n'est ici qu'une valeur d'affichage.
	if len(m.Procedures) > 0 {
		ids := make([]string, len(m.Procedures))
		for i, p := range m.Procedures {
			ids[i] = p.ID
		}
		actions = append(actions, &Action{ID: ActionProcedure, Label: "Exécuter une procédure", Level: Single,
			Description: "Exécute dans l'ordre les étapes signées de la procédure ; s'arrête à la première en échec.",
			Params: []*Param{
				{Name: "procedure", Label: "Procédure", Type: TypeChoice, Required: true, Choices: ids},
				{Name: "procedure_sha256", Label: "Empreinte de la procédure", Type: TypeString, Required: true,
					Pattern: MotifEmpreinteLot, MaxLength: 64, motif: motif(MotifEmpreinteLot)},
			}})
	}
	// Lot J : attendre qu'un service réponde sain (sonde de santé déclarée), lecture seule ; utile en fin de procédure.
	if sondables := m.ServicesSondables(); len(sondables) > 0 {
		var cinq, dixMin int64 = 5, 600
		actions = append(actions, &Action{ID: ActionSonde, Label: "Attendre une sonde saine", Level: Single,
			Description: "Interroge la sonde de santé du service jusqu'à une réponse saine, ou échoue au bout du délai. Ne change rien.",
			Params: []*Param{
				{Name: "service", Label: "Service", Type: TypeChoice, Required: true, Choices: sondables},
				{Name: "timeout", Label: "Délai (secondes)", Type: TypeInt, Required: false, Min: &cinq, Max: &dixMin},
			}})
	}
	// Écrans fidèles (D84) : réglages du projet. Pause : l'agent refuse tout ordre sauf la reprise et
	// le retrait ; retrait : l'agent ne prend plus aucun ordre pour ce projet. Ni l'un ni l'autre ne
	// touche aux conteneurs ni aux sauvegardes.
	actions = append(actions,
		&Action{ID: "core.project.pause", Label: "Mettre le projet en pause", Level: Single, Params: []*Param{},
			Description: "L'agent refuse tout ordre ; la surveillance et les sauvegardes continuent. Réversible à tout moment."},
		&Action{ID: "core.project.resume", Label: "Reprendre le projet", Level: Single, Params: []*Param{},
			Description: "L'agent accepte de nouveau les ordres signés."},
		&Action{ID: "core.project.remove", Label: "Retirer le projet", Level: Double, Params: []*Param{},
			Description: "L'agent est détaché : plus aucun ordre pour ce projet. Les services ne s'arrêtent pas, les sauvegardes restent sur le serveur."},
	)
	// Lot 5 : variables et secrets, chiffrés de bout en bout (core.secrets.apply).
	if a := actionSecrets(m); a != nil {
		actions = append(actions, a)
	}
	// Lot 5 : sauvegardes et restauration d'essai (bloc backups).
	actions = append(actions, actionsSauvegardes(m)...)
	// Lot 6 : gestes sur les plateformes déclarées (bloc connectors).
	actions = append(actions, actionsConnecteurs(m)...)
	// Lot N7 : arrêter, démarrer, mettre à l'échelle un service compose.
	actions = append(actions, actionsConteneurs(m)...)
	// Lot N8 : fichiers de configuration modifiables (bloc config_files).
	if a := actionConfig(m); a != nil {
		actions = append(actions, a)
	}
	// Lot N3 : interrupteurs déclarés (bloc switches).
	if a := actionInterrupteur(m); a != nil {
		actions = append(actions, a)
	}
	// Lot 3b : prévisualisations par branche (services qui déclarent deploy.previews).
	return append(actions, actionsPrevisu(m)...)
}

// ActionMiseAJour : remplacer le binaire de l'agent par une version publiée (empreinte signée).
const ActionMiseAJour = "core.agent.update"

// MotifVersion : version publiée de l'agent (semver sans suffixe).
const MotifVersion = `[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}`

// ActionOpposition (lot L) : l'opposition à un ordre d'urgence pendant sa carence.
const ActionOpposition = "core.emergency.veto"

// MotifEmpreinteLot : SHA-256 hexadécimal (minuscules) des octets exacts d'un lot de variables chiffré.
const MotifEmpreinteLot = `[0-9a-f]{64}`

// EnvProtege : un environnement dont le nom commence par « prod » (production, prod-eu…) est protégé,
// comme l'affiche la console (cadenas). « preproduction » ou « staging » ne le sont pas.
func EnvProtege(env string) bool { return strings.HasPrefix(env, "prod") }

// actionSecrets : appliquer un lot de variables (ajouts, remplacements, suppressions) à un service dans
// un environnement. L'ordre ne porte que l'empreinte du lot chiffré : l'agent refuse un lot dont les
// octets diffèrent. Deux appareils dans un environnement protégé, un ailleurs (décision D33).
func actionSecrets(m *Manifeste) *Action {
	// Lot 6 : un connecteur est aussi une cible de variables (son jeton), même sans aucun service.
	noms := make([]string, 0, len(m.Services)+len(m.Connectors))
	for _, s := range m.Services {
		noms = append(noms, s.Name)
	}
	for _, c := range m.Connectors {
		noms = append(noms, c.Name)
	}
	// Lot N2 : une source de suivi qui déclare un jeton en est une aussi.
	for _, o := range m.Observability {
		if o.Token != "" {
			noms = append(noms, o.Name)
		}
	}
	// Assistant de diagnostic : sa clé de l'API Anthropic est une cible de variables.
	if m.AssistantActif() {
		noms = append(noms, CibleAssistant)
	}
	// Copies hors site : la clé secrète du stockage S3 est une cible de variables.
	for _, h := range m.Offsite {
		noms = append(noms, h.Name)
	}
	if len(noms) == 0 {
		return nil
	}
	niveaux := map[string]string{}
	for _, e := range m.Environments {
		niveaux[e] = Single
		if EnvProtege(e) {
			niveaux[e] = Double
		}
	}
	return &Action{
		ID: "core.secrets.apply", Label: "Appliquer un lot de variables", Level: Single, Levels: niveaux,
		Description: "Déchiffre le lot sur le serveur, écrit le fichier de variables du service, puis le redémarre.",
		Params: []*Param{
			{Name: "service", Label: "Service ou connecteur", Type: TypeChoice, Required: true, Choices: noms},
			{Name: "batch", Label: "Empreinte du lot chiffré", Type: TypeString, Required: true,
				Pattern: MotifEmpreinteLot, MaxLength: 64, motif: motif(MotifEmpreinteLot)},
		},
	}
}
