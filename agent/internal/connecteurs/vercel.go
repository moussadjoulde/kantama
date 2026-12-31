package connecteurs

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Vercel — https://vercel.com/docs/rest-api
//
//	GET  /v7/deployments?projectId=&limit=&until=&teamId=      liste des déploiements (pagination.next → until)
//	GET  /v9/projects/{idOrName}/domains?limit=&until=&teamId= domaines du projet (même pagination)
//	GET  /v13/deployments/{id}?teamId=                         un déploiement (vérifie qu'il est bien du projet)
//	POST /v13/deployments?teamId=  {name, deploymentId, project, target}   redéployer
//	POST /v10/projects/{projectId}/promote/{deploymentId}?teamId=          promouvoir en production
//	GET  /v1/billing/charges?from=&to=&teamId=                 coûts (FOCUS v1.3, JSONL, USD)
type vercel struct{}

type vercelDeploiement struct {
	UID          string         `json:"uid"`
	ID           string         `json:"id"`
	Name         string         `json:"name"`
	URL          string         `json:"url"`
	Created      int64          `json:"created"`
	State        string         `json:"state"`
	ReadyState   string         `json:"readyState"`
	Target       *string        `json:"target"`
	InspectorURL string         `json:"inspectorUrl"`
	ProjectID    string         `json:"projectId"`
	Meta         map[string]any `json:"meta"`
	Creator      map[string]any `json:"creator"`
	ReadySub     string         `json:"readySubstate"`
}

func (d vercelDeploiement) etat() string {
	if d.State != "" {
		return d.State
	}
	return d.ReadyState
}

func (d vercelDeploiement) cible() string {
	if d.Target != nil && *d.Target != "" {
		return *d.Target
	}
	return "preview"
}

type vercelPagination struct {
	Count int    `json:"count"`
	Next  *int64 `json:"next"`
}

func vercelQuery(c *manifeste.Connector) url.Values {
	q := url.Values{}
	if c.Team != "" {
		if strings.HasPrefix(c.Team, "team_") {
			q.Set("teamId", c.Team)
		} else {
			q.Set("slug", c.Team)
		}
	}
	return q
}

func statutVercel(etat string) string {
	switch etat {
	case "READY":
		return "ok"
	case "ERROR":
		return "panne"
	case "CANCELED", "BLOCKED":
		return "alerte"
	}
	return "" // en cours (QUEUED, INITIALIZING, BUILDING)
}

const pagesMax = 3

func (vercel) lire(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, e *Etat) error {
	// Déploiements : 3 pages de 10 au plus (pagination par horodatage « until »).
	var deps []vercelDeploiement
	var until int64
	for page := 0; page < pagesMax; page++ {
		q := vercelQuery(c)
		q.Set("projectId", c.Project)
		q.Set("limit", "10")
		if until > 0 {
			q.Set("until", strconv.FormatInt(until, 10))
		}
		r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Vercel, Jeton: jeton, Methode: "GET", Chemin: "/v7/deployments", Query: q})
		if err != nil {
			return err
		}
		var corps struct {
			Deployments []vercelDeploiement `json:"deployments"`
			Pagination  vercelPagination    `json:"pagination"`
		}
		if err := r.JSON(&corps); err != nil {
			return err
		}
		deps = append(deps, corps.Deployments...)
		if corps.Pagination.Next == nil || *corps.Pagination.Next <= 0 || len(corps.Deployments) == 0 {
			break
		}
		until = *corps.Pagination.Next
	}
	production := ""
	sec := Section{Kind: "deployments", Title: "Déploiements", Items: []Element{}}
	for _, d := range deps {
		etat := d.etat()
		detail := []string{d.cible()}
		if ref, _ := d.Meta["githubCommitRef"].(string); ref != "" {
			detail = append(detail, ref)
		}
		if sha, _ := d.Meta["githubCommitSha"].(string); len(sha) >= 7 {
			detail = append(detail, sha[:7])
		}
		if msg, _ := d.Meta["githubCommitMessage"].(string); msg != "" {
			detail = append(detail, court(msg, 80))
		}
		if u, _ := d.Creator["username"].(string); u != "" {
			detail = append(detail, u)
		}
		titre := d.URL
		if titre == "" {
			titre = d.Name
		}
		el := Element{ID: d.UID, Title: titre, Detail: strings.Join(detail, " · "), State: etat, Status: statutVercel(etat), At: d.Created / 1000,
			URL: httpsSeulement(d.InspectorURL)}
		if d.cible() == "production" && production == "" && etat != "CANCELED" {
			production = etat
		}
		if strings.HasPrefix(d.UID, "dpl_") {
			switch etat {
			case "READY":
				el.Actions = append(el.Actions, ActionProposee{ID: "core.vercel.promote", Label: "Promouvoir",
					Params: map[string]string{"connector": c.Name, "deployment": d.UID}})
				fallthrough
			case "ERROR", "CANCELED":
				el.Actions = append(el.Actions, ActionProposee{ID: "core.vercel.redeploy", Label: "Redéployer",
					Params: map[string]string{"connector": c.Name, "deployment": d.UID}})
			}
		}
		sec.Items = append(sec.Items, el)
	}
	sec.Total = len(sec.Items)
	e.Sections = append(e.Sections, sec)

	// Domaines du projet.
	dom := Section{Kind: "domains", Title: "Domaines", Items: []Element{}}
	until = 0
	nonVerifies := 0
	for page := 0; page < pagesMax; page++ {
		q := vercelQuery(c)
		q.Set("limit", "50")
		if until > 0 {
			q.Set("until", strconv.FormatInt(until, 10))
		}
		r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Vercel, Jeton: jeton, Methode: "GET", Chemin: "/v9/projects/" + seg(c.Project) + "/domains", Query: q})
		if err != nil {
			return err
		}
		var corps struct {
			Domains []struct {
				Name      string `json:"name"`
				Verified  bool   `json:"verified"`
				Redirect  string `json:"redirect"`
				GitBranch string `json:"gitBranch"`
				CreatedAt int64  `json:"createdAt"`
			} `json:"domains"`
			Pagination vercelPagination `json:"pagination"`
		}
		if err := r.JSON(&corps); err != nil {
			return err
		}
		for _, d := range corps.Domains {
			el := Element{ID: d.Name, Title: d.Name, State: "vérifié", Status: "ok", At: d.CreatedAt / 1000}
			var det []string
			if d.Redirect != "" {
				det = append(det, "redirige vers "+d.Redirect)
			}
			if d.GitBranch != "" {
				det = append(det, "branche "+d.GitBranch)
			}
			el.Detail = strings.Join(det, " · ")
			if !d.Verified {
				el.State, el.Status = "non vérifié", "alerte"
				nonVerifies++
			}
			dom.Items = append(dom.Items, el)
		}
		if corps.Pagination.Next == nil || *corps.Pagination.Next <= 0 || len(corps.Domains) == 0 {
			break
		}
		until = *corps.Pagination.Next
	}
	dom.Total = len(dom.Items)
	e.Sections = append(e.Sections, dom)

	switch {
	case production == "":
		e.Status, e.Summary = "", "aucun déploiement de production dans les derniers"
	default:
		e.Status, e.Summary = statutVercel(production), "production : "+production
	}
	if nonVerifies > 0 {
		e.Status = pire(e.Status, "alerte")
		e.Summary += fmt.Sprintf(" · %d domaine(s) non vérifié(s)", nonVerifies)
	}
	return nil
}

// deploiementDuProjet relit le déploiement et vérifie qu'il appartient au projet déclaré : un ordre ne
// peut pas viser le déploiement d'un autre projet du même compte.
func deploiementDuProjet(ctx context.Context, cl *Client, c *manifeste.Connector, jeton, id string) (vercelDeploiement, error) {
	var d vercelDeploiement
	r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Vercel, Jeton: jeton, Methode: "GET", Chemin: "/v13/deployments/" + seg(id), Query: vercelQuery(c)})
	if err != nil {
		return d, err
	}
	if err := r.JSON(&d); err != nil {
		return d, err
	}
	if d.ProjectID != c.Project && d.Name != c.Project {
		return d, &ErreurAPI{Message: "ce déploiement n'appartient pas au projet déclaré"}
	}
	return d, nil
}

func (vercel) agir(ctx context.Context, cl *Client, c *manifeste.Connector, jeton, action string, v map[string]string, b *Bilan, rapport Rapport) error {
	id := v["deployment"]
	b.Target = id
	rapport("verification", "lecture du déploiement "+id+" chez Vercel")
	d, err := deploiementDuProjet(ctx, cl, c, jeton, id)
	if err != nil {
		return err
	}
	switch action {
	case "core.vercel.redeploy":
		corps := map[string]any{"name": d.Name, "deploymentId": id, "project": d.ProjectID}
		if d.Target != nil && *d.Target != "" {
			corps["target"] = *d.Target
		}
		rapport("vercel", fmt.Sprintf("nouveau déploiement demandé à partir de %s (%s)", id, d.cible()))
		r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Vercel, Jeton: jeton, Methode: "POST", Chemin: "/v13/deployments", Query: vercelQuery(c), Corps: corps})
		if err != nil {
			return err
		}
		var n vercelDeploiement
		if err := r.JSON(&n); err != nil {
			return err
		}
		b.HTTP, b.Ref = r.Statut, n.ID
		if b.Ref == "" {
			b.Ref = n.UID
		}
		if n.URL != "" {
			b.URL = httpsSeulement("https://" + n.URL)
		}
		rapport("vercel", fmt.Sprintf("Vercel a créé %s (%s)", b.Ref, n.etat()))
	case "core.vercel.promote":
		if d.etat() != "READY" {
			return &ErreurAPI{Message: "seul un déploiement prêt (READY) peut être promu ; celui-ci est " + d.etat()}
		}
		rapport("vercel", "les domaines de production vont pointer vers "+id)
		r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Vercel, Jeton: jeton, Methode: "POST",
			Chemin: "/v10/projects/" + seg(d.ProjectID) + "/promote/" + seg(id), Query: vercelQuery(c)})
		if err != nil {
			return err
		}
		b.HTTP, b.Ref = r.Statut, id
		rapport("vercel", fmt.Sprintf("promotion acceptée par Vercel (%d)", r.Statut))
	default:
		return fmt.Errorf("action %s inconnue pour Vercel", action)
	}
	return nil
}

// couts : API de facturation FOCUS (JSONL). Seules les lignes dont Tags.ProjectId ou Tags.ProjectName
// désignent le projet déclaré sont comptées ; les frais d'équipe non attribués à un projet (abonnement)
// ne le sont pas : ils se saisissent dans la console. Trois derniers mois, devise telle que fournie.
func (vercel) couts(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, maintenant time.Time) ([]Cout, error) {
	mois := moisPrecedents(maintenant, 3)
	q := vercelQuery(c)
	q.Set("from", mois[0].Format(time.RFC3339))
	q.Set("to", maintenant.Truncate(time.Second).Format(time.RFC3339))
	r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Vercel, Jeton: jeton, Methode: "GET", Chemin: "/v1/billing/charges", Query: q, TailleMax: 16 << 20})
	if err != nil {
		return nil, err
	}
	type cle struct{ mois, devise string }
	sommes := map[cle]float64{}
	lignes := map[cle]int{}
	sc := bufio.NewScanner(bytes.NewReader(r.Corps))
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		l := bytes.TrimSpace(sc.Bytes())
		if len(l) == 0 {
			continue
		}
		var ch struct {
			BilledCost        json.Number       `json:"BilledCost"`
			BillingCurrency   string            `json:"BillingCurrency"`
			ChargePeriodStart string            `json:"ChargePeriodStart"`
			Tags              map[string]string `json:"Tags"`
		}
		if json.Unmarshal(l, &ch) != nil {
			return nil, &ErreurAPI{Statut: r.Statut, Message: "ligne de facturation illisible"}
		}
		if ch.Tags["ProjectId"] != c.Project && ch.Tags["ProjectName"] != c.Project {
			continue
		}
		montant, err := ch.BilledCost.Float64()
		debut, errT := time.Parse(time.RFC3339, ch.ChargePeriodStart)
		if err != nil || errT != nil {
			return nil, &ErreurAPI{Statut: r.Statut, Message: "ligne de facturation illisible"}
		}
		k := cle{debut.UTC().Format("2006-01"), ch.BillingCurrency}
		sommes[k] += montant
		lignes[k]++
	}
	if sc.Err() != nil {
		return nil, &ErreurAPI{Statut: r.Statut, Message: "facturation illisible"}
	}
	var l []Cout
	for k, v := range sommes {
		l = append(l, Cout{Month: k.mois, Amount: arrondi(v), Currency: k.devise, Source: "api",
			Detail: fmt.Sprintf("%d ligne(s) FOCUS du projet", lignes[k])})
	}
	return l, nil
}

func arrondi(v float64) float64 {
	return float64(int64(v*100+0.5*signe(v))) / 100
}

func signe(v float64) float64 {
	if v < 0 {
		return -1
	}
	return 1
}
