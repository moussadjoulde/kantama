package connecteurs

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/connecteurs/factice"
	"kantama/agent/internal/manifeste"
)

const jetonEssai = "jeton-essai-0f6c1d2e8b7a45e1-ne-doit-jamais-sortir"

const manifesteEssai = `version: 1
project: {name: essai}
environments: [production, preproduction]
connectors:
  - {name: front, provider: vercel, token: VERCEL_TOKEN, project: prj_essai, team: team_essai, costs: api}
  - {name: dns, provider: cloudflare, token: CF_TOKEN, env: preproduction}
  - {name: dns-un, provider: cloudflare, token: CF_TOKEN, zones: [exemple.com]}
  - {name: base, provider: supabase, token: SB_TOKEN, project: abcdefghijklmnopqrst}
  - {name: mobile, provider: eas, token: EXPO_TOKEN, app: 0f6c1d2e-8b7a-45e1-9c3d-2a1b0c9d8e7f}
  - {name: depot, provider: github, token: GH_TOKEN, repo: essai/site, workflows: [deploy.yml], costs: "org:essai"}
`

// banc : un serveur factice, un client branché dessus, un gestionnaire dont les jetons valent `jeton`.
type banc struct {
	f       *factice.Serveur
	srv     *httptest.Server
	g       *Gestionnaire
	attente []time.Duration
	mu      sync.Mutex
}

func nouveauBanc(t *testing.T, jeton string) *banc {
	t.Helper()
	m, err := manifeste.Analyser([]byte(manifesteEssai))
	if err != nil {
		t.Fatal(err)
	}
	b := &banc{f: factice.Nouveau(jetonEssai)}
	b.srv = httptest.NewServer(b.f)
	t.Cleanup(b.srv.Close)
	t.Setenv(VariableEssai, "c6")
	bases, err := BasesEssai(b.srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	cl := &Client{Bases: bases, AttenteMax: 5 * time.Second, Dormir: func(_ context.Context, d time.Duration) error {
		b.mu.Lock()
		b.attente = append(b.attente, d)
		b.mu.Unlock()
		return nil
	}}
	b.g = &Gestionnaire{Manifeste: m, Client: cl, Maintenant: func() time.Time { return time.Date(2026, 11, 13, 9, 30, 0, 0, time.UTC) },
		Jeton: func(env, cible, nom string) (string, bool) {
			if jeton == "" {
				return "", false
			}
			return jeton, true
		}}
	return b
}

func (b *banc) etat(t *testing.T, nom string) Etat {
	t.Helper()
	b.g.LireUn(context.Background(), nom, true)
	for _, e := range b.g.Inventorier() {
		if e.Name == nom {
			return e
		}
	}
	t.Fatalf("connecteur %s absent de l'inventaire", nom)
	return Etat{}
}

func section(t *testing.T, e Etat, kind string) Section {
	t.Helper()
	for _, s := range e.Sections {
		if s.Kind == kind {
			return s
		}
	}
	t.Fatalf("%s : section %s absente (%+v)", e.Name, kind, e)
	return Section{}
}

func TestVercelLecturePaginationEtCouts(t *testing.T) {
	b := nouveauBanc(t, jetonEssai)
	e := b.etat(t, "front")
	if e.Error != "" || e.Status != "ok" || !e.TokenSet || e.Summary != "production : READY" {
		t.Fatalf("état : %+v", e)
	}
	deps := section(t, e, "deployments")
	if len(deps.Items) != 25 {
		t.Fatalf("3 pages attendues (10+10+5), %d déploiements", len(deps.Items))
	}
	pages := 0
	for _, a := range b.f.Appels() {
		if a.Chemin == "/vercel/v7/deployments" {
			pages++
			if !strings.Contains(a.Query, "teamId=team_essai") || !strings.Contains(a.Query, "projectId=prj_essai") {
				t.Fatalf("requête : %s", a.Query)
			}
		}
	}
	if pages != 3 {
		t.Fatalf("%d pages lues", pages)
	}
	if d := deps.Items[1]; d.ID != "dpl_essai02" || d.Status != "panne" || len(d.Actions) != 1 || d.Actions[0].ID != "core.vercel.redeploy" {
		t.Fatalf("déploiement en échec : %+v", d)
	}
	if d := deps.Items[2]; len(d.Actions) != 0 {
		t.Fatalf("un build en cours ne se redéploie pas : %+v", d)
	}
	if d := deps.Items[0]; len(d.Actions) != 2 || d.Actions[0].Params["deployment"] != "dpl_essai01" || d.URL == "" {
		t.Fatalf("déploiement prêt : %+v", d)
	}
	if len(section(t, e, "domains").Items) != 2 {
		t.Fatal("domaines")
	}
	if len(e.Costs) != 2 || e.Costs[0] != (Cout{Month: "2026-11", Amount: 1.2, Currency: "USD", Source: "api", Detail: "1 ligne(s) FOCUS du projet"}) ||
		e.Costs[1].Month != "2026-10" || e.Costs[1].Amount != 7.75 || e.CostsMode != "api" {
		t.Fatalf("coûts (le projet seulement, devise fournie) : %+v", e.Costs)
	}
}

func TestCloudflarePaginationZonesEtDNS(t *testing.T) {
	b := nouveauBanc(t, jetonEssai)
	e := b.etat(t, "dns")
	z := section(t, e, "zones")
	if z.Total != 52 || len(z.Items) != 20 || e.Status != "alerte" {
		t.Fatalf("zones (2 pages de 50, 20 montrées, une en attente) : total %d, %d, %s", z.Total, len(z.Items), e.Status)
	}
	un := b.etat(t, "dns-un")
	zu := section(t, un, "zones")
	if len(zu.Items) != 1 || zu.Items[0].Title != "exemple.com" || un.Status != "ok" {
		t.Fatalf("zone déclarée seule : %+v", zu)
	}
	if d := section(t, un, "dns"); d.Total != 130 || len(d.Items) != 40 {
		t.Fatalf("DNS sur 2 pages : %d / %d", d.Total, len(d.Items))
	}
	if !strings.Contains(zu.Items[0].Extra["dns"], "130 enregistrement(s)") {
		t.Fatalf("résumé DNS : %v", zu.Items[0].Extra)
	}
}

func TestSupabaseEASGitHub(t *testing.T) {
	b := nouveauBanc(t, jetonEssai)
	s := b.etat(t, "base")
	if s.Status != "ok" || len(section(t, s, "projects").Items) != 1 || len(section(t, s, "health").Items) != 5 ||
		section(t, s, "usage").Items[0].State != "18342" {
		t.Fatalf("supabase : %+v", s)
	}
	m := b.etat(t, "mobile")
	if bs := section(t, m, "builds"); len(bs.Items) != 13 || m.Status != "alerte" || !strings.Contains(m.Summary, "ios : dernier build en échec") {
		t.Fatalf("eas (2 pages de builds, iOS en échec) : %d %s %s", len(bs.Items), m.Status, m.Summary)
	}
	if len(section(t, m, "submissions").Items) != 2 {
		t.Fatal("soumissions")
	}
	g := b.etat(t, "depot")
	if p := section(t, g, "pulls"); len(p.Items) != 35 {
		t.Fatalf("PR sur 2 pages (Link) : %d", len(p.Items))
	}
	for _, a := range b.f.Appels() {
		if strings.HasPrefix(a.Chemin, "/github/repositories") {
			t.Fatal("l'agent a suivi l'adresse du lien Link au lieu de son seul numéro de page")
		}
	}
	runs := section(t, g, "runs")
	if g.Status != "alerte" || len(runs.Items) != 3 || len(runs.Items[0].Actions) != 2 || runs.Items[0].Actions[1].Params["mode"] != "failed" {
		t.Fatalf("github : %s %+v", g.Status, runs.Items[0])
	}
	if len(g.Costs) != 2 || g.Costs[0].Amount != 0.96 || g.Costs[0].Currency != "" {
		t.Fatalf("coûts GitHub (dépôt seulement, sans devise) : %+v", g.Costs)
	}
	if w := section(t, g, "workflows"); w.Items[0].Actions[0].Params["ref"] != "main" {
		t.Fatalf("workflows : %+v", w)
	}
}

func TestJetonRefuse401(t *testing.T) {
	b := nouveauBanc(t, "mauvais-jeton")
	for _, n := range []string{"front", "dns", "base", "mobile", "depot"} {
		e := b.etat(t, n)
		if e.Status != "" || !strings.Contains(e.Error, "401") {
			t.Fatalf("%s : %+v", n, e)
		}
		if n == "front" && e.CostsAt != 0 {
			t.Fatal("après un 401, l'agent ne doit pas insister sur la facturation")
		}
	}
	sans := nouveauBanc(t, "")
	if e := sans.etat(t, "front"); e.TokenSet || !strings.Contains(e.Error, "jeton absent : saisissez la variable VERCEL_TOKEN") {
		t.Fatalf("sans jeton : %+v", e)
	}
	if len(sans.f.Appels()) != 0 {
		t.Fatal("sans jeton, aucun appel ne doit partir")
	}
}

func TestLimiteDeDebitReprise(t *testing.T) {
	b := nouveauBanc(t, jetonEssai)
	b.f.Limiter("/vercel/v7/deployments", 2, false)
	b.f.Limiter("/github/repos/essai/site/pulls", 1, true)
	b.f.Limiter("/cloudflare/client/v4/zones", 1, false)
	b.f.Limiter("/supabase/v1/projects", 1, false)
	for _, n := range []string{"front", "depot", "dns-un", "base"} {
		if e := b.etat(t, n); e.Error != "" {
			t.Fatalf("%s : la lecture doit reprendre après la limite : %s", n, e.Error)
		}
	}
	if len(b.attente) != 5 {
		t.Fatalf("5 attentes attendues : %v", b.attente)
	}
	for _, d := range b.attente {
		if d < time.Second || d > 3*time.Second {
			t.Fatalf("attente %s (Retry-After / x-ratelimit-reset)", d)
		}
	}
	// Limite persistante : abandon après 3 tentatives, message clair.
	b.f.Limiter("/vercel/v7/deployments", 10, false)
	if e := b.etat(t, "front"); !strings.Contains(e.Error, "limite de débit") {
		t.Fatalf("limite persistante : %+v", e)
	}
	// Reprise annoncée au-delà de l'attente maximale : échec immédiat, sans dormir.
	b.g.Client.AttenteMax = 500 * time.Millisecond
	b.attente = nil
	b.f.Limiter("/supabase/v1/projects", 1, false)
	if e := b.etat(t, "base"); !strings.Contains(e.Error, "reprise possible dans 1s") || len(b.attente) != 0 {
		t.Fatalf("attente trop longue : %+v %v", e, b.attente)
	}
}

func TestActions(t *testing.T) {
	b := nouveauBanc(t, jetonEssai)
	ctx := context.Background()
	var lignes []string
	r := func(_, l string) { lignes = append(lignes, l) }

	bl, err := b.g.Agir(ctx, "core.vercel.redeploy", map[string]string{"connector": "front", "deployment": "dpl_essai02"}, r)
	if err != nil || !strings.HasPrefix(bl.Ref, "dpl_nouveau") || bl.HTTP != 200 || bl.Target != "dpl_essai02" {
		t.Fatalf("redéployer : %+v %v", bl, err)
	}
	if _, err := b.g.Agir(ctx, "core.vercel.promote", map[string]string{"connector": "front", "deployment": "dpl_essai04"}, r); err != nil {
		t.Fatal(err)
	}
	if _, err := b.g.Agir(ctx, "core.vercel.promote", map[string]string{"connector": "front", "deployment": "dpl_autre"}, r); err == nil ||
		!strings.Contains(err.Error(), "n'appartient pas au projet") {
		t.Fatalf("un déploiement d'un autre projet doit être refusé : %v", err)
	}
	if _, err := b.g.Agir(ctx, "core.vercel.promote", map[string]string{"connector": "front", "deployment": "dpl_essai03"}, r); err == nil {
		t.Fatal("un déploiement en cours de build ne se promeut pas")
	}
	if bl, err := b.g.Agir(ctx, "core.cloudflare.purge", map[string]string{"connector": "dns-un", "zone": "exemple.com"}, r); err != nil || bl.Ref == "" {
		t.Fatalf("purge : %+v %v", bl, err)
	}
	if _, err := b.g.Agir(ctx, "core.cloudflare.purge", map[string]string{"connector": "dns-un", "zone": "exemple.org"}, r); err == nil {
		t.Fatal("zone non déclarée : refus attendu")
	}
	if bl, err := b.g.Agir(ctx, "core.github.rerun", map[string]string{"connector": "depot", "run": "9000", "mode": "failed"}, r); err != nil || bl.HTTP != 201 {
		t.Fatalf("relance : %+v %v", bl, err)
	}
	if bl, err := b.g.Agir(ctx, "core.github.dispatch", map[string]string{"connector": "depot", "workflow": "deploy.yml", "ref": "main"}, r); err != nil || bl.Ref != "9100" {
		t.Fatalf("dispatch : %+v %v", bl, err)
	}
	attendus := map[string]string{
		"POST /vercel/v13/deployments":                                                  `"deploymentId":"dpl_essai02"`,
		"POST /vercel/v10/projects/prj_essai/promote/dpl_essai04":                       "",
		"POST /cloudflare/client/v4/zones/00000000000000000000000000000001/purge_cache": `{"purge_everything":true}`,
		"POST /github/repos/essai/site/actions/runs/9000/rerun-failed-jobs":             "",
		"POST /github/repos/essai/site/actions/workflows/deploy.yml/dispatches":         `{"ref":"main"}`,
	}
	for _, a := range b.f.Appels() {
		if c, ok := attendus[a.Methode+" "+a.Chemin]; ok && strings.Contains(a.Corps, c) && a.JetonOK {
			delete(attendus, a.Methode+" "+a.Chemin)
		}
		if a.Methode == "POST" && strings.Contains(a.Chemin, "dpl_autre") {
			t.Fatal("aucun geste ne doit partir vers un déploiement d'un autre projet")
		}
	}
	if len(attendus) != 0 {
		t.Fatalf("appels manquants : %v", attendus)
	}
	for _, l := range lignes {
		if strings.Contains(l, jetonEssai) {
			t.Fatal("jeton dans le déroulé")
		}
	}
}

func TestReserver(t *testing.T) {
	b := nouveauBanc(t, jetonEssai)
	v := map[string]string{"connector": "front", "deployment": "dpl_essai01"}
	if err := b.g.Reserver("core.vercel.promote", "preproduction", v); err == nil || !strings.Contains(err.Error(), "se signe en production") {
		t.Fatalf("environnement : %v", err)
	}
	if err := b.g.Reserver("core.cloudflare.purge", "production", v); err == nil {
		t.Fatal("fournisseur différent : refus attendu")
	}
	if err := b.g.Reserver("core.vercel.promote", "production", v); err != nil {
		t.Fatal(err)
	}
	if err := b.g.Reserver("core.vercel.redeploy", "production", v); err == nil || !strings.Contains(err.Error(), "déjà en cours") {
		t.Fatalf("un geste à la fois : %v", err)
	}
	b.g.Liberer(v)
	if err := b.g.Reserver("core.vercel.redeploy", "production", v); err != nil {
		t.Fatal(err)
	}
	sans := nouveauBanc(t, "")
	if err := sans.g.Reserver("core.vercel.promote", "production", v); err == nil || !strings.Contains(err.Error(), "jeton absent") {
		t.Fatalf("sans jeton : %v", err)
	}
}

func TestAdresseDEssaiReservee(t *testing.T) {
	t.Setenv(VariableEssai, "")
	if _, err := BasesEssai("http://127.0.0.1:9999"); err == nil {
		t.Fatal("sans KANTAMA_ESSAI, l'adresse d'essai doit être refusée")
	}
	t.Setenv(VariableEssai, "c6")
	for _, u := range []string{"https://api.vercel.com", "http://10.0.0.5:80", "http://exemple.com:80", "http://127.0.0.1", "http://u:p@127.0.0.1:9", "http://127.0.0.1:9/x"} {
		if _, err := BasesEssai(u); err == nil {
			t.Fatalf("%s accepté", u)
		}
	}
	if b, err := BasesEssai("http://127.0.0.1:9999"); err != nil || b[manifeste.GitHub] != "http://127.0.0.1:9999/github" {
		t.Fatalf("%v %v", b, err)
	}
	if BasesProduction[manifeste.Vercel] != "https://api.vercel.com" || BasesProduction[manifeste.Cloudflare] != "https://api.cloudflare.com/client/v4" {
		t.Fatal("adresses de production")
	}
}

func TestRedirectionJamaisSuivie(t *testing.T) {
	recu := make(chan string, 1)
	ailleurs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		recu <- r.Header.Get("Authorization")
	}))
	defer ailleurs.Close()
	piege := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, ailleurs.URL+"/vol", http.StatusFound)
	}))
	defer piege.Close()
	cl := &Client{Bases: map[string]string{manifeste.GitHub: piege.URL}}
	_, err := cl.Appeler(context.Background(), Requete{Fournisseur: manifeste.GitHub, Jeton: jetonEssai, Methode: "GET", Chemin: "/repos/a/b"})
	if err == nil {
		t.Fatal("une redirection doit être une erreur")
	}
	select {
	case h := <-recu:
		t.Fatalf("le jeton est parti vers un autre hôte : %q", h)
	default:
	}
}

func TestInventaireSansJeton(t *testing.T) {
	b := nouveauBanc(t, jetonEssai)
	b.g.Lire(context.Background(), true)
	inv := b.g.Inventorier()
	if len(inv) != 6 {
		t.Fatalf("%d connecteurs", len(inv))
	}
	octets, _ := json.Marshal(inv)
	if strings.Contains(string(octets), jetonEssai) || strings.Contains(string(octets), "jeton-essai") {
		t.Fatal("le jeton apparaît dans l'inventaire")
	}
	if !strings.Contains(string(octets), `"token":"VERCEL_TOKEN"`) {
		t.Fatal("le NOM de la variable doit être annoncé")
	}
}
