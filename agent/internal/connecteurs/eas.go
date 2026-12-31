package connecteurs

import (
	"context"
	"fmt"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// EAS (Expo) — API GraphQL https://api.expo.dev/graphql, jeton d'accès Expo en « Authorization: Bearer »
// (https://docs.expo.dev/accounts/programmatic-access/). Requêtes reprises de l'outil officiel eas-cli
// (packages/eas-cli/src/graphql/queries/BuildQuery.ts « ViewBuildsOnApp » et SubmissionQuery.ts
// « GetAllSubmissionsForApp ») : app.byId(appId).builds(offset, limit) et .submissions(filter, offset, limit).
//
// Lecture seule : lancer un build exige d'envoyer l'archive du projet (eas build) ; ce n'est pas un geste
// que l'agent peut faire sans le code. Pour lancer des builds depuis la console, déclarez un workflow
// GitHub (connecteur github, workflows) qui appelle eas build. Pas d'API de coûts : saisie dans la console.
type eas struct {
	sansCouts
	sansActions
}

const requeteBuilds = `query ViewBuildsOnApp($appId: String!, $offset: Int!, $limit: Int!) {
  app { byId(appId: $appId) { id name slug ownerAccount { name }
    builds(offset: $offset, limit: $limit) { id status platform buildProfile appVersion appBuildVersion distribution
      gitCommitHash gitCommitMessage createdAt completedAt error { errorCode message } } } }
}`

const requeteSoumissions = `query GetAllSubmissionsForApp($appId: String!, $offset: Int!, $limit: Int!) {
  app { byId(appId: $appId) { id
    submissions(filter: {}, offset: $offset, limit: $limit) { id status platform createdAt error { errorCode message } } } }
}`

type easErreur struct {
	ErrorCode string `json:"errorCode"`
	Message   string `json:"message"`
}

type easBuild struct {
	ID               string     `json:"id"`
	Status           string     `json:"status"`
	Platform         string     `json:"platform"`
	BuildProfile     string     `json:"buildProfile"`
	AppVersion       string     `json:"appVersion"`
	AppBuildVersion  string     `json:"appBuildVersion"`
	GitCommitHash    string     `json:"gitCommitHash"`
	GitCommitMessage string     `json:"gitCommitMessage"`
	CreatedAt        string     `json:"createdAt"`
	Error            *easErreur `json:"error"`
}

type easApp struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Slug         string `json:"slug"`
	OwnerAccount struct {
		Name string `json:"name"`
	} `json:"ownerAccount"`
	Builds      []easBuild `json:"builds"`
	Submissions []struct {
		ID        string     `json:"id"`
		Status    string     `json:"status"`
		Platform  string     `json:"platform"`
		CreatedAt string     `json:"createdAt"`
		Error     *easErreur `json:"error"`
	} `json:"submissions"`
}

func easAppel(ctx context.Context, cl *Client, jeton, requete string, variables map[string]any) (*easApp, error) {
	r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.EAS, Jeton: jeton, Methode: "POST", Chemin: "/graphql", Lecture: true,
		Corps: map[string]any{"query": requete, "variables": variables}})
	if err != nil {
		return nil, err
	}
	var rep struct {
		Data struct {
			App struct {
				ByID *easApp `json:"byId"`
			} `json:"app"`
		} `json:"data"`
		Errors []struct {
			Message    string `json:"message"`
			Extensions struct {
				Code string `json:"errorCode"`
			} `json:"extensions"`
		} `json:"errors"`
	}
	if err := r.JSON(&rep); err != nil {
		return nil, err
	}
	if len(rep.Errors) > 0 {
		m := court(rep.Errors[0].Message, 120)
		if strings.Contains(strings.ToLower(rep.Errors[0].Extensions.Code+" "+m), "unauthenticated") {
			return nil, &ErreurAPI{Statut: 401, Message: "jeton refusé par Expo : remplacez-le dans les variables du connecteur"}
		}
		return nil, &ErreurAPI{Statut: r.Statut, Message: "refusé par Expo : " + m}
	}
	if rep.Data.App.ByID == nil {
		return nil, &ErreurAPI{Statut: 404, Message: "application Expo introuvable avec ce jeton"}
	}
	return rep.Data.App.ByID, nil
}

func statutBuild(s string) string {
	switch s {
	case "FINISHED":
		return "ok"
	case "ERRORED":
		return "panne"
	case "CANCELED":
		return "alerte"
	}
	return "" // NEW, IN_QUEUE, IN_PROGRESS, PENDING_CANCEL…
}

func horodatage(s string) int64 {
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.Unix()
	}
	return 0
}

func (eas) lire(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, e *Etat) error {
	// Builds : 2 pages de 10 (pagination par décalage).
	var app *easApp
	var builds []easBuild
	for page := 0; page < 2; page++ {
		a, err := easAppel(ctx, cl, jeton, requeteBuilds, map[string]any{"appId": c.App, "offset": page * 10, "limit": 10})
		if err != nil {
			return err
		}
		app = a
		builds = append(builds, a.Builds...)
		if len(a.Builds) < 10 {
			break
		}
	}
	base := ""
	if app.OwnerAccount.Name != "" && app.Slug != "" {
		base = "https://expo.dev/accounts/" + app.OwnerAccount.Name + "/projects/" + app.Slug
	}
	sec := Section{Kind: "builds", Title: "Builds", Items: []Element{}}
	derniers := map[string]string{} // plateforme → statut du build le plus récent
	for _, b := range builds {
		det := []string{strings.ToLower(b.Platform)}
		for _, x := range []string{b.BuildProfile, b.AppVersion} {
			if x != "" {
				det = append(det, x)
			}
		}
		if len(b.GitCommitHash) >= 7 {
			det = append(det, b.GitCommitHash[:7])
		}
		if b.GitCommitMessage != "" {
			det = append(det, court(b.GitCommitMessage, 60))
		}
		if b.Error != nil && b.Error.Message != "" {
			det = append(det, "erreur : "+court(b.Error.Message, 100))
		}
		el := Element{ID: b.ID, Title: strings.ToLower(b.Platform) + " · " + b.BuildProfile, Detail: strings.Join(det, " · "), State: b.Status,
			Status: statutBuild(b.Status), At: horodatage(b.CreatedAt)}
		if base != "" {
			el.URL = httpsSeulement(base + "/builds/" + b.ID)
		}
		if _, vu := derniers[b.Platform]; !vu && statutBuild(b.Status) != "" {
			derniers[b.Platform] = statutBuild(b.Status)
		}
		sec.Items = append(sec.Items, el)
	}
	sec.Total = len(sec.Items)

	a, err := easAppel(ctx, cl, jeton, requeteSoumissions, map[string]any{"appId": c.App, "offset": 0, "limit": 10})
	if err != nil {
		return err
	}
	sou := Section{Kind: "submissions", Title: "Soumissions aux magasins", Items: []Element{}}
	for _, s := range a.Submissions {
		st := map[string]string{"FINISHED": "ok", "ERRORED": "panne", "CANCELED": "alerte"}[s.Status]
		det := strings.ToLower(s.Platform)
		if s.Error != nil && s.Error.Message != "" {
			det += " · erreur : " + court(s.Error.Message, 100)
		}
		el := Element{ID: s.ID, Title: strings.ToLower(s.Platform), Detail: det, State: s.Status, Status: st, At: horodatage(s.CreatedAt)}
		if base != "" {
			el.URL = httpsSeulement(base + "/submissions/" + s.ID)
		}
		sou.Items = append(sou.Items, el)
	}
	sou.Total = len(sou.Items)
	e.Sections = append(e.Sections, sec, sou)

	e.Status = ""
	var resume []string
	for _, p := range []string{"ANDROID", "IOS"} {
		if s, ok := derniers[p]; ok {
			e.Status = pire(e.Status, map[string]string{"ok": "ok", "panne": "alerte", "alerte": "alerte"}[s])
			resume = append(resume, fmt.Sprintf("%s : dernier build %s", strings.ToLower(p), map[string]string{"ok": "réussi", "panne": "en échec", "alerte": "annulé"}[s]))
		}
	}
	e.Summary = app.Name
	if len(resume) > 0 {
		e.Summary += " · " + strings.Join(resume, " · ")
	} else {
		e.Summary += " · aucun build terminé"
	}
	return nil
}
