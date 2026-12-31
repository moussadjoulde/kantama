package derive

// Reconnaissance des déploiements (protocole §66) : un écart sur un service compose (image changée, conteneur
// remplacé, redémarrage, variables, fichier compose) vient le plus souvent d'une mise en production faite sur le
// serveur, hors de Kantama (`git pull` puis `docker compose up --build`). L'agent joint à l'avis signé l'ORIGINE qu'il
// constate, en lecture seule :
//   - « git » (déploiement reconnu) : le dossier du projet compose est une copie Git sans modification locale des
//     fichiers suivis, son commit est sur la branche suivie (source.branch, sinon la branche amont), et le conteneur a
//     démarré après ce commit ;
//   - « compose » : rien de vérifiable par Git (pas de dépôt, modifications locales, commit absent de la branche…) ;
//     la raison est dite. Les écarts du même projet compose restent regroupés.
// L'origine ne change ni l'écart ni son empreinte (ce que core.drift.accept désigne) : elle aide à décider, l'humain
// signe toujours l'acceptation.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Origines d'un écart.
const (
	OrigineGit     = "git"
	OrigineCompose = "compose"
)

// Origine : d'où vient, selon l'agent, l'état observé d'un sujet compose.
type Origine struct {
	Kind        string `json:"kind"`    // git (reconnu), compose (sans commit vérifiable)
	Project     string `json:"project"` // projet compose (étiquette com.docker.compose.project)
	Dir         string `json:"dir"`
	Commit      string `json:"commit,omitempty"`
	Branch      string `json:"branch,omitempty"` // ex. origin/main
	Title       string `json:"title,omitempty"`  // première ligne du message du commit
	CommittedAt int64  `json:"committed_at,omitempty"`
	Reason      string `json:"reason,omitempty"` // pourquoi le commit n'est pas reconnu
	// Earlier : commit d'un déploiement précédent, retrouvé dans l'historique de HEAD (reflog) de la copie : celui qui
	// était en place quand le conteneur a démarré (service non reconstruit depuis).
	Earlier bool `json:"earlier,omitempty"`
}

// cle : ce qui, s'il change, justifie un nouvel avis (même état observé, origine différente).
func (o *Origine) cle() string {
	if o == nil {
		return ""
	}
	return o.Kind + ":" + o.Project + ":" + o.Commit + ":" + o.Reason + ":" + strconv.FormatBool(o.Earlier)
}

// composeVu : le projet compose d'un conteneur observé (étiquettes Docker).
type composeVu struct {
	projet, dossier string
}

// GitSysteme : `git` en lecture seule (aucun verrou d'index, aucun fsmonitor, aucune invite).
type GitSysteme struct{}

func (GitSysteme) Lancer(ctx context.Context, args ...string) ([]byte, []byte, error) {
	var so, se bytes.Buffer
	c := exec.CommandContext(ctx, "git", append([]string{"-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"}, args...)...)
	c.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "LC_ALL=C")
	c.Stdout, c.Stderr = &so, &se
	c.WaitDelay = 5 * time.Second
	err := c.Run()
	return so.Bytes(), se.Bytes(), err
}

var reCommit = regexp.MustCompile(`^[0-9a-f]{40}$`)

// etatGit : ce que Git dit du dossier d'un projet compose (un appel par dossier et par passage).
type etatGit struct {
	commit, branche, titre, raison string
	date                           int64
	historique                     []passageHEAD // reflog de HEAD, du plus récent au plus ancien
	dossier                        string
	anciens                        map[string]*Origine // commit précédent → origine reconnue (nil : refusé)
}

// passageHEAD : HEAD placé sur `commit` à l'heure `at` (reflog).
type passageHEAD struct {
	commit string
	at     int64
}

func (s *Surveillant) git(ctx context.Context, dossier string, args ...string) (string, error) {
	c, annuler := context.WithTimeout(ctx, 10*time.Second)
	defer annuler()
	so, se, err := s.Git.Lancer(c, append([]string{"-C", dossier}, args...)...)
	if err != nil {
		return strings.TrimSpace(string(se)), err
	}
	return strings.TrimSpace(string(so)), nil
}

// brancheSuivie : <remote>/<branch> du bloc source quand le dossier est dans son clone, sinon la branche amont.
func (s *Surveillant) brancheSuivie(ctx context.Context, dossier, racine string) (string, error) {
	if src := s.Manifeste.Source; src != nil && src.Path != "" && src.Branch != "" {
		if r, err := filepath.Rel(filepath.Clean(src.Path), filepath.Clean(racine)); err == nil && r == "." {
			remote := src.Remote
			if remote == "" {
				remote = "origin"
			}
			return remote + "/" + src.Branch, nil
		}
	}
	b, err := s.git(ctx, dossier, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}")
	if err != nil || b == "" || strings.ContainsAny(b, " \n") {
		return "", errors.New("aucune branche suivie (ni source.branch, ni branche amont)")
	}
	return b, nil
}

func (s *Surveillant) lireGit(ctx context.Context, dossier string) etatGit {
	if s.Git == nil {
		return etatGit{raison: "Git indisponible pour l'agent"}
	}
	racine, err := s.git(ctx, dossier, "rev-parse", "--show-toplevel")
	if err != nil {
		if strings.Contains(racine, "dubious ownership") {
			return etatGit{raison: "dépôt Git d'un autre compte que celui de l'agent"}
		}
		return etatGit{raison: "le dossier du projet n'est pas une copie Git"}
	}
	commit, err := s.git(ctx, dossier, "rev-parse", "HEAD")
	if err != nil || !reCommit.MatchString(commit) {
		return etatGit{raison: "commit courant illisible"}
	}
	g := etatGit{commit: commit}
	if l, err := s.git(ctx, dossier, "log", "-1", "--format=%ct%x00%s", "HEAD"); err == nil {
		d, t, _ := strings.Cut(l, "\x00")
		g.date, _ = strconv.ParseInt(d, 10, 64)
		g.titre = borneTexte(t, 120)
	}
	b, err := s.brancheSuivie(ctx, dossier, racine)
	if err != nil {
		g.raison = err.Error()
		return g
	}
	g.branche = b
	if _, err := s.git(ctx, dossier, "merge-base", "--is-ancestor", "HEAD", b); err != nil {
		g.raison = fmt.Sprintf("le commit %s n'est pas sur %s (non poussé, ou branche pas encore relue)", commit[:12], b)
		return g
	}
	modifs, err := s.git(ctx, dossier, "status", "--porcelain", "--untracked-files=no")
	if err != nil {
		g.raison = "état de la copie Git illisible"
		return g
	}
	if modifs != "" {
		g.raison = fmt.Sprintf("%d fichier(s) suivi(s) modifié(s) sur le serveur", len(strings.Split(modifs, "\n")))
		return g
	}
	g.dossier, g.anciens = dossier, map[string]*Origine{}
	if l, err := s.git(ctx, dossier, "reflog", "--date=unix", "--format=%H %gd", "-n", "200", "HEAD"); err == nil {
		g.historique = lireReflog(l)
	}
	return g
}

// lireReflog : lignes « <commit> HEAD@{<heure unix>} ».
func lireReflog(l string) []passageHEAD {
	var h []passageHEAD
	for _, ligne := range strings.Split(l, "\n") {
		c, gd, ok := strings.Cut(strings.TrimSpace(ligne), " ")
		if !ok || !reCommit.MatchString(c) || !strings.HasPrefix(gd, "HEAD@{") || !strings.HasSuffix(gd, "}") {
			continue
		}
		at, err := strconv.ParseInt(gd[len("HEAD@{"):len(gd)-1], 10, 64)
		if err != nil {
			continue
		}
		h = append(h, passageHEAD{commit: c, at: at})
	}
	return h
}

// precedent : le commit en place quand le conteneur a démarré (dernier passage de HEAD avant `debut`), s'il est sur la
// branche suivie et antérieur au démarrage. nil : rien de prouvable.
func (s *Surveillant) precedent(ctx context.Context, g *etatGit, debut int64, base *Origine) *Origine {
	var c string
	for _, p := range g.historique { // du plus récent au plus ancien
		if p.at <= debut {
			c = p.commit
			break
		}
	}
	if c == "" || c == g.commit {
		return nil
	}
	if o, vu := g.anciens[c]; vu {
		return o
	}
	g.anciens[c] = nil
	if _, err := s.git(ctx, g.dossier, "merge-base", "--is-ancestor", c, g.branche); err != nil {
		return nil
	}
	l, err := s.git(ctx, g.dossier, "log", "-1", "--format=%ct%x00%s", c)
	if err != nil {
		return nil
	}
	d, t, _ := strings.Cut(l, "\x00")
	date, _ := strconv.ParseInt(d, 10, 64)
	if date == 0 || date > debut {
		return nil
	}
	o := &Origine{Kind: OrigineGit, Project: base.Project, Dir: base.Dir, Commit: c, Branch: g.branche, Title: borneTexte(t, 120), CommittedAt: date, Earlier: true}
	g.anciens[c] = o
	return o
}

func borneTexte(t string, n int) string {
	t = strings.ToValidUTF8(strings.TrimSpace(t), "")
	for len(t) > n {
		_, l := utf8.DecodeLastRuneInString(t)
		t = t[:len(t)-l]
	}
	return t
}

// origineConcernee : les écarts qu'un déploiement fait à la main explique (services compose et leurs fichiers).
func origineConcernee(e Ecart) bool {
	switch {
	case strings.HasPrefix(e.Subject, "compose/"):
		return e.Check == CtrlImage || e.Check == CtrlConteneur || e.Check == CtrlRedemarre || e.Check == CtrlEnv || e.Check == CtrlInconnu
	case strings.HasPrefix(e.Subject, "compose-file/"):
		return e.Check == CtrlContenu
	}
	return false
}

// attribuer : l'origine de chaque écart concerné (en place). Lecture seule ; un appel Git par dossier.
func (s *Surveillant) attribuer(ctx context.Context, ecarts []Ecart, obs *observation) {
	parDossier := map[string]*etatGit{}
	for i := range ecarts {
		e := &ecarts[i]
		if !origineConcernee(*e) {
			continue
		}
		cv, debut := s.composeDe(e.Subject, obs)
		if cv == nil {
			continue
		}
		g, ok := parDossier[cv.dossier]
		if !ok {
			lu := s.lireGit(ctx, cv.dossier)
			g = &lu
			parDossier[cv.dossier] = g
		}
		o := &Origine{Kind: OrigineCompose, Project: cv.projet, Dir: cv.dossier, Commit: g.commit, Branch: g.branche, Title: g.titre, CommittedAt: g.date, Reason: g.raison}
		if o.Reason == "" && debut > 0 && g.date > 0 && debut < g.date {
			// Service non reconstruit au dernier déploiement : le commit en place quand il a démarré, d'après le reflog.
			if p := s.precedent(ctx, g, debut, o); p != nil {
				e.Origin = p
				continue
			}
			o.Reason = "conteneur démarré avant le commit courant, et aucun commit précédent de la branche retrouvé pour lui"
		}
		if o.Reason == "" {
			o.Kind = OrigineGit
		}
		e.Origin = o
	}
}

// composeDe : le projet compose d'un sujet (conteneur observé, ou fichier compose dans le dossier d'un projet) et
// l'heure de démarrage du conteneur (0 pour un fichier).
func (s *Surveillant) composeDe(sujet string, obs *observation) (*composeVu, int64) {
	if strings.HasPrefix(sujet, "compose/") {
		cv := obs.compose[sujet]
		if cv == nil {
			return nil, 0
		}
		var debut int64
		if sj := obs.sujets[sujet]; sj != nil {
			if t, err := time.Parse(time.RFC3339Nano, sj.StartedAt); err == nil {
				debut = t.Unix()
			}
		}
		return cv, debut
	}
	abs := filepath.Clean(filepath.Join(s.Base, filepath.FromSlash(strings.TrimPrefix(sujet, "compose-file/"))))
	var meilleur *composeVu
	for _, cv := range obs.compose {
		r, err := filepath.Rel(filepath.Clean(cv.dossier), abs)
		if err == nil && !strings.HasPrefix(r, "..") && (meilleur == nil || len(cv.dossier) > len(meilleur.dossier)) {
			meilleur = cv
		}
	}
	return meilleur, 0
}
