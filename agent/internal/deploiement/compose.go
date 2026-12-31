package deploiement

// Déploiement compose : un projet docker compose EXISTANT (sa production telle qu'elle est, derrière son propre
// frontal) se met à jour par l'ordre signé core.compose.deploy, au lieu de la commande tapée à la main :
//
//	cd /opt/kaloum-shop && git pull && docker compose --env-file .env.prod -f docker-compose.yml \
//	    -f docker-compose.prod.yml up -d --build <services> && docker compose … exec -T nginx nginx -s reload
//
// L'agent, dans l'ordre : vérifie que l'arbre est propre et sur la branche déclarée ; `git fetch` ; vérifie que le
// commit signé est sur <remote>/<branche> (ou, pour un retour arrière, qu'il a déjà été déployé) ; place l'arbre sur
// ce commit par `git reset --keep` ; `docker compose … up --detach --build --no-deps <services signés>` avec les
// fichiers compose et env_file du manifeste ; attend que chaque service reconstruit soit sain (healthcheck Docker,
// délai borné) ; lance les gestes après déploiement ; enregistre le déploiement (compose.json).
//
// En échec après la reconstruction, l'agent ne revient PAS en arrière seul : il le dit, et le retour arrière est un
// autre ordre signé (core.compose.rollback). Aucune commande ne passe par un shell.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/fumee"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/sondes"
)

// Phases d'un déploiement compose (jusqu'où il est allé).
const (
	PhaseVerification   = "verification"   // arbre, fetch, commit : rien n'est touché
	PhaseArbre          = "arbre"          // l'arbre est placé sur le commit
	PhaseReconstruction = "reconstruction" // docker compose up --build
	PhaseSante          = "sante"          // attente de l'état sain
	PhaseGestes         = "gestes"         // gestes après déploiement
	PhaseTermine        = "termine"
)

const (
	fichierCompose       = "compose.json"
	historiqueComposeMax = 50
	historiqueAnnonce    = 20
	lignesBuildDefaut    = 400
	finBuild             = 20
)

// DemandeCompose : un ordre compose accepté (paramètres déjà validés par le vérificateur).
type DemandeCompose struct {
	Env      string
	Commit   string
	Services []string
	Retour   bool // core.compose.rollback : le commit doit être un déploiement enregistré
	OrdreID  string
}

// SanteService : l'état d'un service reconstruit à la fin de l'attente.
type SanteService struct {
	Service string `json:"service"`
	State   string `json:"state"` // « cas-api-1 running/healthy »
	Healthy bool   `json:"healthy"`
}

// GesteBilan : un geste après déploiement.
type GesteBilan struct {
	Action string `json:"action"`
	Status string `json:"status"` // succeeded, failed, skipped
	Reason string `json:"reason,omitempty"`
}

// BilanCompose : ce que le résultat signé dit d'un déploiement compose.
type BilanCompose struct {
	Path     string         `json:"path"`
	Remote   string         `json:"remote"`
	Branch   string         `json:"branch"`
	Commit   string         `json:"commit"`
	Previous string         `json:"previous,omitempty"` // HEAD trouvé avant (le retour arrière y ramène)
	Services []string       `json:"services"`
	Rollback bool           `json:"rollback,omitempty"`
	Phase    string         `json:"phase"`
	Moved    bool           `json:"tree_moved"` // l'arbre a changé de commit
	Health   []SanteService `json:"health,omitempty"`
	After    []GesteBilan   `json:"after_deploy,omitempty"`
	// Smoke : tests de fumée lancés après un déploiement réussi (source.smoke). Leur échec ne change pas l'issue
	// de l'ordre (le déploiement a bien eu lieu) ; il est signalé, et le retour arrière se propose à signer.
	Smoke      *fumee.Rapport `json:"smoke,omitempty"`
	DurationMs int64          `json:"duration_ms"`
	Fin        []string       `json:"-"` // dernières lignes de la reconstruction (jointes au résultat, masquées)
}

// Touche : la vérification est passée ; l'arbre et les services sont ceux que l'ordre a laissés.
func (b *BilanCompose) Touche() bool {
	return b != nil && b.Phase != "" && b.Phase != PhaseVerification
}

// EntreeCompose : un déploiement enregistré (compose.json), du plus récent au plus ancien.
type EntreeCompose struct {
	Order      string   `json:"order_id"`
	Commit     string   `json:"commit"`
	Subject    string   `json:"subject,omitempty"`
	Previous   string   `json:"previous,omitempty"`
	Services   []string `json:"services"`
	Rollback   bool     `json:"rollback,omitempty"`
	Status     string   `json:"status"` // succeeded, failed
	Reason     string   `json:"reason,omitempty"`
	Phase      string   `json:"phase"`
	At         int64    `json:"at"`
	DurationMs int64    `json:"duration_ms"`
}

// EtatSource : ce que l'agent annonce au central (inventaire, clé « source »).
type EtatSource struct {
	Env         string          `json:"env"`
	Path        string          `json:"path"`
	Remote      string          `json:"remote"`
	Branch      string          `json:"branch"`
	Services    []string        `json:"services"`     // services qui se reconstruisent (build: true)
	AfterDeploy []string        `json:"after_deploy"` // gestes après déploiement, dans l'ordre
	Head        *Commit         `json:"head"`         // commit de l'arbre
	OnBranch    bool            `json:"on_branch"`
	Modified    int             `json:"modified"` // fichiers suivis modifiés (0 : arbre propre)
	Commits     []Commit        `json:"commits"`  // derniers commits de <remote>/<branche>
	FetchedAt   int64           `json:"fetched_at,omitempty"`
	FetchEvery  int64           `json:"fetch_every"`
	Error       string          `json:"error,omitempty"`
	History     []EntreeCompose `json:"history"`
	Rollback    []string        `json:"rollback_targets"` // commits acceptés par core.compose.rollback
	Busy        bool            `json:"busy"`
}

// Pile : le déploiement compose d'un agent (un projet).
type Pile struct {
	Manifeste *manifeste.Manifeste
	Base      string // dossier de kantama.yaml (chemins compose relatifs)
	Dossier   string // état de l'agent : compose.json
	Cmd       Commandeur
	// Geste lance un geste après déploiement : une action déclarée, sans paramètre, sous l'ordre de déploiement.
	Geste      func(ctx context.Context, env, action, ordreID string, rapport Rapport) error
	Maintenant func() time.Time
	Pas        time.Duration // attente de l'état sain : entre deux relevés (défaut 2 s)
	LignesMax  int           // lignes de la reconstruction transmises en direct (défaut 400)
	// Surcouche : chemin de la surcouche compose des variables Kantama de env ("" sans variable), ajoutée en dernier
	// `-f` à la reconstruction et aux relevés : la valeur Kantama l'emporte sur le compose du développeur.
	Surcouche func(env string) string

	verrou   sync.Mutex // un déploiement à la fois
	gitMu    sync.Mutex // un git à la fois (fetch périodique, inventaire, déploiement)
	mu       sync.Mutex
	occupe   bool
	fetchLe  int64
	fetchErr string
}

func (p *Pile) maintenant() time.Time {
	if p.Maintenant != nil {
		return p.Maintenant()
	}
	return time.Now()
}

func (p *Pile) src() *manifeste.Source { return p.Manifeste.Source }

func (p *Pile) refDistante() string { return "refs/remotes/" + p.src().Remote + "/" + p.src().Branch }

func (p *Pile) git(ctx context.Context, args ...string) ([]byte, error) {
	return p.Cmd.Sortie(ctx, "git", append([]string{"-C", p.src().Path}, args...)...)
}

// pile : fichiers compose et de variables des services « build » (identiques : vérifié par le manifeste), qui doivent
// tous exister ; les variables sont transmises par Docker Compose seul (--env-file), jamais lues par l'agent.
//
// env : environnement de l'ordre ; sa surcouche des variables Kantama, si elle existe, passe en dernier `-f`.
func (p *Pile) pile(env string) ([]string, []string, error) {
	build := p.Manifeste.ServicesBuild()
	if len(build) == 0 {
		return nil, nil, fmt.Errorf("%w : aucun service build", ErrRefus)
	}
	s := p.Manifeste.ServiceNomme(build[0])
	f, v := s.Compose.Absolus(p.Base), s.EnvFile.Absolus(p.Base)
	for _, x := range append(append([]string{}, f...), v...) {
		if st, err := os.Stat(x); err != nil || st.IsDir() {
			return nil, nil, fmt.Errorf("fichier introuvable : %s", x)
		}
	}
	if p.Surcouche != nil {
		if sc := p.Surcouche(env); sc != "" {
			f = append(append([]string{}, f...), sc)
		}
	}
	return f, v, nil
}

func composeArgv(f, v []string, args ...string) []string {
	return append(manifeste.ArgumentsCompose(f, v...), args...)
}

// ── Source Git ────────────────────────────────────────────────────────────────

// Recuperer : `git fetch` de la seule branche déclarée (référence distante forcée, comme le refspec par défaut).
func (p *Pile) Recuperer(ctx context.Context) error {
	s := p.src()
	p.gitMu.Lock()
	_, err := p.git(ctx, "fetch", "--quiet", "--no-tags", s.Remote, "+refs/heads/"+s.Branch+":"+p.refDistante())
	p.gitMu.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	p.fetchLe = p.maintenant().Unix()
	p.fetchErr = ""
	if err != nil {
		p.fetchErr = "git fetch : " + derniereLigne(err.Error())
	}
	return err
}

func derniereLigne(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.LastIndex(s, "\n"); i >= 0 {
		s = s[i+1:]
	}
	if len(s) > 300 {
		s = s[:300] + "…"
	}
	return s
}

// lireCommits : sortie de `git log --format=%H%x1f%an%x1f%ct%x1f%s`.
func lireCommits(out []byte) []Commit {
	liste := []Commit{}
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		p := strings.SplitN(l, "\x1f", 4)
		if len(p) != 4 || !reCommit.MatchString(p[0]) {
			continue
		}
		t, _ := strconv.ParseInt(p[2], 10, 64)
		liste = append(liste, Commit{SHA: p[0], Auteur: p[1], Le: t, Sujet: p[3]})
	}
	return liste
}

const formatCommit = "--format=%H%x1f%an%x1f%ct%x1f%s"

// arbre : HEAD, la branche où il est (référence complète, "" si détaché) et les fichiers suivis modifiés.
func (p *Pile) arbre(ctx context.Context) (head *Commit, branche string, modifs []string, err error) {
	out, err := p.git(ctx, "log", "-1", formatCommit, "HEAD")
	if err != nil {
		return nil, "", nil, fmt.Errorf("lecture de %s : %v", p.src().Path, derniereLigne(err.Error()))
	}
	if l := lireCommits(out); len(l) == 1 {
		head = &l[0]
	} else {
		return nil, "", nil, fmt.Errorf("HEAD illisible dans %s", p.src().Path)
	}
	if b, err := p.git(ctx, "symbolic-ref", "-q", "HEAD"); err == nil {
		branche = strings.TrimSpace(string(b))
	}
	st, err := p.git(ctx, "status", "--porcelain=v1", "--untracked-files=no")
	if err != nil {
		return nil, "", nil, fmt.Errorf("git status : %v", derniereLigne(err.Error()))
	}
	for _, l := range strings.Split(string(st), "\n") {
		if strings.TrimSpace(l) != "" {
			modifs = append(modifs, strings.TrimRight(l, "\r"))
		}
	}
	return head, branche, modifs, nil
}

// CommitDeploye : le commit de l'arbre de travail (celui qui tourne), pour le suivi de la branche sur GitHub.
func (p *Pile) CommitDeploye(ctx context.Context) (string, error) {
	p.gitMu.Lock()
	defer p.gitMu.Unlock()
	out, err := p.git(ctx, "rev-parse", "--verify", "-q", "HEAD")
	if err != nil {
		return "", fmt.Errorf("lecture de %s : %v", p.src().Path, derniereLigne(err.Error()))
	}
	return strings.TrimSpace(string(out)), nil
}

// ── Historique ───────────────────────────────────────────────────────────────

func (p *Pile) fichier() string { return filepath.Join(p.Dossier, fichierCompose) }

// Historique : les déploiements enregistrés, du plus récent au plus ancien.
func (p *Pile) Historique() []EntreeCompose {
	var f struct {
		Deployments []EntreeCompose `json:"deployments"`
	}
	data, err := os.ReadFile(p.fichier())
	if err != nil || json.Unmarshal(data, &f) != nil || f.Deployments == nil {
		return []EntreeCompose{}
	}
	return f.Deployments
}

func (p *Pile) enregistrer(e EntreeCompose) error {
	l := append([]EntreeCompose{e}, p.Historique()...)
	if len(l) > historiqueComposeMax {
		l = l[:historiqueComposeMax]
	}
	data, err := json.MarshalIndent(map[string]any{"deployments": l}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(p.Dossier, 0o700); err != nil {
		return err
	}
	tmp := p.fichier() + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, p.fichier())
}

// CiblesRetour : les commits qu'un retour arrière peut viser — un commit réussi d'un déploiement enregistré, ou le
// commit trouvé en place avant un déploiement enregistré (celui qu'il a remplacé).
func CiblesRetour(h []EntreeCompose) []string {
	l := []string{}
	for _, e := range h {
		if e.Status == "succeeded" && !slices.Contains(l, e.Commit) {
			l = append(l, e.Commit)
		}
		if e.Previous != "" && !slices.Contains(l, e.Previous) {
			l = append(l, e.Previous)
		}
	}
	return l
}

// ── Déployer ─────────────────────────────────────────────────────────────────

func refus(format string, a ...any) error {
	return fmt.Errorf("%w : %s", ErrRefus, fmt.Sprintf(format, a...))
}

// Deployer exécute un ordre compose (déploiement ou retour arrière).
func (p *Pile) Deployer(ctx context.Context, d DemandeCompose, rapport Rapport) (b BilanCompose, err error) {
	s := p.src()
	b = BilanCompose{Path: s.Path, Remote: s.Remote, Branch: s.Branch, Commit: d.Commit, Services: append([]string{}, d.Services...),
		Rollback: d.Retour, Phase: PhaseVerification}
	if !reCommit.MatchString(d.Commit) {
		return b, refus("commit %q (40 caractères hexadécimaux attendus)", d.Commit)
	}
	if d.Env != s.Env {
		return b, refus("le déploiement compose se signe en %s, pas en %s", s.Env, d.Env)
	}
	build := p.Manifeste.ServicesBuild()
	if len(d.Services) == 0 {
		return b, refus("aucun service à reconstruire")
	}
	for i, n := range d.Services {
		if !slices.Contains(build, n) || slices.Contains(d.Services[:i], n) {
			return b, refus("service %q : absent de la liste build, ou en double", n)
		}
	}
	if !p.verrou.TryLock() {
		return b, refus("un déploiement compose est déjà en cours")
	}
	defer p.verrou.Unlock()
	p.mu.Lock()
	p.occupe = true
	p.mu.Unlock()
	debut := p.maintenant()
	dire := func(etape string) func(string) { return func(l string) { rapport(etape, l) } }
	sujet := ""
	defer func() {
		b.DurationMs = p.maintenant().Sub(debut).Milliseconds()
		p.mu.Lock()
		p.occupe = false
		p.mu.Unlock()
		if !b.Touche() {
			return // rien n'a été touché : rien à enregistrer (le refus est dans le résultat signé)
		}
		e := EntreeCompose{Order: d.OrdreID, Commit: d.Commit, Subject: sujet, Previous: b.Previous, Services: b.Services, Rollback: d.Retour,
			Status: "succeeded", Phase: b.Phase, At: debut.Unix(), DurationMs: b.DurationMs}
		if err != nil {
			e.Status, e.Reason = "failed", derniereLigne(err.Error())
		}
		if errE := p.enregistrer(e); errE != nil && err == nil {
			err = fmt.Errorf("déploiement réussi, mais non enregistré : %w", errE)
		}
	}()

	// 1. L'arbre : sur la branche déclarée, sans modification locale (rien ne sera écrasé).
	src := dire("source")
	src(fmt.Sprintf("arbre %s · branche %s · %s/%s", s.Path, s.Branch, s.Remote, s.Branch))
	head, branche, modifs, err := p.arbreVerrouille(ctx)
	if err != nil {
		return b, err
	}
	if branche != "refs/heads/"+s.Branch {
		ou := "HEAD détachée"
		if branche != "" {
			ou = "sur " + strings.TrimPrefix(branche, "refs/heads/")
		}
		return b, refus("l'arbre de %s n'est pas sur la branche %s (%s) : rien n'est touché", s.Path, s.Branch, ou)
	}
	if len(modifs) > 0 {
		montre := modifs[:min(5, len(modifs))]
		return b, refus("arbre modifié (%d fichier(s) suivi(s) : %s) : aucune modification locale n'est écrasée, rien n'est touché",
			len(modifs), strings.Join(montre, " ; "))
	}
	b.Previous = head.SHA
	src(fmt.Sprintf("arbre propre, sur %s (%s)", head.SHA[:12], head.Sujet))

	// 2. git fetch.
	src("git fetch " + s.Remote + " " + s.Branch)
	if err := p.Recuperer(ctx); err != nil {
		return b, fmt.Errorf("git fetch impossible, rien n'est touché : %s", derniereLigne(err.Error()))
	}

	// 3. Le commit : sur <remote>/<branche>, ou (retour arrière) un déploiement enregistré.
	if _, err := p.git(ctx, "cat-file", "-e", d.Commit+"^{commit}"); err != nil {
		return b, refus("commit %s introuvable dans %s", d.Commit[:12], s.Path)
	}
	historique := p.Historique()
	cibles := CiblesRetour(historique)
	if d.Retour {
		if !slices.Contains(cibles, d.Commit) {
			return b, refus("le commit %s n'est pas un déploiement enregistré par l'agent : un retour arrière ne vise qu'un commit déjà déployé", d.Commit[:12])
		}
	} else if _, err := p.git(ctx, "merge-base", "--is-ancestor", d.Commit, p.refDistante()); err != nil {
		return b, refus("le commit %s n'est pas sur %s/%s : rien n'est touché", d.Commit[:12], s.Remote, s.Branch)
	}
	// Aucun commit local ne doit être perdu : HEAD est sur <remote>/<branche>, ou un commit déjà déployé.
	if head.SHA != d.Commit && !slices.Contains(cibles, head.SHA) {
		if _, err := p.git(ctx, "merge-base", "--is-ancestor", head.SHA, p.refDistante()); err != nil {
			return b, refus("l'arbre est sur %s, absent de %s/%s (commit local ?) : rien n'est touché", head.SHA[:12], s.Remote, s.Branch)
		}
	}
	if out, err := p.git(ctx, "log", "-1", formatCommit, d.Commit); err == nil {
		if l := lireCommits(out); len(l) == 1 {
			sujet = l[0].Sujet
		}
	}
	quoi := "sur " + s.Remote + "/" + s.Branch
	if d.Retour {
		quoi = "déjà déployé (retour arrière)"
	}
	src(fmt.Sprintf("commit %s vérifié : %s · %s", d.Commit[:12], quoi, sujet))

	// 4. Placement : `git reset --keep` garde la branche (un `git pull` à la main reste possible), ne touche à aucun
	// fichier non suivi, et refuse plutôt que d'écraser quoi que ce soit.
	b.Phase = PhaseArbre
	if head.SHA == d.Commit {
		src("l'arbre est déjà sur ce commit : reconstruction seule")
	} else {
		p.gitMu.Lock()
		_, err := p.git(ctx, "reset", "--keep", "--quiet", d.Commit)
		p.gitMu.Unlock()
		if err != nil {
			b.Phase = PhaseVerification
			return b, fmt.Errorf("git a refusé de placer l'arbre (rien n'est écrasé, rien n'est touché) : %s", derniereLigne(err.Error()))
		}
		if h, _, _, err := p.arbreVerrouille(ctx); err != nil || h.SHA != d.Commit {
			return b, fmt.Errorf("l'arbre n'est pas sur %s après le placement", d.Commit[:12])
		}
		b.Moved = true
		src(fmt.Sprintf("arbre placé sur %s (branche %s, %s → %s)", d.Commit[:12], s.Branch, head.SHA[:12], d.Commit[:12]))
	}
	apres := func(quoi string, e error) error {
		retour := "aucun retour arrière automatique"
		if b.Previous != "" && b.Previous != d.Commit {
			retour = fmt.Sprintf("l'agent ne revient pas en arrière seul : revenir à %s se signe depuis la console", b.Previous[:12])
		}
		return fmt.Errorf("%s : %s ; l'arbre est sur %s, %s", quoi, derniereLigne(e.Error()), d.Commit[:12], retour)
	}

	// 5. Reconstruction : les fichiers compose et env_file du manifeste ; seuls les services signés (--no-deps).
	b.Phase = PhaseReconstruction
	f, v, err := p.pile(d.Env)
	if err != nil {
		return b, apres("reconstruction impossible", err)
	}
	argv := composeArgv(f, v, append([]string{"up", "--detach", "--build", "--no-deps"}, d.Services...)...)
	rb := dire("build")
	rb("$ docker " + strings.Join(argv, " "))
	lignes, transmises := 0, 0
	maxL := p.LignesMax
	if maxL <= 0 {
		maxL = lignesBuildDefaut
	}
	var mu sync.Mutex
	err = p.Cmd.Lancer(ctx, func(l string) {
		mu.Lock()
		defer mu.Unlock()
		lignes++
		b.Fin = append(b.Fin, l)
		if len(b.Fin) > finBuild {
			b.Fin = b.Fin[1:]
		}
		switch {
		case transmises < maxL:
			transmises++
			rb(l)
		case transmises == maxL:
			transmises++
			rb(fmt.Sprintf("… sortie tronquée : %d premières lignes transmises en direct ; les dernières sont jointes au résultat", maxL))
		}
	}, "docker", argv...)
	if err != nil {
		return b, apres("reconstruction en échec", err)
	}
	rb(fmt.Sprintf("reconstruction terminée (%d ligne(s))", lignes))

	// 6. État sain, d'après le healthcheck Docker (ou « running » sans healthcheck), avec un délai borné.
	b.Phase = PhaseSante
	b.Health, err = p.attendreSante(ctx, f, v, d.Services, s.Sante(), dire("sante"))
	if err != nil {
		return b, apres("services pas sains", err)
	}

	// 7. Gestes après déploiement, dans l'ordre ; le premier en échec arrête les suivants.
	b.Phase = PhaseGestes
	g := dire("gestes")
	arret := ""
	for _, id := range s.AfterDeploy {
		if arret != "" {
			b.After = append(b.After, GesteBilan{Action: id, Status: "skipped", Reason: arret})
			continue
		}
		g("geste après déploiement : " + id)
		var e error
		if p.Geste == nil {
			e = errors.New("gestes non pris en charge par cet agent")
		} else {
			e = p.Geste(ctx, d.Env, id, d.OrdreID, func(_, l string) { g(l) })
		}
		if e != nil {
			b.After = append(b.After, GesteBilan{Action: id, Status: "failed", Reason: derniereLigne(e.Error())})
			arret = "après l'échec de " + id
			err = apres("geste après déploiement "+id+" en échec", e)
			continue
		}
		b.After = append(b.After, GesteBilan{Action: id, Status: "succeeded"})
	}
	if err != nil {
		return b, err
	}
	b.Phase = PhaseTermine
	g(fmt.Sprintf("déployé : %s · %s", d.Commit[:12], strings.Join(d.Services, ", ")))
	return b, nil
}

func (p *Pile) arbreVerrouille(ctx context.Context) (*Commit, string, []string, error) {
	p.gitMu.Lock()
	defer p.gitMu.Unlock()
	return p.arbre(ctx)
}

// attendreSante : relevé de chaque service jusqu'à ce que tous soient sains ; échec tout de suite sur un état sans
// retour (unhealthy, exited, dead), ou au bout du délai.
func (p *Pile) attendreSante(ctx context.Context, f, v, services []string, delai time.Duration, dire func(string)) ([]SanteService, error) {
	pas := p.Pas
	if pas <= 0 {
		pas = 2 * time.Second
	}
	fin := p.maintenant().Add(delai)
	dire(fmt.Sprintf("attente de l'état sain (healthcheck Docker) de %s, %s au plus", strings.Join(services, ", "), delai))
	vus := map[string]string{}
	for {
		var res []SanteService
		raisons, definitif := []string{}, ""
		for _, sv := range services {
			argv := composeArgv(f, v, "ps", "--all", "--format", "json", sv)
			out, err := p.Cmd.Sortie(ctx, "docker", argv...)
			var ve sondes.Verdict
			if err != nil {
				ve = sondes.Verdict{Raison: "docker compose ps : " + derniereLigne(err.Error()), Resume: "illisible"}
			} else if l, err := sondes.LireCompose(out); err != nil {
				ve = sondes.Verdict{Raison: err.Error(), Resume: "illisible"}
			} else {
				ve = sondes.Juger(l)
			}
			if vus[sv] != ve.Resume {
				vus[sv] = ve.Resume
				dire(sv + " : " + ve.Resume)
			}
			res = append(res, SanteService{Service: sv, State: ve.Resume, Healthy: ve.Sain})
			if !ve.Sain {
				raisons = append(raisons, sv+" : "+ve.Raison)
				if ve.Definitif && definitif == "" {
					definitif = sv + " : " + ve.Raison
				}
			}
		}
		if len(raisons) == 0 {
			dire("tous les services reconstruits sont sains")
			return res, nil
		}
		if definitif != "" {
			return res, errors.New(definitif)
		}
		if !p.maintenant().Before(fin) {
			return res, fmt.Errorf("toujours pas sains après %s (%s)", delai, strings.Join(raisons, " ; "))
		}
		select {
		case <-ctx.Done():
			return res, ctx.Err()
		case <-time.After(pas):
		}
	}
}

// ── Inventaire et fetch périodique ───────────────────────────────────────────

// Etat : ce que l'agent annonce (rafraichir : `git fetch` d'abord). Lecture seule.
func (p *Pile) Etat(ctx context.Context, rafraichir bool) EtatSource {
	s := p.src()
	e := EtatSource{Env: s.Env, Path: s.Path, Remote: s.Remote, Branch: s.Branch, Services: p.Manifeste.ServicesBuild(),
		AfterDeploy: append([]string{}, s.AfterDeploy...), Commits: []Commit{}, FetchEvery: int64(s.Fetch() / time.Second)}
	if e.AfterDeploy == nil {
		e.AfterDeploy = []string{}
	}
	if rafraichir {
		_ = p.Recuperer(ctx)
	}
	p.gitMu.Lock()
	head, branche, modifs, err := p.arbre(ctx)
	var commits []byte
	var errLog error
	if err == nil {
		commits, errLog = p.git(ctx, "log", "-n", strconv.Itoa(commitsAffiches), formatCommit, p.refDistante())
	}
	p.gitMu.Unlock()
	p.mu.Lock()
	e.FetchedAt, e.Error, e.Busy = p.fetchLe, p.fetchErr, p.occupe
	p.mu.Unlock()
	switch {
	case err != nil:
		e.Error = err.Error()
	case errLog != nil:
		if e.Error == "" {
			e.Error = "branche " + s.Remote + "/" + s.Branch + " pas encore récupérée"
		}
	default:
		e.Commits = lireCommits(commits)
	}
	e.Head, e.OnBranch, e.Modified = head, branche == "refs/heads/"+s.Branch, len(modifs)
	h := p.Historique()
	e.Rollback = CiblesRetour(h)
	if len(h) > historiqueAnnonce {
		h = h[:historiqueAnnonce]
	}
	e.History = h
	return e
}

// Tourner : `git fetch` tout de suite puis à chaque intervalle déclaré (source.fetch_every) ; `change` est appelé
// quand la branche distante a bougé (ou que l'erreur de fetch a changé) : l'inventaire repart avec les commits.
func (p *Pile) Tourner(ctx context.Context, change func()) {
	lire := func() string {
		p.gitMu.Lock()
		defer p.gitMu.Unlock()
		out, _ := p.git(ctx, "rev-parse", "--verify", "-q", p.refDistante())
		return strings.TrimSpace(string(out))
	}
	for {
		avant := lire()
		p.mu.Lock()
		errAvant := p.fetchErr
		p.mu.Unlock()
		c, annuler := context.WithTimeout(ctx, 2*time.Minute)
		_ = p.Recuperer(c)
		annuler()
		p.mu.Lock()
		errApres := p.fetchErr
		p.mu.Unlock()
		if (lire() != avant || errApres != errAvant) && change != nil && ctx.Err() == nil {
			change()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(p.src().Fetch()):
		}
	}
}
