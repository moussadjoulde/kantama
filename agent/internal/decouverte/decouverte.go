// Package decouverte propose un kantama.yaml à partir de ce qui tourne déjà sur le serveur (étape 3) : les projets
// Docker Compose, leurs services, leurs fichiers compose et env_file, leurs contrôles de santé, leurs bases
// PostgreSQL. Lecture SEULE de Docker (et de git pour le bloc source) : aucune écriture, aucun redémarrage.
//
// Règle : rien d'inventé. Chaque champ vient d'une observation ; sinon il est omis et un commentaire dit pourquoi.
// Aucune valeur de variable d'environnement n'est gardée, sauf POSTGRES_DB et POSTGRES_USER (noms, jamais
// POSTGRES_PASSWORD), lues pour proposer la sauvegarde de la base.
package decouverte

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Executer lance une commande en lecture et rend sa sortie standard (remplacé dans les essais).
type Executer func(ctx context.Context, nom string, args ...string) ([]byte, error)

// ExecuterReel : exec.CommandContext, délai de 20 s par commande.
func ExecuterReel(ctx context.Context, nom string, args ...string) ([]byte, error) {
	ctx, annuler := context.WithTimeout(ctx, 20*time.Second)
	defer annuler()
	out, err := exec.CommandContext(ctx, nom, args...).Output()
	var ee *exec.ExitError
	if errors.As(err, &ee) && len(ee.Stderr) > 0 {
		msg := strings.TrimSpace(string(ee.Stderr))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		err = fmt.Errorf("%v : %s", err, msg)
	}
	return out, err
}

// Projet : un projet Docker Compose vu sur le serveur.
type Projet struct {
	Nom         string   `json:"nom"`
	Etat        string   `json:"etat"`
	Fichiers    []string `json:"fichiers"`
	Dossier     string   `json:"dossier,omitempty"`
	EnvFichiers []string `json:"env_file,omitempty"`
	Services    []Service
}

// Service : un service d'un projet compose, tel que Docker le montre.
type Service struct {
	Nom         string `json:"nom"`
	Image       string `json:"image"`
	Etat        string `json:"etat"`
	Healthcheck bool   `json:"healthcheck"`
	Construit   bool   `json:"construit"` // image construite sur ce serveur (aucun RepoDigest)
	Postgres    bool   `json:"postgres"`
	BaseDonnees string `json:"-"` // POSTGRES_DB (nom, jamais une autre valeur)
	Utilisateur string `json:"-"` // POSTGRES_USER
	conteneurs  int
}

// Git : ce que dit le dossier du projet (dépôt propre ? branche ?).
type Git struct {
	Depot   bool
	Propre  bool
	Branche string
	Origin  bool
	// AutreCompte : git refuse le dépôt, qui appartient à un autre compte (« dubious ownership »).
	AutreCompte bool
}

// Lecteur : lit Docker (et git) par Executer.
type Lecteur struct {
	Executer Executer
}

func (l *Lecteur) exec(ctx context.Context, nom string, args ...string) ([]byte, error) {
	if l.Executer == nil {
		return ExecuterReel(ctx, nom, args...)
	}
	return l.Executer(ctx, nom, args...)
}

// Projets : les projets compose du serveur (docker compose ls --all), triés par nom.
func (l *Lecteur) Projets(ctx context.Context) ([]Projet, error) {
	out, err := l.exec(ctx, "docker", "compose", "ls", "--all", "--format", "json")
	if err != nil {
		return nil, fmt.Errorf("docker compose ls : %v (Docker répond-il ? l'utilisateur est-il dans le groupe docker ?)", err)
	}
	var brut []struct {
		Name        string `json:"Name"`
		Status      string `json:"Status"`
		ConfigFiles string `json:"ConfigFiles"`
	}
	if err := json.Unmarshal(out, &brut); err != nil {
		return nil, fmt.Errorf("docker compose ls : sortie illisible : %v", err)
	}
	ps := make([]Projet, 0, len(brut))
	for _, b := range brut {
		ps = append(ps, Projet{Nom: b.Name, Etat: b.Status, Fichiers: separer(b.ConfigFiles)})
	}
	sort.Slice(ps, func(i, j int) bool { return ps[i].Nom < ps[j].Nom })
	return ps, nil
}

func separer(s string) []string {
	out := []string{}
	for _, x := range strings.Split(s, ",") {
		if x = strings.TrimSpace(x); x != "" {
			out = append(out, x)
		}
	}
	return out
}

type inspection struct {
	ID     string `json:"Id"`
	Image  string `json:"Image"`
	Config struct {
		Image       string            `json:"Image"`
		Labels      map[string]string `json:"Labels"`
		Env         []string          `json:"Env"`
		Healthcheck *struct {
			Test []string `json:"Test"`
		} `json:"Healthcheck"`
	} `json:"Config"`
	State struct {
		Status string `json:"Status"`
	} `json:"State"`
}

// Detailler complète un projet : ses services (un par label com.docker.compose.service), dossier, env_file.
func (l *Lecteur) Detailler(ctx context.Context, p *Projet) error {
	ids, err := l.exec(ctx, "docker", "ps", "-a", "-q", "--no-trunc", "--filter", "label=com.docker.compose.project="+p.Nom)
	if err != nil {
		return fmt.Errorf("docker ps : %v", err)
	}
	liste := strings.Fields(string(ids))
	if len(liste) == 0 {
		return nil
	}
	out, err := l.exec(ctx, "docker", append([]string{"inspect"}, liste...)...)
	if err != nil {
		return fmt.Errorf("docker inspect : %v", err)
	}
	var cs []inspection
	if err := json.Unmarshal(out, &cs); err != nil {
		return fmt.Errorf("docker inspect : sortie illisible : %v", err)
	}
	par := map[string]*Service{}
	ordre := []string{}
	for _, c := range cs {
		lab := c.Config.Labels
		nom := lab["com.docker.compose.service"]
		if nom == "" {
			continue
		}
		if p.Dossier == "" {
			p.Dossier = lab["com.docker.compose.project.working_dir"]
		}
		if f := separer(lab["com.docker.compose.project.config_files"]); len(f) > 0 {
			p.Fichiers = f // l'ordre d'empilement réel, tel que Compose l'a noté
		}
		if e := separer(lab["com.docker.compose.project.environment_file"]); len(e) > 0 {
			p.EnvFichiers = e
		}
		s := par[nom]
		if s == nil {
			s = &Service{Nom: nom, Image: c.Config.Image}
			par[nom] = s
			ordre = append(ordre, nom)
		}
		s.conteneurs++
		if s.Etat == "" || c.State.Status == "running" {
			s.Etat = c.State.Status
		}
		if hc := c.Config.Healthcheck; hc != nil && len(hc.Test) > 0 && hc.Test[0] != "NONE" {
			s.Healthcheck = true
		}
		if estPostgres(c.Config.Image) {
			s.Postgres = true
			// Seulement ces deux noms ; toute autre variable (mots de passe compris) est ignorée sans être gardée.
			for _, kv := range c.Config.Env {
				if v, ok := strings.CutPrefix(kv, "POSTGRES_DB="); ok {
					s.BaseDonnees = v
				} else if v, ok := strings.CutPrefix(kv, "POSTGRES_USER="); ok {
					s.Utilisateur = v
				}
			}
		}
		if !s.Construit {
			s.Construit = l.construit(ctx, c.Image)
		}
	}
	// Services construits : la clé « build » de la configuration compose fait foi (lecture seule, sans interpolation :
	// aucune variable n'est lue ni substituée). Repli : l'indice RepoDigests ci-dessus, si la configuration est illisible.
	if construits, ok := l.construitsCompose(ctx, p); ok {
		for _, s := range par {
			s.Construit = construits[s.Nom]
		}
	}
	sort.Strings(ordre)
	p.Services = p.Services[:0]
	for _, n := range ordre {
		p.Services = append(p.Services, *par[n])
	}
	return nil
}

var rePostgres = regexp.MustCompile(`(^|/)(postgres|postgis)(:|$|/)`)

func estPostgres(image string) bool {
	nom := strings.SplitN(image, "@", 2)[0]
	return rePostgres.MatchString(nom) || strings.HasPrefix(nom, "postgis/postgis")
}

// construitsCompose : services qui ont une clé « build » dans la configuration compose du projet.
func (l *Lecteur) construitsCompose(ctx context.Context, p *Projet) (map[string]bool, bool) {
	if len(p.Fichiers) == 0 {
		return nil, false
	}
	args := []string{"compose", "-p", p.Nom}
	for _, f := range p.Fichiers {
		args = append(args, "-f", f)
	}
	if p.Dossier != "" {
		args = append(args, "--project-directory", p.Dossier)
	}
	out, err := l.exec(ctx, "docker", append(args, "config", "--no-interpolate", "--format", "json")...)
	if err != nil {
		return nil, false
	}
	var c struct {
		Services map[string]struct {
			Build json.RawMessage `json:"build"`
		} `json:"services"`
	}
	if json.Unmarshal(out, &c) != nil || c.Services == nil {
		return nil, false
	}
	res := map[string]bool{}
	for n, s := range c.Services {
		res[n] = len(s.Build) > 0 && string(s.Build) != "null"
	}
	return res, true
}

// construit : image sans RepoDigest = construite sur ce serveur (une image tirée d'un registre en a un). Indice de
// repli seulement : avec le stockage d'images containerd, une image construite localement a aussi un RepoDigest.
func (l *Lecteur) construit(ctx context.Context, image string) bool {
	if image == "" {
		return false
	}
	out, err := l.exec(ctx, "docker", "image", "inspect", "--format", "{{json .RepoDigests}}", image)
	if err != nil {
		return false
	}
	var d []string
	return json.Unmarshal([]byte(strings.TrimSpace(string(out))), &d) == nil && len(d) == 0
}

// Git lit le dossier du projet : dépôt, arbre propre, branche courante, remote origin.
func (l *Lecteur) Git(ctx context.Context, dossier string) Git {
	g := Git{}
	if dossier == "" {
		return g
	}
	b, err := l.exec(ctx, "git", "-C", dossier, "rev-parse", "--abbrev-ref", "HEAD")
	if err != nil {
		g.AutreCompte = strings.Contains(err.Error(), "dubious ownership")
		return g
	}
	g.Depot = true
	g.Branche = strings.TrimSpace(string(b))
	if st, err := l.exec(ctx, "git", "-C", dossier, "status", "--porcelain", "--untracked-files=no"); err == nil {
		g.Propre = strings.TrimSpace(string(st)) == ""
	}
	if r, err := l.exec(ctx, "git", "-C", dossier, "remote"); err == nil {
		for _, x := range strings.Fields(string(r)) {
			g.Origin = g.Origin || x == "origin"
		}
	}
	return g
}

// Proposition : le manifeste proposé et son résumé.
type Proposition struct {
	Projet      string   `json:"projet"`
	Compose     string   `json:"compose_projet"`
	Services    []string `json:"services"`
	Sauvegardes []string `json:"sauvegardes"`
	Source      bool     `json:"source"`
	YAML        string   `json:"manifeste"`
}

var reNomProjet = regexp.MustCompile(`[^a-z0-9-]+`)

// NomProjet : nom de projet Kantama valide tiré d'un nom libre (minuscules, chiffres, tirets).
func NomProjet(s string) string {
	n := strings.Trim(reNomProjet.ReplaceAllString(strings.ToLower(s), "-"), "-")
	if len(n) > 63 {
		n = strings.Trim(n[:63], "-")
	}
	if len(n) < 2 {
		n = "projet"
	}
	return n
}

var reNomService = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,62}$`)

// Proposer écrit le kantama.yaml proposé pour un projet compose détaillé, puis le VALIDE (même code que
// « kantama agent manifeste ») : un manifeste invalide n'est jamais rendu.
func Proposer(p Projet, g Git, projet, env string) (Proposition, error) {
	if projet == "" {
		projet = NomProjet(p.Nom)
	}
	if env == "" {
		env = "production"
	}
	pr := Proposition{Projet: projet, Compose: p.Nom}
	var b strings.Builder
	q := strconv.Quote
	fmt.Fprintf(&b, "# kantama.yaml proposé par « kantama agent decouvrir » depuis le projet Docker Compose %q.\n", p.Nom)
	b.WriteString("# Relisez-le : les services, fichiers et sauvegardes viennent de ce que Docker montre sur ce serveur.\n")
	b.WriteString("# Les actions métier (commandes à lancer dans un conteneur) se déclarent à la main : voir la documentation.\n")
	fmt.Fprintf(&b, "version: 1\n\nproject:\n  name: %s\n  label: %s\n\nenvironments: [%s]\n", projet, q(p.Nom), env)

	build := []string{}
	ignores := []string{}
	for _, s := range p.Services {
		if !reNomService.MatchString(s.Nom) {
			ignores = append(ignores, s.Nom)
			continue
		}
		if s.Construit {
			build = append(build, s.Nom)
		}
	}
	source := len(build) > 0 && g.Depot && g.Propre && g.Origin && g.Branche != "" && g.Branche != "HEAD" && strings.HasPrefix(p.Dossier, "/")
	pr.Source = source
	if source {
		b.WriteString("\n# Déploiement depuis Git : le clone de travail du projet, sur sa branche courante.\n")
		fmt.Fprintf(&b, "source:\n  path: %s\n  branch: %s\n", q(p.Dossier), q(g.Branche))
	} else if len(build) > 0 {
		raison := "le dossier du projet n'est pas un dépôt git"
		switch {
		case g.AutreCompte:
			raison = "le dépôt git du projet appartient à un autre compte (git refuse de le lire : safe.directory)"
		case g.Depot && !g.Propre:
			raison = "le dépôt git du projet a des modifications non commitées"
		case g.Depot && !g.Origin:
			raison = "le dépôt git du projet n'a pas de remote « origin »"
		case g.Depot && (g.Branche == "" || g.Branche == "HEAD"):
			raison = "le dépôt git du projet n'est sur aucune branche"
		case g.Depot && !strings.HasPrefix(p.Dossier, "/"):
			raison = "le dossier du projet n'est pas un chemin absolu Linux"
		}
		fmt.Fprintf(&b, "\n# Services construits sur ce serveur (%s) : pas de bloc source ni de « build: true », car %s.\n", strings.Join(build, ", "), raison)
	}

	b.WriteString("\nservices:\n")
	for _, s := range p.Services {
		if !reNomService.MatchString(s.Nom) {
			continue
		}
		pr.Services = append(pr.Services, s.Nom)
		fmt.Fprintf(&b, "  - name: %s\n    kind: compose\n    compose: [%s]\n", s.Nom, liste(p.Fichiers))
		if len(p.EnvFichiers) > 0 {
			fmt.Fprintf(&b, "    env_file: [%s]\n", liste(p.EnvFichiers))
		}
		if source && s.Construit {
			b.WriteString("    build: true\n")
		}
		if s.Healthcheck {
			b.WriteString("    health: {docker: true}   # conteneurs en marche et healthcheck « healthy »\n")
		} else {
			b.WriteString("    health: {docker: true}   # pas de healthcheck : seul « en marche » est vérifié\n")
		}
	}
	if len(ignores) > 0 {
		fmt.Fprintf(&b, "  # Ignorés (nom hors des règles de kantama.yaml) : %s\n", strings.Join(ignores, ", "))
	}

	bases := []string{}
	for _, s := range p.Services {
		if s.Postgres && reNomService.MatchString(s.Nom) {
			bases = append(bases, s.Nom)
		}
	}
	if len(bases) > 0 {
		b.WriteString("\n# Sauvegardes chiffrées pour la clé de l'agent, gardées sur ce serveur, restauration testée chaque semaine.\nbackups:\n")
		for _, n := range bases {
			var s Service
			for _, x := range p.Services {
				if x.Nom == n {
					s = x
				}
			}
			nom := "base"
			if len(bases) > 1 {
				nom = NomSauvegarde("base-" + n)
			}
			utilisateur, base := s.Utilisateur, s.BaseDonnees
			note := ""
			if utilisateur == "" {
				utilisateur, note = "postgres", " # POSTGRES_USER absent : valeur par défaut de l'image"
			}
			if base == "" {
				base = utilisateur // défaut de l'image : la base porte le nom de l'utilisateur
				if note == "" {
					note = " # POSTGRES_DB absent : valeur par défaut de l'image"
				}
			}
			pr.Sauvegardes = append(pr.Sauvegardes, nom)
			fmt.Fprintf(&b, "  - name: %s\n    kind: postgres\n    service: %s\n    database: %s%s\n    user: %s\n    env: %s\n    every: 24h\n    keep: 7\n    test_every: 168h\n",
				nom, n, q(base), note, q(utilisateur), env)
		}
	}
	pr.YAML = b.String()
	if _, err := manifeste.Analyser([]byte(pr.YAML)); err != nil {
		return pr, fmt.Errorf("le manifeste proposé ne passe pas la validation : %w", err)
	}
	return pr, nil
}

// NomSauvegarde : nom de sauvegarde valide (minuscules, chiffres, - et _ ; 32 caractères au plus).
func NomSauvegarde(s string) string {
	n := strings.Trim(regexp.MustCompile(`[^a-z0-9_-]+`).ReplaceAllString(strings.ToLower(s), "-"), "-_")
	if len(n) > 32 {
		n = strings.Trim(n[:32], "-_")
	}
	if n == "" || n[0] < 'a' || n[0] > 'z' {
		n = "b" + n
	}
	return n
}

func liste(xs []string) string {
	q := make([]string, len(xs))
	for i, x := range xs {
		q[i] = strconv.Quote(x)
	}
	return strings.Join(q, ", ")
}

// ErrPlusieurs : plusieurs projets compose, il faut en choisir un.
var ErrPlusieurs = errors.New("plusieurs projets Docker Compose sur ce serveur : choisissez-en un avec --compose-projet")

// ErrAucun : aucun projet compose.
var ErrAucun = errors.New("aucun projet Docker Compose sur ce serveur")

// Decouvrir : lit les projets, choisit (composeProjet, ou le seul), détaille et propose.
func (l *Lecteur) Decouvrir(ctx context.Context, composeProjet, projet, env string) (Proposition, []Projet, error) {
	ps, err := l.Projets(ctx)
	if err != nil {
		return Proposition{}, nil, err
	}
	if len(ps) == 0 {
		return Proposition{}, ps, ErrAucun
	}
	var choisi *Projet
	if composeProjet != "" {
		for i := range ps {
			if ps[i].Nom == composeProjet {
				choisi = &ps[i]
			}
		}
		if choisi == nil {
			return Proposition{}, ps, fmt.Errorf("projet Docker Compose %q introuvable", composeProjet)
		}
	} else if len(ps) == 1 {
		choisi = &ps[0]
	} else {
		return Proposition{}, ps, ErrPlusieurs
	}
	if err := l.Detailler(ctx, choisi); err != nil {
		return Proposition{}, ps, err
	}
	if len(choisi.Services) == 0 {
		return Proposition{}, ps, fmt.Errorf("projet Docker Compose %q : aucun conteneur (lancez-le une fois : docker compose up -d)", choisi.Nom)
	}
	pr, err := Proposer(*choisi, l.Git(ctx, choisi.Dossier), projet, env)
	return pr, ps, err
}
