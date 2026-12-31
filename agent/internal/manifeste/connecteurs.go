package manifeste

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// Connecteurs de plateformes (lot 6).
//
//	connectors:
//	  - name: front                 # identifiant du connecteur (distinct des services)
//	    provider: vercel            # vercel | cloudflare | supabase | eas | github (liste fermée)
//	    env: production             # environnement où vit son jeton et où se signent ses actions (défaut : le premier)
//	    token: VERCEL_TOKEN         # nom de la variable secrète qui porte le jeton (page Variables, cible « front »)
//	    project: prj_8Kq…           # vercel : id ou nom du projet ; supabase : ref du projet
//	    team: team_X1…              # vercel : équipe (facultatif)
//	    costs: api                  # vercel : lire les coûts par l'API de facturation ; github : org:<org> ou user:<nom>
//	  - {name: dns, provider: cloudflare, token: CF_TOKEN, zones: [exemple.com]}
//	  - {name: mobile, provider: eas, token: EXPO_TOKEN, app: 1f0c…-uuid}
//	  - {name: depot, provider: github, token: GH_TOKEN, repo: vous/projet, workflows: [deploy.yml]}
//
// Le jeton n'est JAMAIS écrit ici : seul son nom l'est. Sa valeur passe par les variables chiffrées de
// bout en bout (lot 5) et c'est l'agent qui appelle l'API, à une adresse FIXE par fournisseur : aucune
// URL n'est lue dans ce fichier ni reçue du central.
type Connector struct {
	Name      string   `yaml:"name"`
	Label     string   `yaml:"label"`
	Provider  string   `yaml:"provider"`
	Env       string   `yaml:"env"`
	Token     string   `yaml:"token"`
	Project   string   `yaml:"project"`
	Team      string   `yaml:"team"`
	Zones     []string `yaml:"zones"`
	App       string   `yaml:"app"`
	Repo      string   `yaml:"repo"`
	Workflows []string `yaml:"workflows"`
	Costs     string   `yaml:"costs"`
	// Server (lot N5, hetzner) : identifiant ou nom du serveur Hetzner Cloud lu et touché, et lui seul.
	Server string `yaml:"server"`
}

// Fournisseurs pris en charge (liste fermée).
const (
	Vercel     = "vercel"
	Cloudflare = "cloudflare"
	Supabase   = "supabase"
	EAS        = "eas"
	GitHub     = "github"
	Hetzner    = "hetzner" // lot N5
)

// Fournisseurs : la liste fermée, dans l'ordre d'affichage.
var Fournisseurs = []string{Vercel, Cloudflare, Supabase, EAS, GitHub, Hetzner}

const connecteursMax = 20

// Motifs (exportés : l'agent revérifie les valeurs relues dans les réponses des API avant de s'en servir).
const (
	MotifNomConnecteur     = `[a-z][a-z0-9_-]{0,31}`
	MotifDeploiementVercel = `dpl_[A-Za-z0-9]{1,64}`
	MotifRunGitHub         = `[0-9]{1,20}`
	// MotifBrancheSure : nom de branche ou d'étiquette Git sans option ni « .. » (dispatch d'un workflow).
	MotifBrancheSure = `[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}`
	// MotifImageHetzner : identifiant numérique d'une image (snapshot) Hetzner Cloud.
	MotifImageHetzner = `[0-9]{1,15}`
	// MotifDescriptionSnapshot : description d'un snapshot (lettres, chiffres, espaces et ponctuation simple).
	MotifDescriptionSnapshot = `[\p{L}\p{N} _.:/()-]{1,80}`
	// MotifZone : nom de domaine d'une zone Cloudflare.
	MotifZone = `([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}`
)

var (
	reNomConnecteur = regexp.MustCompile(`^` + MotifNomConnecteur + `$`)
	reNomVariable   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	reProjetVercel  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$`)
	reEquipeVercel  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$`)
	reRefSupabase   = regexp.MustCompile(`^[a-z]{20}$`)
	reAppEAS        = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	reDepotGitHub   = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9_.-]{1,100}$`)
	reWorkflow      = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.ya?ml$`)
	reZone          = regexp.MustCompile(`^` + MotifZone + `$`)
	reCoutsGitHub   = regexp.MustCompile(`^(org|user):[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$`)
	reServeurHz     = regexp.MustCompile(`^([0-9]{1,15}|[a-z0-9][a-z0-9.-]{0,62})$`)
	reImageHz       = regexp.MustCompile(`^` + MotifImageHetzner + `$`)
)

// champs : ce que chaque fournisseur accepte en plus de name, label, provider, env et token.
func (c *Connector) champsInterdits(permis ...string) error {
	presents := map[string]bool{
		"project": c.Project != "", "team": c.Team != "", "zones": len(c.Zones) > 0, "app": c.App != "",
		"repo": c.Repo != "", "workflows": len(c.Workflows) > 0, "costs": c.Costs != "", "server": c.Server != "",
	}
	for _, k := range []string{"project", "team", "zones", "app", "repo", "workflows", "costs", "server"} {
		if presents[k] && !slices.Contains(permis, k) {
			return echec("connecteur %q : %s n'a pas de sens pour %s", c.Name, k, c.Provider)
		}
	}
	return nil
}

func (c *Connector) valider(m *Manifeste, services, noms map[string]bool) error {
	if !reNomConnecteur.MatchString(c.Name) {
		return echec("connecteur %q : nom invalide (minuscules, chiffres, - et _)", c.Name)
	}
	if noms[c.Name] {
		return echec("connecteur %q en double", c.Name)
	}
	if services[c.Name] {
		// Le jeton vit dans les variables sous le nom du connecteur : il ne doit pas se confondre avec un service.
		return echec("connecteur %q : un service porte déjà ce nom", c.Name)
	}
	noms[c.Name] = true
	if len(c.Label) > 80 {
		return echec("connecteur %q : label trop long", c.Name)
	}
	if c.Env == "" {
		c.Env = m.Environments[0]
	}
	if !slices.Contains(m.Environments, c.Env) {
		return echec("connecteur %q : environnement %q inconnu", c.Name, c.Env)
	}
	if !reNomVariable.MatchString(c.Token) || strings.HasPrefix(strings.ToUpper(c.Token), "KANTAMA_") {
		return echec("connecteur %q : token doit être le NOM d'une variable (lettres, chiffres, _), jamais sa valeur", c.Name)
	}
	switch c.Provider {
	case Vercel:
		if err := c.champsInterdits("project", "team", "costs"); err != nil {
			return err
		}
		if !reProjetVercel.MatchString(c.Project) {
			return echec("connecteur %q : project (id ou nom du projet Vercel) obligatoire", c.Name)
		}
		if c.Team != "" && !reEquipeVercel.MatchString(c.Team) {
			return echec("connecteur %q : team invalide", c.Name)
		}
		if c.Costs != "" && c.Costs != "api" {
			return echec("connecteur %q : costs vaut « api » pour Vercel (API de facturation)", c.Name)
		}
	case Cloudflare:
		if err := c.champsInterdits("zones"); err != nil {
			return err
		}
		if len(c.Zones) > 20 {
			return echec("connecteur %q : au plus 20 zones", c.Name)
		}
		for i, z := range c.Zones {
			if !reZone.MatchString(z) || len(z) > 253 || slices.Contains(c.Zones[:i], z) {
				return echec("connecteur %q : zone %q invalide ou en double", c.Name, z)
			}
		}
	case Supabase:
		if err := c.champsInterdits("project"); err != nil {
			return err
		}
		if !reRefSupabase.MatchString(c.Project) {
			return echec("connecteur %q : project doit être la ref du projet Supabase (20 lettres minuscules)", c.Name)
		}
	case EAS:
		if err := c.champsInterdits("app"); err != nil {
			return err
		}
		if !reAppEAS.MatchString(c.App) {
			return echec("connecteur %q : app doit être l'identifiant (UUID) de l'application Expo", c.Name)
		}
	case GitHub:
		if err := c.champsInterdits("repo", "workflows", "costs"); err != nil {
			return err
		}
		if !reDepotGitHub.MatchString(c.Repo) || strings.Contains(c.Repo, "..") {
			return echec("connecteur %q : repo attendu sous la forme propriétaire/dépôt", c.Name)
		}
		if len(c.Workflows) > 20 {
			return echec("connecteur %q : au plus 20 workflows", c.Name)
		}
		for i, w := range c.Workflows {
			if !reWorkflow.MatchString(w) || slices.Contains(c.Workflows[:i], w) {
				return echec("connecteur %q : workflow %q invalide (nom de fichier .yml) ou en double", c.Name, w)
			}
		}
		if c.Costs != "" && !reCoutsGitHub.MatchString(c.Costs) {
			return echec("connecteur %q : costs vaut org:<organisation> ou user:<compte> pour GitHub", c.Name)
		}
	case Hetzner:
		if err := c.champsInterdits("server", "costs"); err != nil {
			return err
		}
		if c.Costs != "" && c.Costs != "catalogue" {
			return echec("connecteur %q : costs vaut « catalogue » pour Hetzner (prix mensuel du type de serveur, pas une facture)", c.Name)
		}
		if !reServeurHz.MatchString(c.Server) {
			return echec("connecteur %q : server doit être l'identifiant ou le nom du serveur Hetzner Cloud", c.Name)
		}
	default:
		return echec("connecteur %q : provider %q non pris en charge (%s)", c.Name, c.Provider, strings.Join(Fournisseurs, ", "))
	}
	return nil
}

// ConnecteurNomme renvoie le connecteur déclaré sous ce nom (nil sinon).
func (m *Manifeste) ConnecteurNomme(nom string) *Connector {
	for _, c := range m.Connectors {
		if c.Name == nom {
			return c
		}
	}
	return nil
}

// connecteursDe : les noms des connecteurs d'un fournisseur (filtre facultatif).
func (m *Manifeste) connecteursDe(fournisseur string, garder func(*Connector) bool) (noms, envs []string) {
	for _, c := range m.Connectors {
		if c.Provider == fournisseur && (garder == nil || garder(c)) {
			noms = append(noms, c.Name)
			if !slices.Contains(envs, c.Env) {
				envs = append(envs, c.Env)
			}
		}
	}
	return noms, envs
}

// niveauxProteges : deux appareils dans un environnement protégé (prod…), un ailleurs.
func niveauxProteges(envs []string) map[string]string {
	n := map[string]string{}
	for _, e := range envs {
		n[e] = Single
		if EnvProtege(e) {
			n[e] = Double
		}
	}
	return n
}

// actionsConnecteurs : la liste fermée des gestes sur les plateformes (lot 6). Aucun n'est destructif
// (ni suppression de projet, de zone, de base). L'action n'existe que si un connecteur du fournisseur est
// déclaré, et ne se signe que dans l'environnement de ce connecteur (vérifié par l'agent avant le reçu).
// Niveaux (décision D54, provisoire) : deux appareils en production pour ce qui change ce que le public
// reçoit ou exécute du code (redéployer, promouvoir, lancer ou relancer un workflow) ; une signature pour
// la purge du cache, qui ne perd rien et ne lance rien (le cache se reconstitue depuis l'origine).
func actionsConnecteurs(m *Manifeste) []*Action {
	var actions []*Action
	choix := func(noms []string) *Param {
		return &Param{Name: "connector", Label: "Connecteur", Type: TypeChoice, Required: true, Choices: noms}
	}
	if noms, envs := m.connecteursDe(Vercel, nil); len(noms) > 0 {
		dep := func() *Param {
			return &Param{Name: "deployment", Label: "Déploiement", Type: TypeString, Required: true,
				Pattern: MotifDeploiementVercel, MaxLength: 68, motif: motif(MotifDeploiementVercel)}
		}
		actions = append(actions,
			&Action{ID: "core.vercel.redeploy", Label: "Redéployer sur Vercel", Level: Single, Levels: niveauxProteges(envs), Environments: envs,
				Description: "Demande à Vercel un nouveau déploiement à partir de ce déploiement (mêmes réglages, nouveau build).",
				Params:      []*Param{choix(noms), dep()}},
			&Action{ID: "core.vercel.promote", Label: "Promouvoir en production sur Vercel", Level: Single, Levels: niveauxProteges(envs), Environments: envs,
				Description: "Fait pointer les domaines de production du projet vers ce déploiement, sans reconstruire.",
				Params:      []*Param{choix(noms), dep()}},
		)
	}
	if noms, envs := m.connecteursDe(Cloudflare, nil); len(noms) > 0 {
		actions = append(actions, &Action{ID: "core.cloudflare.purge", Label: "Purger le cache Cloudflare", Level: Single, Environments: envs,
			Description: "Vide tout le cache de la zone (purge_everything). Les visiteurs rechargent depuis l'origine.",
			Params: []*Param{choix(noms), {Name: "zone", Label: "Zone", Type: TypeString, Required: true,
				Pattern: MotifZone, MaxLength: 253, motif: motif(MotifZone)}}})
	}
	if noms, envs := m.connecteursDe(GitHub, nil); len(noms) > 0 {
		actions = append(actions, &Action{ID: "core.github.rerun", Label: "Relancer un workflow GitHub", Level: Single, Levels: niveauxProteges(envs), Environments: envs,
			Description: "Relance une exécution de GitHub Actions : en entier, ou seulement ses tâches en échec.",
			Params: []*Param{choix(noms), {Name: "run", Label: "Exécution", Type: TypeString, Required: true,
				Pattern: MotifRunGitHub, MaxLength: 20, motif: motif(MotifRunGitHub)},
				{Name: "mode", Label: "Relancer", Type: TypeChoice, Required: true, Choices: []string{"all", "failed"}}}})
		var workflows []string
		for _, c := range m.Connectors {
			if c.Provider == GitHub {
				for _, w := range c.Workflows {
					if !slices.Contains(workflows, w) {
						workflows = append(workflows, w)
					}
				}
			}
		}
		if wn, wenvs := m.connecteursDe(GitHub, func(c *Connector) bool { return len(c.Workflows) > 0 }); len(wn) > 0 {
			a := &Action{ID: "core.github.dispatch", Label: "Lancer un workflow GitHub", Level: Single, Levels: niveauxProteges(wenvs), Environments: wenvs,
				Description: "Déclenche un workflow déclaré (workflow_dispatch) sur une branche ou une étiquette.",
				Params: []*Param{choix(wn), {Name: "workflow", Label: "Workflow", Type: TypeChoice, Required: true, Choices: workflows},
					{Name: "ref", Label: "Branche ou étiquette", Type: TypeString, Required: true, Pattern: MotifBrancheSure, MaxLength: 200, motif: motif(MotifBrancheSure)}}}
			a.controle = func(v map[string]string) error {
				c := m.ConnecteurNomme(v["connector"])
				if c == nil || !slices.Contains(c.Workflows, v["workflow"]) {
					return fmt.Errorf("le workflow %q n'est pas déclaré pour ce connecteur", v["workflow"])
				}
				if strings.Contains(v["ref"], "..") || strings.HasSuffix(v["ref"], "/") || strings.HasSuffix(v["ref"], ".lock") {
					return fmt.Errorf("référence %q refusée", v["ref"])
				}
				return nil
			}
			actions = append(actions, a)
		}
	}
	// Lot N5 : Hetzner Cloud. Prendre un snapshot ne retire rien (une passkey) ; en supprimer un efface une copie (deux
	// appareils, partout). Ni arrêt, ni reconstruction, ni suppression du serveur : ces gestes n'existent pas ici.
	if noms, envs := m.connecteursDe(Hetzner, nil); len(noms) > 0 {
		double := map[string]string{}
		for _, e := range envs {
			double[e] = Double
		}
		actions = append(actions,
			&Action{ID: "core.hetzner.snapshot", Label: "Prendre un snapshot Hetzner", Level: Single, Environments: envs,
				Description: "Crée un snapshot (image complète du disque) du serveur Hetzner déclaré ; facturé par Hetzner selon sa taille.",
				Params: []*Param{choix(noms), {Name: "description", Label: "Description", Type: TypeString, Required: false,
					Pattern: MotifDescriptionSnapshot, MaxLength: 80, motif: motif(MotifDescriptionSnapshot)}}},
			&Action{ID: "core.hetzner.snapshot_delete", Label: "Supprimer un snapshot Hetzner", Level: Double, Levels: double, Environments: envs,
				Description:  "Supprime un snapshot créé depuis le serveur déclaré (revérifié par l'agent avant la suppression). Irréversible.",
				Irreversible: true,
				Params: []*Param{choix(noms), {Name: "image", Label: "Snapshot", Type: TypeString, Required: true,
					Pattern: MotifImageHetzner, MaxLength: 15, motif: motif(MotifImageHetzner)}}},
		)
	}
	// Garde-fou commun : le connecteur choisi doit être du bon fournisseur (les choix le garantissent déjà).
	for _, a := range actions {
		fournisseur := strings.Split(a.ID, ".")[1]
		precedent := a.controle
		a.controle = func(v map[string]string) error {
			if c := m.ConnecteurNomme(v["connector"]); c == nil || c.Provider != fournisseur {
				return fmt.Errorf("connecteur %q : pas un connecteur %s", v["connector"], fournisseur)
			}
			if precedent != nil {
				return precedent(v)
			}
			return nil
		}
	}
	return actions
}
