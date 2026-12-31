// Package actions exécute sur le serveur les actions métier déclarées dans kantama.yaml, et
// l'action du socle « core.service.restart » (lot 4).
//
//   - service « compose » : docker compose --project-directory <dossier> -f <compose>… exec -T <service> <argv>
//   - service « app » (lot 3) : docker exec <conteneur en ligne dans l'environnement de l'ordre> <argv>
//
// La commande est TOUJOURS passée en argv, jamais à un shell : un paramètre remplace un élément
// entier de la commande déclarée (manifeste.Action.Argv), il reste un seul argument quoi qu'il
// contienne (« ; rm -rf / » compris).
//
// Délai (run.timeout) : à l'échéance, SIGTERM aux processus de la commande DANS le conteneur, puis
// SIGKILL après un délai de grâce. Tuer le client « docker exec » ne suffirait pas : le processus
// lancé dans le conteneur continuerait. Pour les retrouver sans rien exiger de l'image du service,
// l'agent marque la commande d'une variable d'environnement KANTAMA_ORDRE=<id de l'ordre> et lance
// un conteneur d'arrêt (busybox, épinglé) qui partage l'espace de processus du service.
package actions

import (
	"context"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"kantama/agent/internal/manifeste"
)

// ImageArret : image du conteneur d'arrêt (tr, grep, kill), épinglée.
const ImageArret = "busybox:1.37.0"

// Étapes du déroulé d'une action (messages « execution »).
const (
	EtapeDebut  = "debut"  // ce qui est lancé, et où
	EtapeSortie = "sortie" // une ligne de la sortie standard
	EtapeErreur = "erreur" // une ligne de la sortie d'erreur
	EtapeArret  = "arret"  // délai dépassé : arrêt propre, puis forcé
)

const (
	lignesMaxDefaut = 1000             // lignes transmises en direct par exécution
	finMaxDefaut    = 20               // dernières lignes jointes au résultat signé
	ligneMax        = 2000             // caractères par ligne transmise
	ligneFinMax     = 500              // caractères par ligne du résultat
	graceDefaut     = 10 * time.Second // entre SIGTERM et SIGKILL
	delaiRedemarrer = 2 * time.Minute
)

// ErrImpossible : l'action ne peut pas être lancée (service arrêté, fichier compose absent…).
var ErrImpossible = errors.New("exécution impossible")

// Rapport reçoit le déroulé : une étape et une ligne.
type Rapport func(etape, ligne string)

// Demande : un ordre accepté par l'agent, à exécuter.
type Demande struct {
	OrdreID string
	Env     string
	Action  *manifeste.Action
	Valeurs map[string]string // paramètres validés (ValiderParams)
}

// Bilan d'une exécution : il entre dans le résultat signé.
type Bilan struct {
	Cible        string        // « compose api_payment », « conteneur kantama-… »
	Commande     []string      // argv réellement lancé (dans le service pour une action métier)
	Code         *int          // code de sortie, s'il est connu
	Duree        time.Duration // du lancement à la fin
	Lignes       int           // lignes produites (stdout + stderr), transmises ou non
	Fin          []string      // dernières lignes, masquées
	DelaiDepasse bool
}

// Executant : un par agent.
type Executant struct {
	Manifeste *manifeste.Manifeste
	Base      string // dossier de kantama.yaml : les chemins compose relatifs en partent
	Cmd       Commandeur
	// EnLigne renvoie le conteneur en ligne d'un service « app » dans un environnement ("" sinon).
	EnLigne    func(env, service string) string
	ImageArret string        // défaut ImageArret
	Grace      time.Duration // défaut 10 s
	LignesMax  int           // défaut 1000
	FinMax     int           // défaut 20
	Maintenant func() time.Time
	// Secrets (lot 5) : valeurs des variables que l'agent a écrites, masquées dans toute sortie.
	Secrets func() []string
	// FichierVariables (lot 5) : fichier de variables de (env, service), qu'il existe ou non.
	FichierVariables func(env, service string) string
	// Surcouche : chemin de la surcouche compose des variables Kantama de env ("" sans variable), ajoutée en dernier
	// `-f` : la valeur Kantama l'emporte sur le compose du développeur. nil : aucune surcouche.
	Surcouche func(env string) string
}

func (x *Executant) secrets() []string {
	if x.Secrets == nil {
		return nil
	}
	return x.Secrets()
}

func (x *Executant) maintenant() time.Time {
	if x.Maintenant != nil {
		return x.Maintenant()
	}
	return time.Now()
}

func defaut[T comparable](v, d T) T {
	var zero T
	if v == zero {
		return d
	}
	return v
}

// cible : où et comment lancer une commande.
type cible struct {
	desc      string
	prefixe   []string                                  // argv docker devant la commande
	conteneur func(ctx context.Context) (string, error) // pour l'arrêt (délai dépassé)
}

func (x *Executant) service(nom string) (*manifeste.Service, error) {
	s := x.Manifeste.ServiceNomme(nom)
	if s == nil {
		return nil, fmt.Errorf("%w : service %q inconnu", ErrImpossible, nom)
	}
	return s, nil
}

// pile : ce qui définit un service compose pour Docker Compose — ses fichiers (dans l'ordre d'empilement)
// et ses fichiers de variables (env_file, `--env-file`).
type pile struct {
	fichiers  []string
	variables []string
}

// fichiersCompose : chemins absolus des fichiers compose et de variables déclarés, qui doivent TOUS exister :
// une configuration incomplète (un fichier manquant, des variables absentes) ne doit jamais servir à piloter
// un service.
//
// env : environnement de l'ordre, dont la surcouche des variables Kantama passe en dernier `-f` ; "" (geste sans
// environnement : mise à l'échelle) prend le seul environnement du manifeste, ou aucune surcouche s'il y en a plusieurs.
func (x *Executant) fichiersCompose(s *manifeste.Service, env string) (pile, error) {
	if len(s.Compose) == 0 {
		return pile{}, fmt.Errorf("%w : le service %q ne déclare pas de fichier compose", ErrImpossible, s.Name)
	}
	p := pile{fichiers: s.Compose.Absolus(x.Base), variables: s.EnvFile.Absolus(x.Base)}
	for _, f := range p.fichiers {
		if st, err := os.Stat(f); err != nil || st.IsDir() {
			return pile{}, fmt.Errorf("%w : fichier compose introuvable (%s)", ErrImpossible, f)
		}
	}
	for _, f := range p.variables {
		if st, err := os.Stat(f); err != nil || st.IsDir() {
			return pile{}, fmt.Errorf("%w : fichier de variables introuvable (%s)", ErrImpossible, f)
		}
	}
	if env == "" {
		env = x.Manifeste.EnvUnique()
	}
	if x.Surcouche != nil && env != "" {
		if sc := x.Surcouche(env); sc != "" {
			p.fichiers = append(p.fichiers, sc)
		}
	}
	return p, nil
}

// compose : argv « docker compose --project-directory … -f a -f b [--env-file v] <args> ».
func compose(p pile, args ...string) []string {
	return append(append([]string{"docker"}, manifeste.ArgumentsCompose(p.fichiers, p.variables...)...), args...)
}

func (x *Executant) conteneurCompose(f pile, service string) func(ctx context.Context) (string, error) {
	return func(ctx context.Context) (string, error) {
		argv := compose(f, "ps", "-q", service)
		out, err := x.Cmd.Sortie(ctx, argv[0], argv[1:]...)
		if err != nil {
			return "", err
		}
		id := strings.TrimSpace(strings.SplitN(strings.TrimSpace(string(out)), "\n", 2)[0])
		if id == "" {
			return "", fmt.Errorf("%w : le service %q n'est pas démarré", ErrImpossible, service)
		}
		return id, nil
	}
}

func (x *Executant) enLigne(env string, s *manifeste.Service) (string, error) {
	c := ""
	if x.EnLigne != nil {
		c = x.EnLigne(env, s.Name)
	}
	if c == "" {
		return "", fmt.Errorf("%w : aucune version de %q en ligne en %s", ErrImpossible, s.Name, env)
	}
	return c, nil
}

func marqueur(ordreID string) string { return "KANTAMA_ORDRE=" + ordreID }

func (x *Executant) cibleExec(ctx context.Context, env, nom, ordreID string) (cible, error) {
	s, err := x.service(nom)
	if err != nil {
		return cible{}, err
	}
	switch s.Kind {
	case "compose":
		f, err := x.fichiersCompose(s, env)
		if err != nil {
			return cible{}, err
		}
		trouver := x.conteneurCompose(f, s.Name)
		if _, err := trouver(ctx); err != nil { // service arrêté : on le dit clairement
			return cible{}, err
		}
		return cible{desc: "compose " + s.Name, conteneur: trouver,
			prefixe: compose(f, "exec", "-T", "-e", marqueur(ordreID), s.Name)}, nil
	case "app":
		c, err := x.enLigne(env, s)
		if err != nil {
			return cible{}, err
		}
		return cible{desc: "conteneur " + c, conteneur: func(context.Context) (string, error) { return c, nil },
			prefixe: []string{"docker", "exec", "-e", marqueur(ordreID), c}}, nil
	}
	return cible{}, fmt.Errorf("%w : kind %q", ErrImpossible, s.Kind)
}

// Executer lance une action métier déclarée (run.service, run.command, run.timeout).
func (x *Executant) Executer(ctx context.Context, d Demande, rapport Rapport) (Bilan, error) {
	a := d.Action
	if a == nil || a.Run == nil {
		return Bilan{}, fmt.Errorf("%w : action sans commande", ErrImpossible)
	}
	argv := a.Argv(d.Valeurs)
	b := Bilan{Commande: argv}
	c, err := x.cibleExec(ctx, d.Env, a.Run.Service, d.OrdreID)
	if err != nil {
		return b, err
	}
	b.Cible = c.desc
	rapport(EtapeDebut, fmt.Sprintf("%s · délai %s", c.desc, a.Run.Delai()))
	rapport(EtapeDebut, "$ "+Afficher(argv))
	return x.lancer(ctx, c, append(append([]string{}, c.prefixe...), argv...), a.Run.Delai(), d.OrdreID, rapport, b)
}

// Redemarrer : core.service.restart (compose restart, ou redémarrage du conteneur « app » en ligne).
func (x *Executant) Redemarrer(ctx context.Context, env, nom, ordreID string, rapport Rapport) (Bilan, error) {
	s, err := x.service(nom)
	if err != nil {
		return Bilan{}, err
	}
	var c cible
	switch s.Kind {
	case "compose":
		f, err := x.fichiersCompose(s, env)
		if err != nil {
			return Bilan{}, err
		}
		c = cible{desc: "compose " + s.Name, prefixe: compose(f, "restart", s.Name)}
	case "app":
		ct, err := x.enLigne(env, s)
		if err != nil {
			return Bilan{}, err
		}
		c = cible{desc: "conteneur " + ct, prefixe: []string{"docker", "restart", ct}}
	default:
		return Bilan{}, fmt.Errorf("%w : kind %q", ErrImpossible, s.Kind)
	}
	b := Bilan{Cible: c.desc, Commande: c.prefixe}
	rapport(EtapeDebut, "$ "+Afficher(c.prefixe))
	return x.lancer(ctx, c, c.prefixe, delaiRedemarrer, ordreID, rapport, b)
}

// Conteneurs (lot N7) : arrêter, démarrer ou mettre à l'échelle un service compose déclaré. Le nombre de conteneurs a été
// vérifié contre les bornes déclarées (paramètres signés) ; rien d'autre que ce service n'est touché (--no-deps).
func (x *Executant) Conteneurs(ctx context.Context, action, nom string, n int, ordreID string, rapport Rapport) (Bilan, error) {
	s, err := x.service(nom)
	if err != nil {
		return Bilan{}, err
	}
	if s.Kind != "compose" {
		return Bilan{}, fmt.Errorf("%w : %q n'est pas un service compose", ErrImpossible, nom)
	}
	f, err := x.fichiersCompose(s, "")
	if err != nil {
		return Bilan{}, err
	}
	var argv []string
	switch action {
	case manifeste.ActionArreter:
		argv = compose(f, "stop", s.Name)
	case manifeste.ActionDemarrer:
		argv = compose(f, "up", "--detach", "--no-deps", "--no-build", s.Name)
	case manifeste.ActionEchelle:
		if s.Scale == nil || n < s.Scale.Min || n > s.Scale.Max {
			return Bilan{}, fmt.Errorf("%w : %d conteneurs hors des bornes déclarées", ErrImpossible, n)
		}
		argv = compose(f, "up", "--detach", "--no-deps", "--no-build", "--scale", fmt.Sprintf("%s=%d", s.Name, n), s.Name)
	default:
		return Bilan{}, fmt.Errorf("%w : action %s", ErrImpossible, action)
	}
	c := cible{desc: "compose " + s.Name, prefixe: argv}
	b := Bilan{Cible: c.desc, Commande: argv}
	rapport(EtapeDebut, "$ "+Afficher(argv))
	return x.lancer(ctx, c, argv, delaiRedemarrer, ordreID, rapport, b)
}

// Recreer (lot 5) : un service compose relit ses variables seulement s'il est RECRÉÉ (docker compose up -d
// --force-recreate) ; un simple redémarrage garde l'ancienne configuration. La surcouche compose des variables Kantama
// (dernier `-f`) porte les nouvelles valeurs : le compose du développeur n'a pas à citer le fichier de variables, et
// recréer suffit toujours (y compris pour retirer une variable : la surcouche ne la contient plus). `reference` vaut
// toujours vrai (compatibilité de l'appelant).
func (x *Executant) Recreer(ctx context.Context, env, nom, ordreID string, rapport Rapport) (b Bilan, reference bool, err error) {
	s, err := x.service(nom)
	if err != nil {
		return Bilan{}, false, err
	}
	if s.Kind != "compose" {
		return Bilan{}, false, fmt.Errorf("%w : %q n'est pas un service compose", ErrImpossible, nom)
	}
	f, err := x.fichiersCompose(s, env)
	if err != nil {
		return Bilan{}, false, err
	}
	c := cible{desc: "compose " + s.Name, prefixe: compose(f, "up", "--detach", "--no-deps", "--no-build", "--force-recreate", s.Name)}
	b = Bilan{Cible: c.desc, Commande: c.prefixe}
	rapport(EtapeDebut, "$ "+Afficher(c.prefixe))
	b, err = x.lancer(ctx, c, c.prefixe, delaiRedemarrer, ordreID, rapport, b)
	return b, true, err
}

// Délais de core.service.recreate : récupérer l'image (registre lent, grosse image), puis attendre l'état sain.
var (
	delaiPull          = 10 * time.Minute
	delaiSante         = 5 * time.Minute
	intervalleSante    = 2 * time.Second
	attendreIntervalle = func(d time.Duration) { time.Sleep(d) }
)

// RecreerImage : core.service.recreate. Un service compose À IMAGE SEULE passe sur l'image que ses fichiers compose
// déclarent maintenant : `pull` du service (un échec ne touche à rien), puis recréation (Recreer : up --no-deps
// --no-build --force-recreate, surcouche des variables Kantama comprise), puis attente de l'état sain (healthcheck
// Docker s'il en a un, sinon « en marche »). Le bilan dit l'image avant → après. Un service construit sur place est
// refusé : il passe par core.compose.deploy, qui signe le commit exact.
func (x *Executant) RecreerImage(ctx context.Context, env, nom, ordreID string, rapport Rapport) (Bilan, error) {
	s, err := x.service(nom)
	if err != nil {
		return Bilan{}, err
	}
	if s.Kind != "compose" {
		return Bilan{}, fmt.Errorf("%w : %q n'est pas un service compose", ErrImpossible, nom)
	}
	if s.Build {
		return Bilan{}, fmt.Errorf("%w : le service %q se construit sur place : passez par « Déployer un commit »", ErrImpossible, nom)
	}
	f, err := x.fichiersCompose(s, env)
	if err != nil {
		return Bilan{}, err
	}
	avant := x.imageDuService(ctx, f, s.Name)

	pull := cible{desc: "compose " + s.Name, prefixe: compose(f, "pull", s.Name)}
	rapport(EtapeDebut, "$ "+Afficher(pull.prefixe))
	if b, err := x.lancer(ctx, pull, pull.prefixe, delaiPull, ordreID, rapport, Bilan{Cible: pull.desc, Commande: pull.prefixe}); err != nil {
		return b, fmt.Errorf("image non récupérée (%v) : le service %q n'a pas été touché", err, s.Name)
	}

	b, _, err := x.Recreer(ctx, env, s.Name, ordreID, rapport)
	if err != nil {
		return b, err
	}
	etat, err := x.attendreSain(ctx, f, s.Name)
	apres := x.imageDuService(ctx, f, s.Name)
	switch {
	case avant == "" && apres == "":
	case avant == apres:
		rapport(EtapeSortie, "image inchangée : "+courte(apres))
	default:
		rapport(EtapeSortie, fmt.Sprintf("image : %s → %s", defaut(courte(avant), "(aucun conteneur)"), courte(apres)))
	}
	if err != nil {
		return b, err
	}
	rapport(EtapeSortie, "état : "+etat)
	return b, nil
}

// imageDuService : identifiant de l'image du (premier) conteneur du service ; "" s'il n'y en a pas.
func (x *Executant) imageDuService(ctx context.Context, f pile, service string) string {
	id, err := x.conteneurCompose(f, service)(ctx)
	if err != nil {
		return ""
	}
	out, err := x.Cmd.Sortie(ctx, "docker", "inspect", "--format", "{{.Image}}", id)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// attendreSain : le conteneur du service est « healthy » (s'il a un healthcheck) ou en marche (sinon), dans le délai.
func (x *Executant) attendreSain(ctx context.Context, f pile, service string) (string, error) {
	limite := x.maintenant().Add(delaiSante)
	dernier := "inconnu"
	// Borne aussi le nombre de tours (une horloge figée, en test, ne dépasse jamais la limite).
	for tour := 0; ; tour++ {
		if id, err := x.conteneurCompose(f, service)(ctx); err == nil {
			out, err := x.Cmd.Sortie(ctx, "docker", "inspect", "--format", "{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", id)
			if err == nil {
				champs := strings.Fields(string(out))
				switch {
				case len(champs) == 1 && champs[0] == "running":
					return "en marche (pas de healthcheck)", nil
				case len(champs) == 2 && champs[0] == "running" && champs[1] == "healthy":
					return "sain (healthcheck)", nil
				case len(champs) == 2 && champs[1] == "unhealthy":
					return "", fmt.Errorf("le service %q est recréé mais son healthcheck échoue (unhealthy)", service)
				case len(champs) >= 1 && (champs[0] == "exited" || champs[0] == "dead"):
					return "", fmt.Errorf("le service %q est recréé mais son conteneur s'est arrêté (%s)", service, champs[0])
				}
				dernier = strings.Join(champs, " ")
			}
		}
		if !x.maintenant().Before(limite) || ctx.Err() != nil || tour >= int(delaiSante/intervalleSante) {
			return "", fmt.Errorf("le service %q n'est pas sain après %s (dernier état : %s)", service, delaiSante, dernier)
		}
		attendreIntervalle(intervalleSante)
	}
}

// courte : « sha256:0123456789ab » pour un identifiant d'image.
func courte(id string) string {
	if strings.HasPrefix(id, "sha256:") && len(id) > 19 {
		return id[:19]
	}
	return id
}

// lancer exécute argv, relaie la sortie, et applique le délai (arrêt propre, puis forcé).
func (x *Executant) lancer(ctx context.Context, c cible, argv []string, delai time.Duration, ordreID string, rapport Rapport, b Bilan) (Bilan, error) {
	lignesMax := defaut(x.LignesMax, lignesMaxDefaut)
	finMax := defaut(x.FinMax, finMaxDefaut)
	secrets := x.secrets()
	masques := map[string]*Masqueur{FluxSortie: {Secrets: secrets}, FluxErreur: {Secrets: secrets}}
	transmises := 0
	ligne := func(flux, texte string) { // appelée sous verrou par le Commandeur
		b.Lignes++
		t := masques[flux].Ligne(texte)
		b.Fin = append(b.Fin, couper(t, ligneFinMax))
		if len(b.Fin) > finMax {
			b.Fin = b.Fin[1:]
		}
		switch {
		case transmises < lignesMax:
			transmises++
			etape := EtapeSortie
			if flux == FluxErreur {
				etape = EtapeErreur
			}
			rapport(etape, couper(t, ligneMax))
		case transmises == lignesMax:
			transmises++
			rapport(EtapeSortie, fmt.Sprintf("… sortie tronquée : seules les %d premières lignes sont transmises en direct ; les dernières sont jointes au résultat", lignesMax))
		}
	}

	debut := x.maintenant()
	ctxCmd, arreter := context.WithCancel(context.WithoutCancel(ctx))
	defer arreter()
	fini := make(chan struct{})
	var code int
	var errCmd error
	go func() {
		defer close(fini)
		code, errCmd = x.Cmd.Executer(ctxCmd, ligne, argv[0], argv[1:]...)
	}()

	minuteur := time.NewTimer(delai)
	defer minuteur.Stop()
	select {
	case <-fini:
	case <-minuteur.C:
		b.DelaiDepasse = true
	case <-ctx.Done(): // l'agent s'arrête : même traitement qu'un délai dépassé
		b.DelaiDepasse = true
	}
	if b.DelaiDepasse {
		x.arreter(c, ordreID, delai, fini, arreter, rapport)
	}
	b.Duree = x.maintenant().Sub(debut)
	if code >= 0 && errCmd == nil {
		k := code
		b.Code = &k
	}
	switch {
	case b.DelaiDepasse:
		return b, fmt.Errorf("délai d'exécution dépassé (%s)", delai)
	case errCmd != nil:
		return b, fmt.Errorf("%w : %v", ErrImpossible, errCmd)
	case code != 0:
		return b, fmt.Errorf("code de sortie %d", code)
	}
	return b, nil
}

// arreter : SIGTERM aux processus marqués dans le conteneur, SIGKILL après la grâce, puis, en dernier
// recours, coupure du client docker.
func (x *Executant) arreter(c cible, ordreID string, delai time.Duration, fini <-chan struct{}, couperClient func(), rapport Rapport) {
	grace := defaut(x.Grace, graceDefaut)
	attendre := func(d time.Duration) bool {
		select {
		case <-fini:
			return true
		case <-time.After(d):
			return false
		}
	}
	if c.conteneur == nil { // commande du démon (restart) : couper le client suffit
		rapport(EtapeArret, fmt.Sprintf("délai de %s dépassé : arrêt", delai))
		couperClient()
		<-fini
		return
	}
	rapport(EtapeArret, fmt.Sprintf("délai de %s dépassé : arrêt demandé (SIGTERM)", delai))
	rapport(EtapeArret, x.signaler(c, ordreID, "TERM"))
	if attendre(grace) {
		return
	}
	rapport(EtapeArret, fmt.Sprintf("toujours en cours après %s : arrêt forcé (SIGKILL)", grace))
	rapport(EtapeArret, x.signaler(c, ordreID, "KILL"))
	if attendre(10 * time.Second) {
		return
	}
	couperClient()
	<-fini
}

// scriptArret : programme FIXE du conteneur d'arrêt. Le marqueur et le signal lui arrivent en
// arguments ($1, $2), jamais dans le texte du script : rien de l'ordre n'est interprété.
const scriptArret = `n=0
for d in /proc/[0-9]*; do
  if tr '\0' '\n' < "$d/environ" 2>/dev/null | grep -qxF -- "$1"; then
    kill -"$2" "${d#/proc/}" 2>/dev/null && n=$((n+1))
  fi
done
echo "$n"`

func (x *Executant) signaler(c cible, ordreID, signal string) string {
	ctx, annuler := context.WithTimeout(context.Background(), 60*time.Second)
	defer annuler()
	id, err := c.conteneur(ctx)
	if err != nil {
		return "conteneur introuvable : " + err.Error()
	}
	out, err := x.Cmd.Sortie(ctx, "docker", "run", "--rm", "--pid", "container:"+id, "--network", "none", "--cap-add", "SYS_PTRACE",
		"--entrypoint", "sh", defaut(x.ImageArret, ImageArret), "-c", scriptArret, "kantama-arret", marqueur(ordreID), signal)
	if err != nil {
		return "signal " + signal + " impossible : " + err.Error()
	}
	return fmt.Sprintf("SIG%s envoyé à %s processus", signal, strings.TrimSpace(string(out)))
}

func couper(s string, n int) string {
	if len(s) <= n {
		return s
	}
	i := n
	for i > 0 && !utf8.RuneStart(s[i]) {
		i--
	}
	return s[:i] + "…"
}

var reNu = regexp.MustCompile(`^[A-Za-z0-9_./:=@%+,-]+$`)

// Afficher : argv lisible (affichage seulement ; la commande n'est jamais repassée à un shell).
// Un élément qui contient des espaces ou des caractères spéciaux est entre guillemets simples.
func Afficher(argv []string) string {
	parts := make([]string, len(argv))
	for i, a := range argv {
		if reNu.MatchString(a) {
			parts[i] = a
		} else {
			parts[i] = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
		}
	}
	return strings.Join(parts, " ")
}

// CodeTexte : code de sortie lisible ("—" s'il est inconnu).
func CodeTexte(c *int) string {
	if c == nil {
		return "—"
	}
	return strconv.Itoa(*c)
}
