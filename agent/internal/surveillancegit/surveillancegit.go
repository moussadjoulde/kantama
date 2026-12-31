// Package surveillancegit : déploiement préparé à partir de Git.
//
// L'agent suit la branche déployée sur GitHub (bloc source.watch), avec le jeton du connecteur github qu'il détient
// déjà, chiffré pour lui seul : aucun secret GitHub ne passe par le central. Quand la tête de la branche n'est plus
// le commit qui tourne, il relève l'état de la CI de ce commit et les fichiers modifiés depuis le commit déployé, en
// déduit les services à reconstruire, et l'annonce au central (message « git_update »). Le central ne fait que
// présenter la proposition : l'ordre se prépare au clic et se signe, rien ne part seul.
package surveillancegit

import (
	"context"
	"fmt"
	"net/url"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/connecteurs"
	"kantama/agent/internal/manifeste"
)

// États de la CI d'un commit.
const (
	CISucces  = "success" // vérifications terminées et réussies
	CIEchec   = "failure" // au moins une vérification en échec
	CIEnCours = "pending" // au moins une vérification pas encore terminée
	CIAbsente = "absent"  // aucune vérification sur ce commit
	CIBloquee = "blocked" // vérifications non démarrées : facturation GitHub (paiement ou limite de dépenses)
)

// Délais de reprise après une erreur (réseau, API) : croissants, jamais plus d'une lecture par période.
const (
	repriseMin = time.Minute
	repriseMax = 30 * time.Minute
)

// CI : l'état de la CI d'un commit, tel que GitHub le rapporte.
type CI struct {
	Etat    string `json:"state"`
	URL     string `json:"url,omitempty"`
	Details string `json:"details,omitempty"`
}

// Suivi : la surveillance d'une branche.
type Suivi struct {
	Manifeste *manifeste.Manifeste
	Base      string // dossier de kantama.yaml (chemins compose relatifs)
	Client    *connecteurs.Client
	// Jeton : valeur de la variable `nom` de la cible `connecteur` dans `env` (magasin des secrets de l'agent).
	Jeton func(env, connecteur, nom string) (string, bool)
	// Deploye : le commit de l'arbre de travail (celui qui tourne).
	Deploye func(ctx context.Context) (string, error)
	// LireFichier : lecture d'un fichier compose déclaré (défaut os.ReadFile ; remplaçable en test).
	LireFichier func(chemin string) ([]byte, error)
	// Envoyer : remet un message au central (file d'envoi).
	Envoyer    func(map[string]any)
	Dire       func(format string, a ...any)
	Maintenant func() time.Time

	mu       sync.Mutex
	annonce  string // dernière annonce faite (commit + état de la CI) : jamais deux fois la même
	derniere string // dernière erreur dite (jamais répétée à chaque passage)
}

func (s *Suivi) maintenant() time.Time {
	if s.Maintenant != nil {
		return s.Maintenant()
	}
	return time.Now()
}

func (s *Suivi) dire(format string, a ...any) {
	if s.Dire != nil {
		s.Dire(format, a...)
	}
}

func (s *Suivi) watch() *manifeste.Watch { return s.Manifeste.Source.Watch }

func (s *Suivi) connecteur() *manifeste.Connector {
	return s.Manifeste.ConnecteurNomme(s.watch().GitHub)
}

// appel : une lecture de l'API GitHub (reprise sur limite de débit et erreur réseau par le client).
func (s *Suivi) appel(ctx context.Context, jeton, chemin string, q url.Values, sortie any) error {
	r, err := s.Client.Appeler(ctx, connecteurs.Requete{Fournisseur: manifeste.GitHub, Jeton: jeton, Methode: "GET", Chemin: chemin, Query: q, Lecture: true})
	if err != nil {
		return err
	}
	return r.JSON(sortie)
}

func (s *Suivi) depot(suite string) string {
	p := strings.SplitN(s.watch().Repo, "/", 2)
	return "/repos/" + url.PathEscape(p[0]) + "/" + url.PathEscape(p[1]) + suite
}

// segments : une référence git dans un chemin d'URL (chaque segment échappé, les « / » gardés).
func segments(ref string) string {
	parts := strings.Split(ref, "/")
	for i, x := range parts {
		parts[i] = url.PathEscape(x)
	}
	return strings.Join(parts, "/")
}

// Passage : une lecture. Rien n'est envoyé si rien n'a changé depuis la dernière annonce.
func (s *Suivi) Passage(ctx context.Context) error {
	c := s.connecteur()
	jeton, ok := s.Jeton(c.Env, c.Name, c.Token)
	if !ok || jeton == "" {
		return fmt.Errorf("jeton absent : saisissez la variable %s du connecteur %s (page Variables)", c.Token, c.Name)
	}
	src := s.Manifeste.Source
	var tete struct {
		SHA     string `json:"sha"`
		HTMLURL string `json:"html_url"`
		Commit  struct {
			Message string `json:"message"`
			Author  struct {
				Name string `json:"name"`
			} `json:"author"`
		} `json:"commit"`
	}
	if err := s.appel(ctx, jeton, s.depot("/commits/"+segments(src.Branch)), nil, &tete); err != nil {
		return fmt.Errorf("tête de %s : %w", src.Branch, err)
	}
	if !reSHA(tete.SHA) {
		return fmt.Errorf("tête de %s illisible", src.Branch)
	}
	deploye, err := s.Deploye(ctx)
	if err != nil {
		return err
	}
	if strings.EqualFold(tete.SHA, deploye) {
		// La tête tourne déjà : la proposition précédente (s'il y en a une) est close.
		if s.marquer("deploye:" + tete.SHA) {
			s.envoyer(map[string]any{"commit": tete.SHA, "deployed": true})
		}
		return nil
	}
	ci, err := s.ci(ctx, jeton, tete.SHA)
	if err != nil {
		return fmt.Errorf("CI de %s : %w", court(tete.SHA), err)
	}
	cle := tete.SHA + ":" + ci.Etat
	s.mu.Lock()
	deja := s.annonce == cle
	s.mu.Unlock()
	if deja {
		return nil
	}
	services, raison := s.services(ctx, jeton, deploye, tete.SHA)
	titre, _, _ := strings.Cut(tete.Commit.Message, "\n")
	s.envoyer(map[string]any{
		"commit":       tete.SHA,
		"previous":     deploye,
		"title":        borne(strings.TrimSpace(titre), 200),
		"author":       borne(tete.Commit.Author.Name, 100),
		"url":          tete.HTMLURL,
		"ci":           ci,
		"services":     services,
		"reason":       raison,
		"procedure":    s.watch().Procedure,
		"env":          src.Env,
		"after_deploy": strings.Join(src.AfterDeploy, ","),
	})
	s.marquer(cle)
	return nil
}

// marquer : retient l'annonce ; faux si elle était déjà faite.
func (s *Suivi) marquer(cle string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.annonce == cle {
		return false
	}
	s.annonce = cle
	return true
}

func (s *Suivi) envoyer(m map[string]any) {
	m["type"] = "git_update"
	m["branch"] = s.Manifeste.Source.Branch
	m["at"] = s.maintenant().Unix()
	if s.Envoyer != nil {
		s.Envoyer(m)
	}
}

// Tourner : un passage tout de suite puis à chaque intervalle déclaré ; après une erreur, attente croissante (de
// 1 min à 30 min) et l'erreur n'est dite qu'une fois tant qu'elle ne change pas.
func (s *Suivi) Tourner(ctx context.Context) {
	reprise := time.Duration(0)
	for {
		c, annuler := context.WithTimeout(ctx, 2*time.Minute)
		err := s.Passage(c)
		annuler()
		attente := s.watch().Intervalle()
		if err != nil {
			if reprise == 0 {
				reprise = repriseMin
			} else {
				reprise = min(reprise*2, repriseMax)
			}
			attente = max(attente, reprise)
			if msg := err.Error(); msg != s.derniere {
				s.derniere = msg
				s.dire("Suivi Git : %s (nouvel essai dans %s).\n", msg, attente)
			}
		} else {
			reprise, s.derniere = 0, ""
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(attente):
		}
	}
}

func reSHA(s string) bool {
	if len(s) != 40 {
		return false
	}
	for _, r := range s {
		if !strings.ContainsRune("0123456789abcdef", r) {
			return false
		}
	}
	return true
}

func court(sha string) string {
	if len(sha) > 12 {
		return sha[:12]
	}
	return sha
}

func borne(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

// ── CI ──────────────────────────────────────────────────────────────────────

// ci : vérifications (check runs) et statuts combinés du commit.
func (s *Suivi) ci(ctx context.Context, jeton, sha string) (CI, error) {
	var runs struct {
		Total int `json:"total_count"`
		Runs  []struct {
			ID         int64  `json:"id"`
			Name       string `json:"name"`
			Status     string `json:"status"`
			Conclusion string `json:"conclusion"`
			HTMLURL    string `json:"html_url"`
			Output     struct {
				Annotations int `json:"annotations_count"`
			} `json:"output"`
		} `json:"check_runs"`
	}
	if err := s.appel(ctx, jeton, s.depot("/commits/"+sha+"/check-runs"), url.Values{"per_page": {"100"}}, &runs); err != nil {
		return CI{}, err
	}
	var statut struct {
		State    string `json:"state"`
		Total    int    `json:"total_count"`
		Statuses []struct {
			State     string `json:"state"`
			Context   string `json:"context"`
			TargetURL string `json:"target_url"`
		} `json:"statuses"`
	}
	if err := s.appel(ctx, jeton, s.depot("/commits/"+sha+"/status"), nil, &statut); err != nil {
		return CI{}, err
	}
	if len(runs.Runs) == 0 && statut.Total == 0 {
		return CI{Etat: CIAbsente, Details: "aucune vérification sur ce commit"}, nil
	}
	var echecs, enCours []string
	premierEchec, urlEchec := int64(0), ""
	reussis := 0
	for _, r := range runs.Runs {
		if r.Status != "completed" {
			enCours = append(enCours, r.Name)
			continue
		}
		switch r.Conclusion {
		case "success", "neutral", "skipped":
			reussis++
		default: // failure, timed_out, cancelled, action_required, startup_failure, stale
			echecs = append(echecs, r.Name)
			if premierEchec == 0 && r.Output.Annotations > 0 {
				premierEchec, urlEchec = r.ID, r.HTMLURL
			} else if urlEchec == "" {
				urlEchec = r.HTMLURL
			}
		}
	}
	for _, x := range statut.Statuses {
		switch x.State {
		case "success":
			reussis++
		case "pending":
			enCours = append(enCours, x.Context)
		default: // failure, error
			echecs = append(echecs, x.Context)
			if urlEchec == "" {
				urlEchec = x.TargetURL
			}
		}
	}
	page := "https://github.com/" + s.watch().Repo + "/commit/" + sha + "/checks"
	switch {
	case len(echecs) > 0:
		// Jobs refusés par la facturation : ils « échouent » sans avoir tourné. Ce n'est pas un échec du code.
		if premierEchec != 0 && s.bloqueeParFacturation(ctx, jeton, premierEchec) && len(echecs) == len(runs.Runs) {
			return CI{Etat: CIBloquee, URL: page, Details: "vérifications non démarrées : facturation GitHub (paiement ou limite de dépenses)"}, nil
		}
		return CI{Etat: CIEchec, URL: lien(urlEchec, page), Details: fmt.Sprintf("%d en échec : %s", len(echecs), liste(echecs))}, nil
	case len(enCours) > 0:
		return CI{Etat: CIEnCours, URL: page, Details: fmt.Sprintf("%d en cours : %s", len(enCours), liste(enCours))}, nil
	}
	return CI{Etat: CISucces, URL: page, Details: fmt.Sprintf("%d vérification(s) réussie(s)", reussis)}, nil
}

// bloqueeParFacturation : le message d'annotation de GitHub quand un job n'a pas démarré faute de paiement.
func (s *Suivi) bloqueeParFacturation(ctx context.Context, jeton string, run int64) bool {
	var notes []struct {
		Message string `json:"message"`
	}
	if err := s.appel(ctx, jeton, s.depot(fmt.Sprintf("/check-runs/%d/annotations", run)), nil, &notes); err != nil {
		return false
	}
	for _, n := range notes {
		m := strings.ToLower(n.Message)
		if strings.Contains(m, "spending limit") || strings.Contains(m, "payments have failed") || strings.Contains(m, "billing") {
			return true
		}
	}
	return false
}

func lien(u, defaut string) string {
	if strings.HasPrefix(u, "https://") {
		return u
	}
	return defaut
}

func liste(noms []string) string {
	if len(noms) > 4 {
		return strings.Join(noms[:4], ", ") + fmt.Sprintf(" (+%d)", len(noms)-4)
	}
	return strings.Join(noms, ", ")
}

// ── Services à reconstruire ─────────────────────────────────────────────────

// fichiersMax : GitHub ne détaille pas plus de 300 fichiers dans une comparaison.
const fichiersMax = 300

// services : les services « build » à reconstruire pour passer de `base` à `tete`, et pourquoi.
func (s *Suivi) services(ctx context.Context, jeton, base, tete string) ([]string, string) {
	tous := s.Manifeste.ServicesBuild()
	var cmp struct {
		Status string `json:"status"`
		Files  []struct {
			Filename         string `json:"filename"`
			PreviousFilename string `json:"previous_filename"`
		} `json:"files"`
	}
	if err := s.appel(ctx, jeton, s.depot("/compare/"+base+"..."+tete), nil, &cmp); err != nil {
		return tous, "fichiers modifiés illisibles (" + err.Error() + ") : tous les services construits"
	}
	if cmp.Status == "behind" || cmp.Status == "diverged" {
		return tous, "la branche ne descend pas du commit déployé (" + cmp.Status + ") : tous les services construits"
	}
	if len(cmp.Files) >= fichiersMax {
		return tous, fmt.Sprintf("plus de %d fichiers modifiés : tous les services construits", fichiersMax)
	}
	var fichiers []string
	for _, f := range cmp.Files {
		fichiers = append(fichiers, f.Filename)
		if f.PreviousFilename != "" {
			fichiers = append(fichiers, f.PreviousFilename)
		}
	}
	return Deduire(s.Manifeste, s.Base, s.LireFichier, fichiers)
}

// ignore : fichiers qui n'entrent dans aucune image (documentation, CI, outils de l'éditeur).
func ignore(f string) bool {
	return strings.HasPrefix(f, "docs/") || strings.HasPrefix(f, ".github/") || strings.HasPrefix(f, ".claude/") || strings.HasSuffix(strings.ToLower(f), ".md")
}

// sous : f est dans le dossier d (chemins relatifs au dépôt, « . » = racine).
func sous(f, d string) bool {
	return d == "." || d == "" || f == d || strings.HasPrefix(f, d+"/")
}

// Deduire : services « build » touchés par les fichiers modifiés (chemins relatifs au dépôt). Un service dont le
// contexte de construction est un sous-dossier est touché par ses fichiers. Un service construit depuis la racine
// (monorepo : contexte « . », Dockerfile dans apps/web/) est touché par le dossier de son Dockerfile et par les
// fichiers communs (ceux d'aucun dossier propre à un service : lockfile, paquets partagés…). Un fichier compose
// déclaré modifié, ou un service illisible : tous les services construits, avec la raison.
func Deduire(m *manifeste.Manifeste, base string, lire func(string) ([]byte, error), fichiers []string) ([]string, string) {
	tous := m.ServicesBuild()
	if len(tous) == 0 {
		return tous, "aucun service construit"
	}
	racine := path.Clean(strings.ReplaceAll(m.Source.Path, `\`, "/"))
	premier := m.ServiceNomme(tous[0])
	// Chemins compose absolus : un chemin « /opt/… » l'est même lu sous Windows (essais) ; les autres partent du
	// dossier de kantama.yaml.
	var absolus []string
	for _, f := range premier.Compose {
		if strings.HasPrefix(f, "/") || filepath.IsAbs(f) {
			absolus = append(absolus, f)
		} else {
			absolus = append(absolus, filepath.Join(base, f))
		}
	}
	// Fichiers compose déclarés, relatifs au dépôt.
	var composes []string
	for _, f := range absolus {
		if r, ok := relatif(racine, f); ok {
			composes = append(composes, r)
		}
	}
	for _, f := range fichiers {
		for _, c := range composes {
			if f == c {
				return tous, "fichier compose " + f + " modifié : tous les services construits"
			}
		}
	}
	constructions, err := lireConstructions(absolus, lire)
	if err != nil {
		return tous, "fichiers compose illisibles (" + err.Error() + ") : tous les services construits"
	}
	projet := "."
	if len(composes) > 0 {
		projet = path.Dir(composes[0])
	}
	type cible struct{ contexte, dossier string }
	cibles := map[string]cible{}
	for _, n := range tous {
		b, ok := constructions[n]
		if !ok {
			return tous, "service " + n + " sans bloc build lisible : tous les services construits"
		}
		ctx := path.Clean(path.Join(projet, b.contexte))
		df := b.dockerfile
		if df == "" {
			df = "Dockerfile"
		}
		cibles[n] = cible{contexte: ctx, dossier: path.Dir(path.Clean(path.Join(ctx, df)))}
	}
	// Dossiers propres à un service : contexte (s'il n'est pas la racine) ou dossier du Dockerfile.
	var propres []string
	for _, c := range cibles {
		if c.contexte != "." {
			propres = append(propres, c.contexte)
		} else if c.dossier != "." {
			propres = append(propres, c.dossier)
		}
	}
	commun := func(f string) bool {
		for _, d := range propres {
			if sous(f, d) {
				return false
			}
		}
		return true
	}
	touches := map[string]bool{}
	utiles := 0
	for _, f := range fichiers {
		if ignore(f) {
			continue
		}
		utiles++
		for n, c := range cibles {
			switch {
			case c.contexte != ".":
				if sous(f, c.contexte) {
					touches[n] = true
				}
			case sous(f, c.dossier) || commun(f):
				touches[n] = true
			}
		}
	}
	var res []string
	for _, n := range tous {
		if touches[n] {
			res = append(res, n)
		}
	}
	switch {
	case utiles == 0:
		return []string{}, "seulement de la documentation ou de la CI modifiée : aucune image à reconstruire"
	case len(res) == 0:
		return []string{}, "aucun fichier modifié n'entre dans un service construit"
	}
	return res, fmt.Sprintf("%d fichier(s) modifié(s) : services dont le contexte de construction les contient", utiles)
}

func relatif(racine, f string) (string, bool) {
	f = path.Clean(strings.ReplaceAll(f, `\`, "/"))
	if f == racine {
		return ".", true
	}
	if !strings.HasPrefix(f, racine+"/") {
		return "", false
	}
	return strings.TrimPrefix(f, racine+"/"), true
}
