package manifeste

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Déploiement compose : un projet docker compose EXISTANT (la production telle qu'elle est, derrière son propre
// frontal) se met à jour par un ordre signé « core.compose.deploy » au lieu de la commande tapée à la main
// (`git pull && docker compose … up -d --build <services>`). Le manifeste dit où est le code (bloc `source`), quels
// services se reconstruisent (`build: true` sur un service compose) et quels gestes suivent le déploiement
// (`after_deploy` : des actions déclarées, comme `nginx.reload`).

// Actions du socle du déploiement compose.
const (
	ActionComposeDeploy = "core.compose.deploy"
	// ActionComposeRollback : revenir à un commit déjà déployé (geste de secours : permis pendant un gel).
	ActionComposeRollback = "core.compose.rollback"
)

const (
	gestesApresMax     = 8
	fetchDefaut        = 5 * time.Minute
	santeDefaut        = 5 * time.Minute
	remoteDefaut       = "origin"
	motifServicesListe = `[a-z][a-z0-9_-]*(?:,[a-z][a-z0-9_-]*)*`
	motifActionsListe  = `[a-z][a-z0-9_.]*(?:,[a-z][a-z0-9_.]*)*`
)

var (
	reRemote = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	reAbsolu = regexp.MustCompile(`^(/|[A-Za-z]:[\\/])`)
)

// Source : où est le code d'un projet compose et comment il se déploie.
type Source struct {
	Path   string `yaml:"path"`   // clone de travail sur le serveur (chemin absolu), ex. /opt/kaloum-shop
	Branch string `yaml:"branch"` // seuls les commits de <remote>/<branch> se déploient
	Remote string `yaml:"remote"` // défaut « origin »
	// Env : l'environnement où le déploiement se signe (celui que la politique gèle). Facultatif s'il n'y en a qu'un.
	Env string `yaml:"env"`
	// AfterDeploy : actions déclarées lancées après un déploiement sain (sans paramètre), dans l'ordre.
	AfterDeploy []string `yaml:"after_deploy"`
	// FetchEvery : `git fetch` périodique, pour proposer les derniers commits (défaut 5m, de 1m à 24h).
	FetchEvery string `yaml:"fetch_every"`
	// HealthTimeout : attente maximale de l'état sain des services reconstruits (défaut 5m, de 10s à 30m).
	HealthTimeout string `yaml:"health_timeout"`
	// Watch (déploiement préparé à partir de Git) : l'agent suit la branche sur GitHub et propose le prochain
	// déploiement. Rien ne part sans signature : le central ne fait que présenter la proposition.
	Watch *Watch `yaml:"watch"`
	// Smoke : tests de fumée après un déploiement réussi (et à la demande depuis la console).
	Smoke *Smoke `yaml:"smoke"`

	fetch, sante time.Duration
}

// Watch : suivi de la branche déployée sur GitHub, avec le jeton d'un connecteur github que l'agent détient déjà.
type Watch struct {
	GitHub    string `yaml:"github"`    // nom du connecteur github (bloc connectors)
	Repo      string `yaml:"repo"`      // owner/name ; facultatif : celui du connecteur
	Interval  string `yaml:"interval"`  // défaut 2m, de 1m à 1h
	Procedure string `yaml:"procedure"` // procédure (bloc procedures) qui porte core.compose.deploy

	intervalle time.Duration
}

// Intervalle : période de lecture de GitHub.
func (w *Watch) Intervalle() time.Duration { return w.intervalle }

const (
	watchDefaut = 2 * time.Minute
	watchMin    = time.Minute
	watchMax    = time.Hour
)

// validerWatch : après les connecteurs et les procédures (il cite les deux).
func (m *Manifeste) validerWatch() error {
	if m.Source == nil || m.Source.Watch == nil {
		return nil
	}
	w := m.Source.Watch
	c := m.ConnecteurNomme(w.GitHub)
	if c == nil || c.Provider != GitHub {
		return echec("source.watch.github %q : connecteur github déclaré attendu (bloc connectors)", w.GitHub)
	}
	if w.Repo == "" {
		w.Repo = c.Repo
	}
	if !strings.EqualFold(w.Repo, c.Repo) {
		return echec("source.watch.repo %q : le connecteur %q vise %q (son jeton ne lit que ce dépôt)", w.Repo, c.Name, c.Repo)
	}
	if w.Interval == "" {
		w.intervalle = watchDefaut
	} else {
		d, err := time.ParseDuration(w.Interval)
		if err != nil || d < watchMin || d > watchMax {
			return echec("source.watch.interval %q invalide (de %s à %s)", w.Interval, watchMin, watchMax)
		}
		w.intervalle = d
	}
	p := m.ProcedureNommee(w.Procedure)
	if p == nil {
		return echec("source.watch.procedure %q : procédure déclarée attendue (bloc procedures)", w.Procedure)
	}
	if len(p.Environments) > 0 && !slices.Contains(p.Environments, m.Source.Env) {
		return echec("source.watch.procedure %q : elle ne vise pas %s (source.env)", w.Procedure, m.Source.Env)
	}
	for _, e := range p.Steps {
		if e.Action == ActionComposeDeploy {
			return nil
		}
	}
	return echec("source.watch.procedure %q : aucune étape %s", w.Procedure, ActionComposeDeploy)
}

// Fetch : intervalle du `git fetch` périodique.
func (s *Source) Fetch() time.Duration { return s.fetch }

// Sante : attente maximale de l'état sain après la reconstruction.
func (s *Source) Sante() time.Duration { return s.sante }

// ServicesBuild : services compose qui se reconstruisent au déploiement (`build: true`), dans l'ordre du manifeste.
func (m *Manifeste) ServicesBuild() []string {
	noms := []string{}
	for _, s := range m.Services {
		if s.Build {
			noms = append(noms, s.Name)
		}
	}
	return noms
}

func duree(v string, defaut, min, max time.Duration, cle string) (time.Duration, error) {
	if v == "" {
		return defaut, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil || d < min || d > max {
		return 0, echec("source.%s %q invalide (de %s à %s)", cle, v, min, max)
	}
	return d, nil
}

// validerSource : appelé après les services et les actions (les gestes après déploiement sont des actions déclarées).
func (m *Manifeste) validerSource() error {
	build := m.ServicesBuild()
	s := m.Source
	if s == nil {
		if len(build) > 0 {
			return echec("service %q : build demande un bloc source (où est le code)", build[0])
		}
		return nil
	}
	if !reAbsolu.MatchString(s.Path) || strings.ContainsAny(s.Path, "\x00\n\r") || strings.HasPrefix(s.Path, "-") {
		return echec("source.path doit être un chemin absolu sur le serveur (le clone de travail)")
	}
	if !reBranche.MatchString(s.Branch) || strings.Contains(s.Branch, "..") || strings.HasSuffix(s.Branch, "/") || strings.HasSuffix(s.Branch, ".lock") {
		return echec("source.branch %q invalide", s.Branch)
	}
	if s.Remote == "" {
		s.Remote = remoteDefaut
	}
	if !reRemote.MatchString(s.Remote) {
		return echec("source.remote %q invalide", s.Remote)
	}
	if s.Env == "" {
		if len(m.Environments) != 1 {
			return echec("source.env obligatoire : le manifeste déclare plusieurs environnements")
		}
		s.Env = m.Environments[0]
	}
	if !slices.Contains(m.Environments, s.Env) {
		return echec("source.env %q inconnu", s.Env)
	}
	var err error
	if s.fetch, err = duree(s.FetchEvery, fetchDefaut, time.Minute, 24*time.Hour, "fetch_every"); err != nil {
		return err
	}
	if s.sante, err = duree(s.HealthTimeout, santeDefaut, 10*time.Second, 30*time.Minute, "health_timeout"); err != nil {
		return err
	}
	if len(build) == 0 {
		return echec("source : aucun service compose avec build: true (rien à déployer)")
	}
	// Une seule commande `docker compose up` reconstruit les services choisis : ils partagent la même pile.
	premier := m.ServiceNomme(build[0])
	for _, n := range build[1:] {
		sv := m.ServiceNomme(n)
		if !slices.Equal(sv.Compose, premier.Compose) || !slices.Equal(sv.EnvFile, premier.EnvFile) {
			return echec("service %q : build demande les mêmes fichiers compose et env_file que %q (une seule pile)", n, premier.Name)
		}
	}
	if len(s.AfterDeploy) > gestesApresMax {
		return echec("source.after_deploy : au plus %d gestes", gestesApresMax)
	}
	for i, id := range s.AfterDeploy {
		if slices.Contains(s.AfterDeploy[:i], id) {
			return echec("source.after_deploy : %q en double", id)
		}
		var a *Action
		for _, x := range m.Actions {
			if x.ID == id {
				a = x
			}
		}
		if a == nil {
			return echec("source.after_deploy : %q n'est pas une action déclarée (bloc actions)", id)
		}
		// Le geste s'exécute sous la signature du déploiement (une passkey, D10) : il ne doit rien exiger de plus.
		switch {
		case a.Level != Single || a.SignatairesEn(s.Env) != 1:
			return echec("source.after_deploy : %q exige plus d'une signature ; un geste après déploiement se signe avec le déploiement", id)
		case a.Irreversible:
			return echec("source.after_deploy : %q est irréversible ; elle se signe seule", id)
		case !a.DisponibleEn(s.Env):
			return echec("source.after_deploy : %q n'est pas disponible en %s", id, s.Env)
		}
		for _, p := range a.Params {
			if p.Required || p.Unusual != nil {
				return echec("source.after_deploy : %q a des paramètres ; un geste après déploiement se lance sans paramètre", id)
			}
		}
	}
	return s.Smoke.valider()
}

// Smoke : tests de fumée, lancés par l'agent depuis le serveur après un déploiement compose réussi (et à la demande).
// Ils ne reviennent jamais en arrière seuls : un échec ouvre une alerte et propose le retour arrière, à signer.
type Smoke struct {
	Retries int          `yaml:"retries"` // essais par vérification (défaut 3) : laisser chauffer les services
	Delay   string       `yaml:"delay"`   // attente entre deux essais (défaut 10s, de 1s à 2m)
	Checks  []SmokeCheck `yaml:"checks"`

	delai time.Duration
}

// SmokeCheck : une adresse à appeler, le code HTTP attendu et, au besoin, un texte que la réponse doit contenir.
type SmokeCheck struct {
	Name     string `yaml:"name"`
	URL      string `yaml:"url"`
	Expect   int    `yaml:"expect"`   // défaut 200
	Contains string `yaml:"contains"` // facultatif
	Timeout  string `yaml:"timeout"`  // défaut 10s, de 1s à 60s

	delai time.Duration
}

// Delai : attente entre deux essais.
func (s *Smoke) Delai() time.Duration { return s.delai }

// Delai : délai d'un appel.
func (c *SmokeCheck) Delai() time.Duration { return c.delai }

const (
	smokeMax         = 20
	smokeEssais      = 3
	smokeAttente     = 10 * time.Second
	smokeDelaiDefaut = 10 * time.Second
	smokeContainsMax = 200
)

var (
	reSmokeNom = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,47}$`)
	reSmokeURL = regexp.MustCompile(`^https?://[^\s/?#@]+(/[^\s#]*)?$`)
)

func (s *Smoke) valider() error {
	if s == nil {
		return nil
	}
	if len(s.Checks) == 0 || len(s.Checks) > smokeMax {
		return echec("source.smoke.checks : de 1 à %d vérifications", smokeMax)
	}
	if s.Retries == 0 {
		s.Retries = smokeEssais
	}
	if s.Retries < 1 || s.Retries > 10 {
		return echec("source.smoke.retries %d invalide (de 1 à 10)", s.Retries)
	}
	var err error
	if s.delai, err = dureeEntre(s.Delay, smokeAttente, time.Second, 2*time.Minute, "source.smoke.delay"); err != nil {
		return err
	}
	vus := map[string]bool{}
	for i := range s.Checks {
		c := &s.Checks[i]
		if !reSmokeNom.MatchString(c.Name) || vus[c.Name] {
			return echec("source.smoke.checks[%d].name %q invalide ou en double", i, c.Name)
		}
		vus[c.Name] = true
		// Pas d'identifiants dans l'adresse (user:pass@) : ils finiraient dans le reçu signé.
		if !reSmokeURL.MatchString(c.URL) {
			return echec("source.smoke.checks[%d].url %q : adresse http(s) attendue, sans identifiants", i, c.URL)
		}
		if c.Expect == 0 {
			c.Expect = 200
		}
		if c.Expect < 100 || c.Expect > 599 {
			return echec("source.smoke.checks[%d].expect %d invalide", i, c.Expect)
		}
		if len(c.Contains) > smokeContainsMax || strings.ContainsAny(c.Contains, "\x00\n\r") {
			return echec("source.smoke.checks[%d].contains : %d caractères au plus, sur une ligne", i, smokeContainsMax)
		}
		if c.delai, err = dureeEntre(c.Timeout, smokeDelaiDefaut, time.Second, time.Minute, fmt.Sprintf("source.smoke.checks[%d].timeout", i)); err != nil {
			return err
		}
	}
	return nil
}

func dureeEntre(v string, defaut, min, max time.Duration, cle string) (time.Duration, error) {
	if v == "" {
		return defaut, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil || d < min || d > max {
		return 0, echec("%s %q invalide (de %s à %s)", cle, v, min, max)
	}
	return d, nil
}

// actionsCompose : déployer un commit (et revenir à un commit déjà déployé) avec les services choisis. Une passkey
// suffit (D10, comme core.deploy) : le commit EXACT, les services et les gestes après déploiement sont signés.
func actionsCompose(m *Manifeste) []*Action {
	s := m.Source
	if s == nil {
		return nil
	}
	build := m.ServicesBuild()
	apres := strings.Join(s.AfterDeploy, ",")
	controle := func(v map[string]string) error {
		vus := map[string]bool{}
		for _, n := range strings.Split(v["services"], ",") {
			if !slices.Contains(build, n) {
				return fmt.Errorf("service %q : pas de build: true dans kantama.yaml", n)
			}
			if vus[n] {
				return fmt.Errorf("service %q en double", n)
			}
			vus[n] = true
		}
		if v["after_deploy"] != apres {
			return fmt.Errorf("gestes après déploiement %q, kantama.yaml déclare %q", v["after_deploy"], apres)
		}
		return nil
	}
	params := func() []*Param {
		// « Après le déploiement » n'admet qu'une valeur : celle de kantama.yaml. Déclarée en choix unique et
		// obligatoire, la console la pré-remplit et rien d'autre ne peut être saisi (une faute de frappe,
		// « ngnix.reload », faisait refuser tout l'ordre). Sans geste déclaré : champ texte facultatif, à laisser vide.
		apresDeploiement := &Param{Name: "after_deploy", Label: "Après le déploiement", Type: TypeString, Required: false, Pattern: motifActionsListe, MaxLength: 1024, motif: motif(motifActionsListe)}
		if apres != "" {
			apresDeploiement = &Param{Name: "after_deploy", Label: "Après le déploiement", Type: TypeChoice, Required: true, Choices: []string{apres}}
		}
		return []*Param{
			{Name: "commit", Label: "Commit", Type: TypeString, Required: true, Pattern: MotifCommit, MaxLength: 40, motif: motif(MotifCommit)},
			{Name: "services", Label: "Services reconstruits", Type: TypeString, Required: true, Pattern: motifServicesListe, MaxLength: 4096, motif: motif(motifServicesListe)},
			apresDeploiement,
		}
	}
	envs := []string{s.Env}
	return []*Action{
		{ID: ActionComposeDeploy, Label: "Déployer un commit (compose)", Level: Single, Environments: envs, Params: params(), controle: controle,
			Description: fmt.Sprintf("Place %s sur ce commit de %s/%s, reconstruit les services choisis, attend qu'ils soient sains, puis lance les gestes après déploiement.", s.Path, s.Remote, s.Branch)},
		{ID: ActionComposeRollback, Label: "Revenir à un commit déjà déployé (compose)", Level: Single, Environments: envs, Params: params(), controle: controle,
			Description: fmt.Sprintf("Replace %s sur un commit déjà déployé, reconstruit les services choisis, attend qu'ils soient sains, puis lance les gestes après déploiement.", s.Path)},
	}
}

// ServicesListe : la liste signée « a,b,c » des services d'un ordre compose.
func ServicesListe(v string) []string {
	if v == "" {
		return []string{}
	}
	return strings.Split(v, ",")
}
