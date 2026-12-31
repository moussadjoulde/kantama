package connecteurs

import (
	"context"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// GitHub — https://docs.github.com/en/rest (X-GitHub-Api-Version: 2022-11-28)
//
//	GET  /repos/{owner}/{repo}                                  branche par défaut
//	GET  /repos/{owner}/{repo}/commits?sha=&per_page=10         derniers commits
//	GET  /repos/{owner}/{repo}/pulls?state=open&per_page=&page=  PR ouvertes (en-tête Link rel="next")
//	GET  /repos/{owner}/{repo}/actions/runs?per_page=20         exécutions des workflows
//	POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun | /rerun-failed-jobs   → 201
//	POST /repos/{owner}/{repo}/actions/workflows/{fichier}/dispatches {ref}       → 200 (ou 204)
//	GET  /organizations/{org}/settings/billing/usage?year=&month=  | /users/{nom}/settings/billing/usage
//
// Limite de débit : 403 ou 429 avec x-ratelimit-remaining: 0 (x-ratelimit-reset : heure Unix) ou retry-after.
type github struct{}

var reLienSuivant = regexp.MustCompile(`<([^>]+)>;\s*rel="next"`)

// pageSuivante : le numéro de page du lien « next ». On n'en garde que le NUMÉRO : l'adresse elle-même
// n'est jamais suivie (elle pourrait viser un autre hôte).
func pageSuivante(lien string) int {
	m := reLienSuivant.FindStringSubmatch(lien)
	if m == nil {
		return 0
	}
	u, err := url.Parse(m[1])
	if err != nil {
		return 0
	}
	p, _ := strconv.Atoi(u.Query().Get("page"))
	return p
}

func ghChemin(c *manifeste.Connector, suite string) string {
	p := strings.SplitN(c.Repo, "/", 2)
	return "/repos/" + seg(p[0]) + "/" + seg(p[1]) + suite
}

func ghDate(s string) int64 { return horodatage(s) }

func statutRun(status, conclusion string) string {
	if status != "completed" {
		return ""
	}
	switch conclusion {
	case "success":
		return "ok"
	case "failure", "timed_out", "startup_failure":
		return "panne"
	case "cancelled", "action_required":
		return "alerte"
	}
	return ""
}

func (github) lire(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, e *Etat) error {
	appel := func(chemin string, q url.Values, sortie any) (*Reponse, error) {
		r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.GitHub, Jeton: jeton, Methode: "GET", Chemin: chemin, Query: q})
		if err != nil {
			return nil, err
		}
		return r, r.JSON(sortie)
	}
	var depot struct {
		FullName      string `json:"full_name"`
		DefaultBranch string `json:"default_branch"`
		HTMLURL       string `json:"html_url"`
		Private       bool   `json:"private"`
	}
	if _, err := appel(ghChemin(c, ""), nil, &depot); err != nil {
		return err
	}

	var commits []struct {
		SHA     string `json:"sha"`
		HTMLURL string `json:"html_url"`
		Commit  struct {
			Message string `json:"message"`
			Author  struct {
				Name string `json:"name"`
				Date string `json:"date"`
			} `json:"author"`
		} `json:"commit"`
	}
	if _, err := appel(ghChemin(c, "/commits"), url.Values{"sha": {depot.DefaultBranch}, "per_page": {"10"}}, &commits); err != nil {
		return err
	}
	sc := Section{Kind: "commits", Title: "Derniers commits · " + depot.DefaultBranch, Items: []Element{}}
	for _, k := range commits {
		id := k.SHA
		if len(id) > 7 {
			id = id[:7]
		}
		sc.Items = append(sc.Items, Element{ID: k.SHA, Title: court(k.Commit.Message, 90), Detail: id + " · " + k.Commit.Author.Name,
			At: ghDate(k.Commit.Author.Date), URL: httpsSeulement(k.HTMLURL)})
	}
	sc.Total = len(sc.Items)

	// PR ouvertes : 3 pages de 30 au plus, d'après l'en-tête Link.
	sp := Section{Kind: "pulls", Title: "Pull requests ouvertes", Items: []Element{}}
	for page := 1; page > 0 && page <= pagesMax; {
		var prs []struct {
			Number  int    `json:"number"`
			Title   string `json:"title"`
			HTMLURL string `json:"html_url"`
			Draft   bool   `json:"draft"`
			Updated string `json:"updated_at"`
			User    struct {
				Login string `json:"login"`
			} `json:"user"`
			Head struct {
				Ref string `json:"ref"`
			} `json:"head"`
		}
		r, err := appel(ghChemin(c, "/pulls"), url.Values{"state": {"open"}, "per_page": {"30"}, "page": {strconv.Itoa(page)}}, &prs)
		if err != nil {
			return err
		}
		for _, p := range prs {
			etat := "ouverte"
			if p.Draft {
				etat = "brouillon"
			}
			sp.Items = append(sp.Items, Element{ID: strconv.Itoa(p.Number), Title: fmt.Sprintf("#%d %s", p.Number, court(p.Title, 90)),
				Detail: p.Head.Ref + " · " + p.User.Login, State: etat, At: ghDate(p.Updated), URL: httpsSeulement(p.HTMLURL)})
		}
		suivante := pageSuivante(r.Entete.Get("Link"))
		if suivante <= page {
			break
		}
		page = suivante
	}
	sp.Total = len(sp.Items)

	var runs struct {
		TotalCount   int `json:"total_count"`
		WorkflowRuns []struct {
			ID         int64  `json:"id"`
			Name       string `json:"name"`
			HeadBranch string `json:"head_branch"`
			HeadSHA    string `json:"head_sha"`
			Status     string `json:"status"`
			Conclusion string `json:"conclusion"`
			Event      string `json:"event"`
			RunNumber  int    `json:"run_number"`
			CreatedAt  string `json:"created_at"`
			HTMLURL    string `json:"html_url"`
		} `json:"workflow_runs"`
	}
	if _, err := appel(ghChemin(c, "/actions/runs"), url.Values{"per_page": {"20"}}, &runs); err != nil {
		return err
	}
	sr := Section{Kind: "runs", Title: "Workflows (GitHub Actions)", Total: runs.TotalCount, Items: []Element{}}
	e.Status = ""
	dernierDefaut := ""
	for _, w := range runs.WorkflowRuns {
		etat := w.Status
		if w.Status == "completed" {
			etat = w.Conclusion
		}
		st := statutRun(w.Status, w.Conclusion)
		sha := w.HeadSHA
		if len(sha) > 7 {
			sha = sha[:7]
		}
		el := Element{ID: strconv.FormatInt(w.ID, 10), Title: fmt.Sprintf("%s #%d", w.Name, w.RunNumber), Detail: w.HeadBranch + " · " + sha + " · " + w.Event,
			State: etat, Status: st, At: ghDate(w.CreatedAt), URL: httpsSeulement(w.HTMLURL)}
		if w.Status == "completed" {
			el.Actions = append(el.Actions, ActionProposee{ID: "core.github.rerun", Label: "Relancer",
				Params: map[string]string{"connector": c.Name, "run": el.ID, "mode": "all"}})
			if st == "panne" {
				el.Actions = append(el.Actions, ActionProposee{ID: "core.github.rerun", Label: "Relancer les échecs",
					Params: map[string]string{"connector": c.Name, "run": el.ID, "mode": "failed"}})
			}
		}
		if w.HeadBranch == depot.DefaultBranch && dernierDefaut == "" && st != "" {
			dernierDefaut = etat
			e.Status = map[string]string{"ok": "ok", "panne": "alerte", "alerte": "alerte"}[st]
		}
		sr.Items = append(sr.Items, el)
	}

	sections := []Section{sr}
	if len(c.Workflows) > 0 {
		sw := Section{Kind: "workflows", Title: "Workflows déclarés", Items: []Element{}}
		for _, w := range c.Workflows {
			sw.Items = append(sw.Items, Element{ID: w, Title: w, Detail: "workflow_dispatch sur " + depot.DefaultBranch,
				Actions: []ActionProposee{{ID: "core.github.dispatch", Label: "Lancer",
					Params: map[string]string{"connector": c.Name, "workflow": w, "ref": depot.DefaultBranch}}}})
		}
		sw.Total = len(sw.Items)
		sections = append(sections, sw)
	}
	e.Sections = append(e.Sections, append(sections, sc, sp)...)
	e.Summary = depot.DefaultBranch
	if dernierDefaut != "" {
		e.Summary += " · dernier workflow : " + dernierDefaut
	}
	e.Summary += fmt.Sprintf(" · %d PR ouverte(s)", len(sp.Items))
	return nil
}

func (github) agir(ctx context.Context, cl *Client, c *manifeste.Connector, jeton, action string, v map[string]string, b *Bilan, rapport Rapport) error {
	switch action {
	case "core.github.rerun":
		chemin := ghChemin(c, "/actions/runs/"+seg(v["run"])+"/rerun")
		texte := "relance de l'exécution " + v["run"]
		if v["mode"] == "failed" {
			chemin += "-failed-jobs"
			texte += " (tâches en échec seulement)"
		}
		b.Target = "run " + v["run"]
		rapport("github", texte+" sur "+c.Repo)
		r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.GitHub, Jeton: jeton, Methode: "POST", Chemin: chemin, Corps: map[string]any{}})
		if err != nil {
			return err
		}
		b.HTTP, b.Ref = r.Statut, v["run"]
		b.URL = httpsSeulement("https://github.com/" + c.Repo + "/actions/runs/" + v["run"])
		rapport("github", fmt.Sprintf("relance acceptée par GitHub (%d)", r.Statut))
	case "core.github.dispatch":
		b.Target = v["workflow"] + " @ " + v["ref"]
		rapport("github", "workflow_dispatch de "+v["workflow"]+" sur "+v["ref"])
		r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.GitHub, Jeton: jeton, Methode: "POST",
			Chemin: ghChemin(c, "/actions/workflows/"+seg(v["workflow"])+"/dispatches"), Corps: map[string]any{"ref": v["ref"]}})
		if err != nil {
			return err
		}
		b.HTTP = r.Statut
		if len(r.Corps) > 0 {
			var d struct {
				ID      int64  `json:"workflow_run_id"`
				HTMLURL string `json:"html_url"`
			}
			if r.JSON(&d) == nil && d.ID > 0 {
				b.Ref, b.URL = strconv.FormatInt(d.ID, 10), httpsSeulement(d.HTMLURL)
			}
		}
		rapport("github", fmt.Sprintf("workflow déclenché (%d)", r.Statut))
	default:
		return fmt.Errorf("action %s inconnue pour GitHub", action)
	}
	return nil
}

// couts : rapport d'usage de la facturation améliorée (organisation ou compte), mois en cours et précédent,
// lignes du dépôt déclaré seulement. L'API ne donne pas de devise : le montant est rapporté sans devise.
func (github) couts(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, maintenant time.Time) ([]Cout, error) {
	sorte, compte, _ := strings.Cut(c.Costs, ":")
	chemin := "/users/" + seg(compte) + "/settings/billing/usage"
	if sorte == "org" {
		chemin = "/organizations/" + seg(compte) + "/settings/billing/usage"
	}
	nomDepot := strings.SplitN(c.Repo, "/", 2)[1]
	var l []Cout
	for _, m := range moisPrecedents(maintenant, 2) {
		q := url.Values{"year": {strconv.Itoa(m.Year())}, "month": {strconv.Itoa(int(m.Month()))}}
		r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.GitHub, Jeton: jeton, Methode: "GET", Chemin: chemin, Query: q})
		if err != nil {
			return nil, err
		}
		var u struct {
			UsageItems []struct {
				Date           string  `json:"date"`
				Product        string  `json:"product"`
				NetAmount      float64 `json:"netAmount"`
				RepositoryName string  `json:"repositoryName"`
			} `json:"usageItems"`
		}
		if err := r.JSON(&u); err != nil {
			return nil, err
		}
		somme, n := 0.0, 0
		for _, it := range u.UsageItems {
			if it.RepositoryName != c.Repo && it.RepositoryName != nomDepot {
				continue
			}
			somme += it.NetAmount
			n++
		}
		if n > 0 {
			l = append(l, Cout{Month: m.Format("2006-01"), Amount: arrondi(somme), Currency: "", Source: "api",
				Detail: fmt.Sprintf("%d ligne(s) d'usage du dépôt (netAmount ; devise non fournie par l'API)", n)})
		}
	}
	return l, nil
}
