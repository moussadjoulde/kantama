package connecteurs

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Supabase — API de gestion, https://supabase.com/docs/reference/api
//
//	GET /v1/projects                                                  projets du jeton (non paginé)
//	GET /v1/projects/{ref}/health?services=auth,db,realtime,rest,storage   santé des services
//	GET /v1/projects/{ref}/analytics/endpoints/usage.api-requests-count    usage : nombre de requêtes API
//
// Limite : 120 requêtes par minute (30 pour usage.*), 429 avec X-RateLimit-Reset (secondes).
// Lecture seule à ce lot (aucun geste) ; pas d'API de coûts prise en charge : saisie dans la console.
type supabase struct {
	sansCouts
	sansActions
}

func statutSupabase(s string) string {
	switch s {
	case "ACTIVE_HEALTHY":
		return "ok"
	case "COMING_UP", "RESTARTING", "UPGRADING", "RESIZING", "RESTORING", "PAUSING", "GOING_DOWN", "INACTIVE", "UNKNOWN":
		return "alerte"
	case "ACTIVE_UNHEALTHY", "INIT_FAILED", "RESTORE_FAILED", "PAUSE_FAILED", "REMOVED":
		return "panne"
	}
	return ""
}

func (supabase) lire(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, e *Etat) error {
	r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Supabase, Jeton: jeton, Methode: "GET", Chemin: "/v1/projects"})
	if err != nil {
		return err
	}
	var projets []struct {
		Ref       string `json:"ref"`
		Name      string `json:"name"`
		Region    string `json:"region"`
		Status    string `json:"status"`
		CreatedAt string `json:"created_at"`
		Database  struct {
			Version string `json:"version"`
		} `json:"database"`
	}
	if err := r.JSON(&projets); err != nil {
		return err
	}
	// Seul le projet déclaré est montré, même si le jeton en voit d'autres.
	sec := Section{Kind: "projects", Title: "Projet", Items: []Element{}}
	trouve := false
	for _, p := range projets {
		if p.Ref != c.Project {
			continue
		}
		trouve = true
		var at int64
		if t, err := time.Parse(time.RFC3339, p.CreatedAt); err == nil {
			at = t.Unix()
		}
		det := []string{p.Region}
		if p.Database.Version != "" {
			det = append(det, "PostgreSQL "+p.Database.Version)
		}
		sec.Items = append(sec.Items, Element{ID: p.Ref, Title: p.Name, Detail: strings.Join(det, " · "), State: p.Status, Status: statutSupabase(p.Status), At: at,
			URL: "https://supabase.com/dashboard/project/" + p.Ref})
		e.Status, e.Summary = statutSupabase(p.Status), p.Name+" : "+p.Status
	}
	sec.Total = len(sec.Items)
	e.Sections = append(e.Sections, sec)
	if !trouve {
		e.Status, e.Summary = "", ""
		return &ErreurAPI{Statut: 404, Message: "projet " + c.Project + " introuvable avec ce jeton"}
	}

	q := url.Values{"services": {"auth,db,realtime,rest,storage"}}
	r, err = cl.Appeler(ctx, Requete{Fournisseur: manifeste.Supabase, Jeton: jeton, Methode: "GET", Chemin: "/v1/projects/" + seg(c.Project) + "/health", Query: q})
	if err != nil {
		return err
	}
	var sante []struct {
		Name   string `json:"name"`
		Status string `json:"status"`
		Error  string `json:"error"`
	}
	if err := r.JSON(&sante); err != nil {
		return err
	}
	ss := Section{Kind: "health", Title: "Santé des services", Items: []Element{}}
	ko := 0
	for _, s := range sante {
		st := map[string]string{"ACTIVE_HEALTHY": "ok", "COMING_UP": "alerte", "UNHEALTHY": "panne"}[s.Status]
		if st != "ok" {
			ko++
		}
		e.Status = pire(e.Status, st)
		ss.Items = append(ss.Items, Element{ID: s.Name, Title: s.Name, State: s.Status, Status: st, Detail: court(s.Error, 120)})
	}
	ss.Total = len(ss.Items)
	e.Sections = append(e.Sections, ss)
	if ko > 0 {
		e.Summary += fmt.Sprintf(" · %d service(s) en difficulté", ko)
	}

	// Usage : facultatif (droit analytics_usage_read) ; son échec n'empêche pas le reste.
	us := Section{Kind: "usage", Title: "Usage", Items: []Element{}}
	r, err = cl.Appeler(ctx, Requete{Fournisseur: manifeste.Supabase, Jeton: jeton, Methode: "GET",
		Chemin: "/v1/projects/" + seg(c.Project) + "/analytics/endpoints/usage.api-requests-count"})
	if err != nil {
		us.Items = append(us.Items, Element{ID: "api-requests", Title: "Requêtes API", Detail: messageErreur(err), Status: ""})
	} else {
		var u struct {
			Result []struct {
				Count float64 `json:"count"`
			} `json:"result"`
		}
		if r.JSON(&u) == nil && len(u.Result) > 0 {
			us.Items = append(us.Items, Element{ID: "api-requests", Title: "Requêtes API", State: fmt.Sprintf("%.0f", u.Result[0].Count),
				Detail: "usage.api-requests-count, tel que renvoyé par Supabase"})
		}
	}
	us.Total = len(us.Items)
	e.Sections = append(e.Sections, us)
	return nil
}
