// Package factice : un serveur LOCAL qui imite les API de Vercel, Cloudflare, Supabase, Expo (EAS) et
// GitHub, pour les essais seulement. Il reproduit les formes de réponse documentées par chaque fournisseur
// (enveloppes, pagination, erreurs 401 et 429 avec leurs en-têtes) — jamais un vrai compte ni un vrai jeton.
//
// Préfixes : /vercel, /cloudflare/client/v4, /supabase, /eas, /github (voir connecteurs.BasesEssai).
// /factice/appels rend le journal des appels (méthode, chemin, requête, corps ; jamais l'en-tête du jeton).
// POST /factice/charges {"debut": "2026-11-17T00:00:00Z", "cout": 3.5} ajoute une ligne de facturation Vercel au projet
// d'essai (lot M : faire monter les coûts lus par l'agent, pour les essais des budgets).
package factice

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Identifiants des données d'essai (publics, inventés pour les essais).
const (
	ProjetVercel   = "prj_essai"
	NomVercel      = "site-essai"
	EquipeVercel   = "team_essai"
	RefSupabase    = "abcdefghijklmnopqrst"
	AppEAS         = "0f6c1d2e-8b7a-45e1-9c3d-2a1b0c9d8e7f"
	DepotGitHub    = "essai/site"
	OrgGitHub      = "essai"
	ZoneCloudflare = "exemple.com"
)

// Appel : une requête reçue (pour les vérifications des essais).
type Appel struct {
	Methode string `json:"methode"`
	Chemin  string `json:"chemin"`
	Query   string `json:"query"`
	Corps   string `json:"corps"`
	Statut  int    `json:"statut"`
	// JetonOK : l'en-tête Authorization portait le jeton attendu (le jeton lui-même n'est pas gardé).
	JetonOK bool `json:"jeton_ok"`
}

// Serveur : état des fausses plateformes.
type Serveur struct {
	Jeton string // jeton attendu ; tout autre → 401

	mu      sync.Mutex
	appels  []Appel
	limites []limite
	// Vercel
	deploiements []map[string]any
	charges      []charge // lignes de facturation ajoutées par /factice/charges (lot M)
	// GitHub
	runs []map[string]any
	// Hetzner (lot N5)
	images []map[string]any
}

type charge struct {
	Debut string  `json:"debut"`
	Cout  float64 `json:"cout"`
}

// AjouterChargeVercel : une ligne de facturation de plus pour le projet Vercel d'essai (FOCUS, en USD).
func (s *Serveur) AjouterChargeVercel(debut string, cout float64) error {
	if _, err := time.Parse(time.RFC3339, debut); err != nil || cout < 0 || cout > 1e6 {
		return fmt.Errorf("charge refusée : debut RFC 3339, cout de 0 à 1e6")
	}
	s.mu.Lock()
	s.charges = append(s.charges, charge{debut, cout})
	s.mu.Unlock()
	return nil
}

type limite struct {
	prefixe string
	reste   int
	github  bool // 403 + x-ratelimit-remaining: 0 (forme GitHub) au lieu de 429
}

// Nouveau crée un serveur factice qui attend ce jeton.
func Nouveau(jeton string) *Serveur {
	s := &Serveur{Jeton: jeton}
	base := time.Date(2026, 11, 13, 9, 0, 0, 0, time.UTC).UnixMilli()
	for i := 1; i <= 25; i++ {
		etat, cible := "READY", any(nil)
		switch {
		case i == 1 || i == 6:
			cible = "production"
		case i == 2:
			etat = "ERROR"
		case i == 3:
			etat = "BUILDING"
		}
		s.deploiements = append(s.deploiements, map[string]any{
			"uid": fmt.Sprintf("dpl_essai%02d", i), "name": NomVercel, "url": fmt.Sprintf("site-essai-%02d.vercel.app", i),
			"created": base - int64(i)*3600_000, "createdAt": base - int64(i)*3600_000, "state": etat, "readyState": etat, "target": cible,
			"projectId": ProjetVercel, "type": "LAMBDAS", "inspectorUrl": fmt.Sprintf("https://vercel.com/essai/site-essai/dpl%02d", i),
			"creator": map[string]any{"uid": "usr_essai", "username": "dev-essai"},
			"meta":    map[string]any{"githubCommitRef": "main", "githubCommitSha": fmt.Sprintf("%040d", i), "githubCommitMessage": fmt.Sprintf("Modification %d", i)},
		})
	}
	for i, r := range []struct{ conclusion, nom string }{{"failure", "Déployer"}, {"success", "Tests"}, {"success", "Déployer"}} {
		s.runs = append(s.runs, map[string]any{
			"id": 9000 + i, "name": r.nom, "head_branch": "main", "head_sha": fmt.Sprintf("%040d", 7+i), "status": "completed", "conclusion": r.conclusion,
			"event": "push", "run_number": 40 - i, "created_at": time.Date(2026, 11, 13, 8, 0, 0, 0, time.UTC).Add(-time.Duration(i) * time.Hour).Format(time.RFC3339),
			"html_url": fmt.Sprintf("https://github.com/%s/actions/runs/%d", DepotGitHub, 9000+i),
		})
	}
	return s
}

// Limiter : les `n` prochaines requêtes dont le chemin commence par `prefixe` reçoivent une limite de débit
// (429 + Retry-After: 1 ; ou, pour GitHub, 403 + x-ratelimit-remaining: 0 + x-ratelimit-reset).
func (s *Serveur) Limiter(prefixe string, n int, formeGitHub bool) {
	s.mu.Lock()
	s.limites = append(s.limites, limite{prefixe, n, formeGitHub})
	s.mu.Unlock()
}

// Appels : copie du journal des requêtes reçues.
func (s *Serveur) Appels() []Appel {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Appel(nil), s.appels...)
}

func ecrireJSON(w http.ResponseWriter, statut int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(statut)
	_ = json.NewEncoder(w).Encode(v)
}

type enregistreur struct {
	http.ResponseWriter
	statut int
}

func (e *enregistreur) WriteHeader(c int) { e.statut = c; e.ResponseWriter.WriteHeader(c) }

func (s *Serveur) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/factice/appels" {
		ecrireJSON(w, 200, s.Appels())
		return
	}
	if r.URL.Path == "/factice/charges" && r.Method == "POST" {
		var c charge
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&c); err != nil || s.AjouterChargeVercel(c.Debut, c.Cout) != nil {
			ecrireJSON(w, 400, map[string]any{"erreur": "charge refusée"})
			return
		}
		ecrireJSON(w, 200, map[string]any{"ajoutee": c})
		return
	}
	corps, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	jetonOK := r.Header.Get("Authorization") == "Bearer "+s.Jeton
	e := &enregistreur{ResponseWriter: w, statut: 200}
	defer func() {
		s.mu.Lock()
		s.appels = append(s.appels, Appel{Methode: r.Method, Chemin: r.URL.Path, Query: r.URL.RawQuery, Corps: string(corps), Statut: e.statut, JetonOK: jetonOK})
		s.mu.Unlock()
	}()
	s.mu.Lock()
	for i := range s.limites {
		l := &s.limites[i]
		if l.reste > 0 && strings.HasPrefix(r.URL.Path, l.prefixe) {
			l.reste--
			s.mu.Unlock()
			if l.github {
				e.Header().Set("X-Ratelimit-Remaining", "0")
				e.Header().Set("X-Ratelimit-Reset", strconv.FormatInt(time.Now().Unix()+1, 10))
				ecrireJSON(e, 403, map[string]any{"message": "API rate limit exceeded", "documentation_url": "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api"})
				return
			}
			e.Header().Set("Retry-After", "1")
			e.Header().Set("X-Ratelimit-Limit", "120")
			e.Header().Set("X-Ratelimit-Remaining", "0")
			e.Header().Set("X-Ratelimit-Reset", "1")
			s.refusDebit(e, r.URL.Path)
			return
		}
	}
	s.mu.Unlock()
	if !jetonOK {
		s.refus401(e, r.URL.Path)
		return
	}
	switch {
	case strings.HasPrefix(r.URL.Path, "/vercel/"):
		s.vercel(e, r, strings.TrimPrefix(r.URL.Path, "/vercel"), corps)
	case strings.HasPrefix(r.URL.Path, "/cloudflare/client/v4/"):
		s.cloudflare(e, r, strings.TrimPrefix(r.URL.Path, "/cloudflare/client/v4"), corps)
	case strings.HasPrefix(r.URL.Path, "/supabase/"):
		s.supabase(e, r, strings.TrimPrefix(r.URL.Path, "/supabase"))
	case r.URL.Path == "/eas/graphql":
		s.eas(e, r, corps)
	case strings.HasPrefix(r.URL.Path, "/github/"):
		s.github(e, r, strings.TrimPrefix(r.URL.Path, "/github"), corps)
	case strings.HasPrefix(r.URL.Path, "/hetzner/"):
		s.hetzner(e, r, strings.TrimPrefix(r.URL.Path, "/hetzner"), corps)
	default:
		http.NotFound(e, r)
	}
}

func (s *Serveur) refus401(w http.ResponseWriter, chemin string) {
	switch {
	case strings.HasPrefix(chemin, "/vercel/"):
		ecrireJSON(w, 401, map[string]any{"error": map[string]any{"code": "forbidden", "message": "Not authorized", "invalidToken": true}})
	case strings.HasPrefix(chemin, "/cloudflare/"):
		ecrireJSON(w, 401, map[string]any{"success": false, "errors": []any{map[string]any{"code": 10000, "message": "Authentication error"}}, "messages": []any{}, "result": nil})
	case strings.HasPrefix(chemin, "/eas/"):
		ecrireJSON(w, 401, map[string]any{"errors": []any{map[string]any{"message": "Unauthorized", "extensions": map[string]any{"errorCode": "UNAUTHORIZED_ERROR"}}}})
	case strings.HasPrefix(chemin, "/github/"):
		ecrireJSON(w, 401, map[string]any{"message": "Bad credentials", "documentation_url": "https://docs.github.com/rest"})
	default:
		ecrireJSON(w, 401, map[string]any{"message": "Unauthorized"})
	}
}

func (s *Serveur) refusDebit(w http.ResponseWriter, chemin string) {
	if strings.HasPrefix(chemin, "/cloudflare/") {
		ecrireJSON(w, 429, map[string]any{"success": false, "errors": []any{map[string]any{"code": 971, "message": "Please wait and consider throttling your request speed"}}, "messages": []any{}, "result": nil})
		return
	}
	ecrireJSON(w, 429, map[string]any{"message": "Too many requests"})
}

// ── Vercel ───────────────────────────────────────────────────────────────────

func (s *Serveur) vercel(w http.ResponseWriter, r *http.Request, chemin string, corps []byte) {
	q := r.URL.Query()
	switch {
	case r.Method == "GET" && chemin == "/v7/deployments":
		if q.Get("projectId") != ProjetVercel && q.Get("projectId") != NomVercel {
			ecrireJSON(w, 200, map[string]any{"deployments": []any{}, "pagination": map[string]any{"count": 0, "next": nil, "prev": nil}})
			return
		}
		limit, _ := strconv.Atoi(q.Get("limit"))
		if limit <= 0 || limit > 100 {
			limit = 20
		}
		until, _ := strconv.ParseInt(q.Get("until"), 10, 64)
		s.mu.Lock()
		var page []map[string]any
		for _, d := range s.deploiements {
			if until > 0 && d["created"].(int64) >= until {
				continue
			}
			if len(page) == limit {
				break
			}
			page = append(page, d)
		}
		reste := false
		if len(page) == limit {
			dernier := page[len(page)-1]["created"].(int64)
			for _, d := range s.deploiements {
				if d["created"].(int64) < dernier {
					reste = true
				}
			}
		}
		s.mu.Unlock()
		var suivant any
		if reste {
			suivant = page[len(page)-1]["created"]
		}
		ecrireJSON(w, 200, map[string]any{"deployments": page, "pagination": map[string]any{"count": len(page), "next": suivant, "prev": nil}})
	case r.Method == "GET" && strings.HasPrefix(chemin, "/v9/projects/") && strings.HasSuffix(chemin, "/domains"):
		p := strings.TrimSuffix(strings.TrimPrefix(chemin, "/v9/projects/"), "/domains")
		if p != ProjetVercel && p != NomVercel {
			ecrireJSON(w, 404, map[string]any{"error": map[string]any{"code": "not_found", "message": "Project not found"}})
			return
		}
		ecrireJSON(w, 200, map[string]any{"domains": []any{
			map[string]any{"name": "www.exemple.com", "apexName": "exemple.com", "projectId": ProjetVercel, "verified": true, "createdAt": 1790000000000},
			map[string]any{"name": "exemple.com", "apexName": "exemple.com", "projectId": ProjetVercel, "verified": true, "redirect": "www.exemple.com", "createdAt": 1790000000000},
		}, "pagination": map[string]any{"count": 2, "next": nil, "prev": nil}})
	case r.Method == "GET" && strings.HasPrefix(chemin, "/v13/deployments/"):
		id := strings.TrimPrefix(chemin, "/v13/deployments/")
		if id == "dpl_autre" {
			ecrireJSON(w, 200, map[string]any{"id": id, "uid": id, "name": "autre-site", "projectId": "prj_autre", "readyState": "READY", "target": "production"})
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		for _, d := range s.deploiements {
			if d["uid"] == id {
				x := map[string]any{"id": id}
				for k, v := range d {
					x[k] = v
				}
				ecrireJSON(w, 200, x)
				return
			}
		}
		ecrireJSON(w, 404, map[string]any{"error": map[string]any{"code": "not_found", "message": "Deployment not found"}})
	case r.Method == "POST" && chemin == "/v13/deployments":
		var b map[string]any
		if json.Unmarshal(corps, &b) != nil || b["name"] == nil || b["deploymentId"] == nil {
			ecrireJSON(w, 400, map[string]any{"error": map[string]any{"code": "bad_request", "message": "Invalid request"}})
			return
		}
		s.mu.Lock()
		n := len(s.deploiements) + 1
		id := fmt.Sprintf("dpl_nouveau%02d", n)
		d := map[string]any{"uid": id, "name": b["name"], "url": fmt.Sprintf("site-essai-n%02d.vercel.app", n), "created": time.Now().UnixMilli(),
			"createdAt": time.Now().UnixMilli(), "state": "QUEUED", "readyState": "QUEUED", "target": b["target"], "projectId": ProjetVercel, "type": "LAMBDAS",
			"inspectorUrl": "https://vercel.com/essai/site-essai/" + id, "creator": map[string]any{"uid": "usr_essai", "username": "kantama"}, "meta": map[string]any{}}
		s.deploiements = append([]map[string]any{d}, s.deploiements...)
		s.mu.Unlock()
		ecrireJSON(w, 200, map[string]any{"id": id, "url": d["url"], "readyState": "QUEUED", "name": b["name"], "projectId": ProjetVercel})
	case r.Method == "POST" && strings.HasPrefix(chemin, "/v10/projects/"+ProjetVercel+"/promote/"):
		w.WriteHeader(201)
	case r.Method == "GET" && chemin == "/v1/billing/charges":
		if q.Get("from") == "" || q.Get("to") == "" {
			ecrireJSON(w, 400, map[string]any{"error": map[string]any{"code": "bad_request", "message": "from and to are required"}})
			return
		}
		w.Header().Set("Content-Type", "application/jsonl")
		w.WriteHeader(200)
		ligne := func(debut string, cout float64, projet string) {
			_ = json.NewEncoder(w).Encode(map[string]any{"BilledCost": cout, "BillingCurrency": "USD", "ChargeCategory": "Usage", "ChargePeriodStart": debut,
				"ChargePeriodEnd": debut, "ServiceName": "Function Invocations", "ServiceProviderName": "Vercel", "SkuId": "fn", "SubAccountId": EquipeVercel,
				"Tags": map[string]string{"ProjectId": projet, "ProjectName": map[string]string{ProjetVercel: NomVercel}[projet]}})
		}
		ligne("2026-10-03T00:00:00Z", 4.5, ProjetVercel)
		ligne("2026-10-17T00:00:00Z", 3.25, ProjetVercel)
		ligne("2026-11-02T00:00:00Z", 1.2, ProjetVercel)
		ligne("2026-11-02T00:00:00Z", 99, "prj_autre") // un autre projet de l'équipe : jamais compté
		s.mu.Lock()
		ajoutees := append([]charge(nil), s.charges...)
		s.mu.Unlock()
		for _, c := range ajoutees {
			ligne(c.Debut, c.Cout, ProjetVercel)
		}
	default:
		ecrireJSON(w, 404, map[string]any{"error": map[string]any{"code": "not_found", "message": "Not found"}})
	}
}

// ── Cloudflare ───────────────────────────────────────────────────────────────

func cfOK(w http.ResponseWriter, result any, info map[string]any) {
	m := map[string]any{"success": true, "errors": []any{}, "messages": []any{}, "result": result}
	if info != nil {
		m["result_info"] = info
	}
	ecrireJSON(w, 200, m)
}

func zonesEssai() []map[string]any {
	var z []map[string]any
	for i := 0; i < 52; i++ {
		nom := fmt.Sprintf("z%02d.exemple.net", i)
		statut := "active"
		switch i {
		case 0:
			nom = ZoneCloudflare
		case 1:
			nom, statut = "exemple.org", "pending"
		}
		z = append(z, map[string]any{"id": fmt.Sprintf("%032x", i+1), "name": nom, "status": statut, "paused": false,
			"name_servers": []string{"ada.ns.cloudflare.com", "bob.ns.cloudflare.com"}, "plan": map[string]any{"id": "free", "name": "Free Website"},
			"modified_on": "2026-11-01T10:00:00Z"})
	}
	return z
}

func (s *Serveur) cloudflare(w http.ResponseWriter, r *http.Request, chemin string, corps []byte) {
	q := r.URL.Query()
	page, _ := strconv.Atoi(q.Get("page"))
	if page < 1 {
		page = 1
	}
	parPage, _ := strconv.Atoi(q.Get("per_page"))
	switch {
	case r.Method == "GET" && chemin == "/zones":
		if parPage < 5 || parPage > 50 {
			parPage = 20
		}
		zones := zonesEssai()
		if n := q.Get("name"); n != "" {
			var f []map[string]any
			for _, z := range zones {
				if z["name"] == n {
					f = append(f, z)
				}
			}
			zones = f
		}
		cfOK(w, tranche(zones, page, parPage), infoPage(len(zones), page, parPage))
	case r.Method == "GET" && strings.HasSuffix(chemin, "/dns_records"):
		if parPage < 5 || parPage > 5000 {
			parPage = 100
		}
		var recs []map[string]any
		n := 3
		if strings.Contains(chemin, fmt.Sprintf("%032x", 1)) {
			n = 130 // exemple.com : deux pages
		}
		for i := 0; i < n; i++ {
			t, c := "A", fmt.Sprintf("203.0.113.%d", i%250)
			if i%3 == 1 {
				t, c = "CNAME", "cname.vercel-dns.com"
			}
			recs = append(recs, map[string]any{"id": fmt.Sprintf("rec%04d", i), "type": t, "name": fmt.Sprintf("h%03d.exemple.com", i), "content": c,
				"proxied": i%2 == 0, "ttl": 1, "modified_on": "2026-11-01T10:00:00Z"})
		}
		cfOK(w, tranche(recs, page, parPage), infoPage(len(recs), page, parPage))
	case r.Method == "POST" && strings.HasSuffix(chemin, "/purge_cache"):
		var b map[string]any
		if json.Unmarshal(corps, &b) != nil || b["purge_everything"] != true || len(b) != 1 {
			ecrireJSON(w, 400, map[string]any{"success": false, "errors": []any{map[string]any{"code": 1012, "message": "Request must contain one of \"purge_everything\", \"files\", \"tags\", \"hosts\" or \"prefixes\""}}, "messages": []any{}, "result": nil})
			return
		}
		id := strings.TrimSuffix(strings.TrimPrefix(chemin, "/zones/"), "/purge_cache")
		cfOK(w, map[string]any{"id": id}, nil)
	default:
		ecrireJSON(w, 404, map[string]any{"success": false, "errors": []any{map[string]any{"code": 7003, "message": "Could not route to " + chemin}}, "messages": []any{}, "result": nil})
	}
}

func tranche(l []map[string]any, page, parPage int) []map[string]any {
	debut := (page - 1) * parPage
	if debut >= len(l) {
		return []map[string]any{}
	}
	fin := min(debut+parPage, len(l))
	return l[debut:fin]
}

func infoPage(total, page, parPage int) map[string]any {
	pages := (total + parPage - 1) / parPage
	return map[string]any{"page": page, "per_page": parPage, "count": len(tranche(make([]map[string]any, total), page, parPage)), "total_count": total, "total_pages": pages}
}

// ── Supabase ─────────────────────────────────────────────────────────────────

func (s *Serveur) supabase(w http.ResponseWriter, r *http.Request, chemin string) {
	switch {
	case r.Method == "GET" && chemin == "/v1/projects":
		db := map[string]any{"host": "db." + RefSupabase + ".supabase.co", "version": "15.8.1.085", "postgres_engine": "15", "release_channel": "ga"}
		ecrireJSON(w, 200, []any{
			map[string]any{"id": RefSupabase, "ref": RefSupabase, "organization_id": "org-essai", "organization_slug": "org-essai", "name": "base-essai",
				"region": "eu-west-3", "created_at": "2026-03-01T12:00:00.000Z", "status": "ACTIVE_HEALTHY", "database": db},
			map[string]any{"id": "zyxwvutsrqponmlkjihg", "ref": "zyxwvutsrqponmlkjihg", "organization_id": "org-essai", "organization_slug": "org-essai", "name": "autre",
				"region": "us-east-1", "created_at": "2026-01-01T12:00:00.000Z", "status": "INACTIVE", "database": db},
		})
	case r.Method == "GET" && chemin == "/v1/projects/"+RefSupabase+"/health":
		if r.URL.Query().Get("services") == "" {
			ecrireJSON(w, 400, map[string]any{"message": "services is required"})
			return
		}
		var l []any
		for _, n := range strings.Split(r.URL.Query().Get("services"), ",") {
			l = append(l, map[string]any{"name": n, "healthy": true, "status": "ACTIVE_HEALTHY"})
		}
		ecrireJSON(w, 200, l)
	case r.Method == "GET" && chemin == "/v1/projects/"+RefSupabase+"/analytics/endpoints/usage.api-requests-count":
		ecrireJSON(w, 200, map[string]any{"result": []any{map[string]any{"count": 18342}}})
	default:
		ecrireJSON(w, 404, map[string]any{"message": "Not found"})
	}
}

// ── Expo (EAS) ───────────────────────────────────────────────────────────────

func (s *Serveur) eas(w http.ResponseWriter, r *http.Request, corps []byte) {
	var q struct {
		Query     string         `json:"query"`
		Variables map[string]any `json:"variables"`
	}
	if r.Method != "POST" || json.Unmarshal(corps, &q) != nil {
		ecrireJSON(w, 400, map[string]any{"errors": []any{map[string]any{"message": "Must provide query string."}}})
		return
	}
	if q.Variables["appId"] != AppEAS {
		ecrireJSON(w, 200, map[string]any{"data": nil, "errors": []any{map[string]any{"message": "Could not find app", "extensions": map[string]any{"errorCode": "EXPERIENCE_NOT_FOUND"}}}})
		return
	}
	offset, _ := q.Variables["offset"].(float64)
	limit, _ := q.Variables["limit"].(float64)
	app := map[string]any{"id": AppEAS, "name": "Appli essai", "slug": "appli-essai", "ownerAccount": map[string]any{"name": "essai"}}
	switch {
	case strings.Contains(q.Query, "builds("):
		var builds []map[string]any
		for i := 0; i < 13; i++ {
			statut, plateforme := "FINISHED", "ANDROID"
			if i%2 == 1 {
				plateforme = "IOS"
			}
			if i == 1 {
				statut = "ERRORED"
			}
			b := map[string]any{"id": fmt.Sprintf("b%07d-0000-4000-8000-000000000000", i), "status": statut, "platform": plateforme, "buildProfile": "production",
				"appVersion": "1.4.0", "appBuildVersion": strconv.Itoa(40 - i), "distribution": "STORE", "gitCommitHash": fmt.Sprintf("%040d", i),
				"gitCommitMessage": "Version 1.4", "createdAt": time.Date(2026, 11, 12, 10, 0, 0, 0, time.UTC).Add(-time.Duration(i) * time.Hour).Format(time.RFC3339), "completedAt": nil, "error": nil}
			if statut == "ERRORED" {
				b["error"] = map[string]any{"errorCode": "EAS_BUILD_UNKNOWN_FASTLANE_ERROR", "message": "Fastlane build failed"}
			}
			builds = append(builds, b)
		}
		debut, fin := min(int(offset), len(builds)), min(int(offset+limit), len(builds))
		app["builds"] = builds[debut:fin]
	case strings.Contains(q.Query, "submissions("):
		app["submissions"] = []any{
			map[string]any{"id": "s0000001-0000-4000-8000-000000000000", "status": "FINISHED", "platform": "ANDROID", "createdAt": "2026-11-12T11:00:00Z", "error": nil},
			map[string]any{"id": "s0000002-0000-4000-8000-000000000000", "status": "IN_PROGRESS", "platform": "IOS", "createdAt": "2026-11-12T12:00:00Z", "error": nil},
		}
	}
	ecrireJSON(w, 200, map[string]any{"data": map[string]any{"app": map[string]any{"byId": app}}})
}

// ── GitHub ───────────────────────────────────────────────────────────────────

func (s *Serveur) github(w http.ResponseWriter, r *http.Request, chemin string, corps []byte) {
	d := "/repos/" + DepotGitHub
	q := r.URL.Query()
	switch {
	case r.Method == "GET" && chemin == d:
		ecrireJSON(w, 200, map[string]any{"full_name": DepotGitHub, "default_branch": "main", "html_url": "https://github.com/" + DepotGitHub, "private": true})
	case r.Method == "GET" && chemin == d+"/commits":
		var l []any
		for i := 0; i < 10; i++ {
			l = append(l, map[string]any{"sha": fmt.Sprintf("%040x", 100+i), "html_url": fmt.Sprintf("https://github.com/%s/commit/%040x", DepotGitHub, 100+i),
				"commit": map[string]any{"message": fmt.Sprintf("Commit %d\n\nDétail", i), "author": map[string]any{"name": "Dev Essai", "date": "2026-11-12T09:00:00Z"}}})
		}
		ecrireJSON(w, 200, l)
	case r.Method == "GET" && chemin == d+"/pulls":
		page, _ := strconv.Atoi(q.Get("page"))
		if page < 1 {
			page = 1
		}
		parPage, _ := strconv.Atoi(q.Get("per_page"))
		if parPage < 1 || parPage > 100 {
			parPage = 30
		}
		var prs []map[string]any
		for i := 1; i <= 35; i++ {
			prs = append(prs, map[string]any{"number": 100 - i, "title": fmt.Sprintf("Évolution %d", i), "html_url": fmt.Sprintf("https://github.com/%s/pull/%d", DepotGitHub, 100-i),
				"draft": i == 3, "updated_at": "2026-11-12T08:00:00Z", "user": map[string]any{"login": "dev-essai"}, "head": map[string]any{"ref": fmt.Sprintf("feature/%d", i)}})
		}
		pages := (len(prs) + parPage - 1) / parPage
		if page < pages {
			// Lien absolu, comme GitHub (l'agent n'en garde que le numéro de page).
			w.Header().Set("Link", fmt.Sprintf(`<https://api.github.com/repositories/1/pulls?state=open&per_page=%d&page=%d>; rel="next", <https://api.github.com/repositories/1/pulls?state=open&per_page=%d&page=%d>; rel="last"`, parPage, page+1, parPage, pages))
		}
		ecrireJSON(w, 200, tranche(prs, page, parPage))
	case r.Method == "GET" && chemin == d+"/actions/runs":
		s.mu.Lock()
		runs := append([]map[string]any(nil), s.runs...)
		s.mu.Unlock()
		ecrireJSON(w, 200, map[string]any{"total_count": len(runs), "workflow_runs": runs})
	case r.Method == "POST" && strings.HasPrefix(chemin, d+"/actions/runs/") && (strings.HasSuffix(chemin, "/rerun") || strings.HasSuffix(chemin, "/rerun-failed-jobs")):
		id := strings.Split(strings.TrimPrefix(chemin, d+"/actions/runs/"), "/")[0]
		s.mu.Lock()
		trouve := false
		for _, x := range s.runs {
			if fmt.Sprint(x["id"]) == id {
				trouve = true
				x["status"], x["conclusion"] = "queued", nil
			}
		}
		s.mu.Unlock()
		if !trouve {
			ecrireJSON(w, 404, map[string]any{"message": "Not Found"})
			return
		}
		ecrireJSON(w, 201, map[string]any{})
	case r.Method == "POST" && strings.HasPrefix(chemin, d+"/actions/workflows/") && strings.HasSuffix(chemin, "/dispatches"):
		var b map[string]any
		if json.Unmarshal(corps, &b) != nil || b["ref"] == nil {
			ecrireJSON(w, 422, map[string]any{"message": "Invalid request.\n\n\"ref\" wasn't supplied."})
			return
		}
		ecrireJSON(w, 200, map[string]any{"workflow_run_id": 9100, "run_url": "https://api.github.com/repos/" + DepotGitHub + "/actions/runs/9100",
			"html_url": "https://github.com/" + DepotGitHub + "/actions/runs/9100"})
	case r.Method == "GET" && chemin == "/organizations/"+OrgGitHub+"/settings/billing/usage":
		mois := q.Get("month")
		items := []any{
			map[string]any{"date": "2026-" + fmt.Sprintf("%02s", mois) + "-05T00:00:00Z", "product": "actions", "sku": "Actions Linux", "quantity": 120, "unitType": "minutes",
				"pricePerUnit": 0.008, "grossAmount": 0.96, "discountAmount": 0, "netAmount": 0.96, "organizationName": OrgGitHub, "repositoryName": "site"},
			map[string]any{"date": "2026-" + fmt.Sprintf("%02s", mois) + "-05T00:00:00Z", "product": "actions", "sku": "Actions Linux", "quantity": 900, "unitType": "minutes",
				"pricePerUnit": 0.008, "grossAmount": 7.2, "discountAmount": 0, "netAmount": 7.2, "organizationName": OrgGitHub, "repositoryName": "autre"},
		}
		ecrireJSON(w, 200, map[string]any{"usageItems": items})
	default:
		ecrireJSON(w, 404, map[string]any{"message": "Not Found", "documentation_url": "https://docs.github.com/rest"})
	}
}
