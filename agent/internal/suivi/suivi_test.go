package suivi

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"kantama/agent/internal/manifeste"
)

// Faux serveurs locaux (httptest, 127.0.0.1) : Prometheus, Loki, GlitchTip, Uptime Kuma, Umami. Chaque requête est notée.
type faux struct {
	mu      sync.Mutex
	vues    []string
	auth    []string
	lokiReq string
}

func (f *faux) note(r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.vues = append(f.vues, r.URL.Path+"?"+r.URL.RawQuery)
	f.auth = append(f.auth, r.Header.Get("Authorization"))
	if strings.HasPrefix(r.URL.Path, "/loki/") {
		f.lokiReq = r.URL.Query().Get("query")
	}
}

func (f *faux) serveur(t *testing.T) *httptest.Server {
	mux := http.NewServeMux()
	ecrire := func(w http.ResponseWriter, v any) { _ = json.NewEncoder(w).Encode(v) }
	mux.HandleFunc("/api/v1/query", func(w http.ResponseWriter, r *http.Request) {
		f.note(r)
		switch r.URL.Query().Get("query") {
		case "avg(up)":
			ecrire(w, map[string]any{"status": "success", "data": map[string]any{"resultType": "scalar", "result": []any{1.7e9, "0.75"}}})
		case "casse(":
			w.WriteHeader(400)
			ecrire(w, map[string]any{"status": "error", "error": "parse error"})
		default:
			ecrire(w, map[string]any{"status": "success", "data": map[string]any{"resultType": "vector", "result": []any{
				map[string]any{"metric": map[string]string{"__name__": "x", "job": "node", "instance": "suivi_node:9100"}, "value": []any{1.7e9, "1.5"}},
				map[string]any{"metric": map[string]string{"job": "api"}, "value": []any{1.7e9, "NaN"}},
			}}})
		}
	})
	mux.HandleFunc("/ready", func(w http.ResponseWriter, r *http.Request) { f.note(r); _, _ = w.Write([]byte("ready")) })
	mux.HandleFunc("/loki/api/v1/query_range", func(w http.ResponseWriter, r *http.Request) {
		f.note(r)
		ecrire(w, map[string]any{"status": "success", "data": map[string]any{"resultType": "streams", "result": []any{
			map[string]any{"stream": map[string]string{"container": "kaloum-shop-api_core-1"}, "values": [][2]string{
				{"1700000002000000000", `paiement refusé token=sk_live_abcdef1234567890`},
				{"1700000001000000000", "démarrage"},
			}},
		}}})
	})
	mux.HandleFunc("/api/0/organizations/kaloum-shop/issues/", func(w http.ResponseWriter, r *http.Request) {
		f.note(r)
		if r.Header.Get("Authorization") != "Bearer jeton-glitchtip" {
			w.WriteHeader(401)
			return
		}
		ecrire(w, []any{
			map[string]any{"id": "12", "shortId": "API-C", "title": "KeyError: 'password=hunter2'", "culprit": "app.paiements", "count": "42", "userCount": 3,
				"level": "error", "firstSeen": "2026-11-17T10:00:00Z", "lastSeen": "2026-11-18T09:00:00Z", "project": map[string]any{"slug": "api"}},
		})
	})
	mux.HandleFunc("/api/status-page/kaloum-shop", func(w http.ResponseWriter, r *http.Request) {
		f.note(r)
		ecrire(w, map[string]any{"publicGroupList": []any{map[string]any{"monitorList": []any{
			map[string]any{"id": 1, "name": "Site"}, map[string]any{"id": 2, "name": "API paiements"},
		}}}})
	})
	mux.HandleFunc("/api/status-page/heartbeat/kaloum-shop", func(w http.ResponseWriter, r *http.Request) {
		f.note(r)
		ecrire(w, map[string]any{
			"heartbeatList": map[string]any{"1": []any{map[string]any{"status": 1, "time": "2026-11-18 09:00:00", "msg": "200 - OK", "ping": 41}},
				"2": []any{map[string]any{"status": 0, "time": "2026-11-18 09:00:00", "msg": "timeout", "ping": nil}}},
			"uptimeList": map[string]any{"1_24": 1, "2_24": 0.9583},
		})
	})
	mux.HandleFunc("/api/websites/3f1c2b4a-0d1e-4f5a-9b8c-7d6e5f4a3b2c/stats", func(w http.ResponseWriter, r *http.Request) {
		f.note(r)
		ecrire(w, map[string]any{"pageviews": map[string]any{"value": 1200, "prev": 900}, "visitors": map[string]any{"value": 310, "prev": 280}, "visits": 400, "bounces": 120, "totaltime": 9000})
	})
	mux.HandleFunc("/api/websites/3f1c2b4a-0d1e-4f5a-9b8c-7d6e5f4a3b2c/active", func(w http.ResponseWriter, r *http.Request) {
		f.note(r)
		ecrire(w, map[string]any{"visitors": 7})
	})
	mux.HandleFunc("/rediriger", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "http://8.8.8.8/", http.StatusFound) })
	s := httptest.NewServer(mux)
	t.Cleanup(s.Close)
	return s
}

func manifesteEssai(t *testing.T, base string) *manifeste.Manifeste {
	t.Helper()
	y := strings.ReplaceAll(`version: 1
project: {name: kaloum-shop}
environments: [production]
observability:
  - name: prometheus
    kind: prometheus
    url: BASE
    queries:
      - {id: erreurs, label: Erreurs 5xx, promql: 'sum(rate(x[5m]))', unit: r/s, warn: 1, critical: 2}
      - {id: dispo, label: Cibles en ligne, promql: 'avg(up)', warn: 1, critical: 0.5, below: true}
      - {id: casse, label: Requête cassée, promql: 'casse('}
  - {name: loki, kind: loki, url: BASE, streams: ['{compose_project="kaloum-shop"}']}
  - {name: glitchtip, kind: glitchtip, url: BASE, token: GLITCHTIP_TOKEN, organization: kaloum-shop}
  - {name: kuma, kind: uptime_kuma, url: BASE, status_page: kaloum-shop}
  - {name: umami, kind: umami, url: BASE, token: UMAMI_TOKEN, website: 3f1c2b4a-0d1e-4f5a-9b8c-7d6e5f4a3b2c}
`, "BASE", base)
	m, err := manifeste.Analyser([]byte(y))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func masquer(s string) string {
	for _, motif := range []string{"sk_live_abcdef1234567890", "hunter2"} {
		s = strings.ReplaceAll(s, motif, "••••")
	}
	return s
}

func lecteur(t *testing.T) (*Lecteur, *faux, *[]map[string]any) {
	f := &faux{}
	s := f.serveur(t)
	envoyes := &[]map[string]any{}
	l := &Lecteur{Manifeste: manifesteEssai(t, s.URL), Masquer: masquer, Envoyer: func(m map[string]any) { *envoyes = append(*envoyes, m) },
		Jeton: func(env, cible, nom string) (string, bool) {
			if env == "production" && cible == "glitchtip" && nom == "GLITCHTIP_TOKEN" {
				return "jeton-glitchtip", true
			}
			return "", false
		}}
	return l, f, envoyes
}

func source(m map[string]any, nom string) map[string]any {
	for _, s := range m["sources"].([]any) {
		if x := s.(map[string]any); x["name"] == nom {
			return x
		}
	}
	return nil
}

func TestLectureDesSources(t *testing.T) {
	l, f, envoyes := lecteur(t)
	l.Actualiser(context.Background())
	if len(*envoyes) != 1 {
		t.Fatalf("un message attendu, %d", len(*envoyes))
	}
	m := (*envoyes)[0]
	if m["type"] != "observability" || len(m["sources"].([]any)) != 5 {
		t.Fatalf("message : %v", m)
	}
	// Prometheus : vecteur (première série, NaN → null), scalaire, erreur d'une requête sans faire tomber les autres.
	p := source(m, "prometheus")
	qs := p["prometheus"].(map[string]any)["queries"].([]map[string]any)
	if p["ok"] != true || *qs[0]["value"].(*float64) != 1.5 || len(qs[0]["series"].([]map[string]any)) != 2 || qs[0]["series"].([]map[string]any)[1]["value"].(*float64) != nil {
		t.Fatalf("prometheus : %+v", qs[0])
	}
	if qs[0]["series"].([]map[string]any)[0]["labels"] != "instance=suivi_node:9100,job=node" {
		t.Fatalf("étiquettes (sans __name__, triées) : %v", qs[0]["series"])
	}
	if *qs[1]["value"].(*float64) != 0.75 || qs[2]["error"] == nil {
		t.Fatalf("scalaire et requête cassée : %+v %+v", qs[1], qs[2])
	}
	// Kuma : un moniteur en panne, disponibilité 24 h.
	mons := source(m, "kuma")["uptime_kuma"].(map[string]any)["monitors"].([]map[string]any)
	if len(mons) != 2 || mons[0]["status"] != "up" || mons[1]["status"] != "down" || mons[1]["uptime_24h"] != 0.9583 {
		t.Fatalf("kuma : %+v", mons)
	}
	// GlitchTip : jeton lu dans le magasin, titres masqués.
	g := source(m, "glitchtip")["glitchtip"].(map[string]any)["issues"].([]map[string]any)
	if len(g) != 1 || g[0]["count"] != int64(42) || strings.Contains(g[0]["title"].(string), "hunter2") {
		t.Fatalf("glitchtip : %+v", g)
	}
	// Umami : jeton non saisi → la source le dit, rien n'est appelé sans lui.
	u := source(m, "umami")
	if u["ok"] != false || !strings.Contains(u["error"].(string), "UMAMI_TOKEN non saisi") {
		t.Fatalf("umami sans jeton : %+v", u)
	}
	for _, v := range f.vues {
		if strings.Contains(v, "/api/websites/") {
			t.Fatal("Umami appelé sans jeton")
		}
	}
	// Le jeton ne part que vers GlitchTip, jamais dans le message.
	b, _ := json.Marshal(m)
	if strings.Contains(string(b), "jeton-glitchtip") {
		t.Fatal("le jeton est sorti dans le message")
	}
	// Loki : état seulement (pas de recherche périodique).
	if source(m, "loki")["ok"] != true || f.lokiReq != "" {
		t.Fatal("Loki : /ready seulement")
	}
	// Relevé suivant : rien n'est dû avant l'intervalle.
	if l.Relever(context.Background(), false) != nil {
		t.Fatal("rien n'est dû")
	}
}

func TestUmamiAvecJeton(t *testing.T) {
	l, f, envoyes := lecteur(t)
	l.Jeton = func(env, cible, nom string) (string, bool) { return "jeton-" + cible, true }
	l.Actualiser(context.Background())
	u := source((*envoyes)[0], "umami")["umami"].(map[string]any)
	if *u["pageviews"].(*float64) != 1200 || *u["visitors"].(*float64) != 310 || *u["visits"].(*float64) != 400 || u["active"] != 7.0 {
		t.Fatalf("umami : %+v", u)
	}
	auth := false
	for _, a := range f.auth {
		auth = auth || a == "Bearer jeton-umami"
	}
	if !auth {
		t.Fatalf("clé d'API Umami en Bearer (Umami auto-hébergé) : %v", f.auth)
	}
}

func TestRechercheLoki(t *testing.T) {
	l, f, _ := lecteur(t)
	r := l.Chercher(context.Background(), Demande{ID: "lki_1", Source: "loki", Stream: 0, Text: `refusé" |~ ".*`, Limit: 50})
	if r["error"] != nil {
		t.Fatal(r["error"])
	}
	// Le texte est une chaîne LogQL échappée : aucun opérateur injecté.
	if f.lokiReq != `{compose_project="kaloum-shop"} |= "refusé\" |~ \".*"` {
		t.Fatalf("requête : %s", f.lokiReq)
	}
	lignes := r["lines"].([]any)
	if len(lignes) != 2 || lignes[0].(map[string]any)["at"] != int64(1700000002000) || strings.Contains(lignes[0].(map[string]any)["text"].(string), "sk_live") {
		t.Fatalf("lignes (plus récente d'abord, masquées) : %+v", lignes)
	}
	for _, d := range []Demande{{Source: "loki", Stream: 1}, {Source: "kuma"}, {Source: "inconnue"}, {Source: "loki", Text: strings.Repeat("x", 201)}} {
		if l.Chercher(context.Background(), d)["error"] == nil {
			t.Fatalf("demande refusée attendue : %+v", d)
		}
	}
}

// Un nom qui se résout vers une adresse publique est refusé à la connexion, même s'il était permis dans le manifeste.
func TestAdressePubliqueRefuseeALaConnexion(t *testing.T) {
	f := &faux{}
	s := f.serveur(t)
	port := strings.TrimPrefix(s.URL, "http://127.0.0.1")
	m := manifesteEssai(t, "http://suivi_prometheus"+port)
	l := &Lecteur{Manifeste: m, Resoudre: func(context.Context, string) ([]net.IP, error) { return []net.IP{net.ParseIP("93.184.216.34")}, nil }}
	x := l.lire(context.Background(), m.SourceSuiviNommee("prometheus"))
	if x["ok"] != false || !strings.Contains(x["error"].(string), "adresse non locale refusée") || len(f.vues) != 0 {
		t.Fatalf("adresse publique : %+v", x)
	}
	// Nom de conteneur introuvable par DNS (agent sur l'hôte) : adresse lue par docker inspect, revérifiée, appel fait.
	l = &Lecteur{Manifeste: m, Resoudre: func(context.Context, string) ([]net.IP, error) { return nil, errors.New("introuvable") },
		Docker: inspect{"suivi_prometheus": "127.0.0.1 "}}
	if x := l.lire(context.Background(), m.SourceSuiviNommee("prometheus")); x["ok"] != true {
		t.Fatalf("docker inspect : %+v", x)
	}
	// Une redirection n'est jamais suivie.
	l2, _, _ := lecteur(t)
	var v any
	src := l2.Manifeste.SourceSuiviNommee("kuma")
	if err := l2.appel(context.Background(), src, "", "/rediriger", &v); err == nil || !strings.Contains(err.Error(), "HTTP 302") {
		t.Fatalf("redirection : %v", err)
	}
}

type inspect map[string]string

func (i inspect) Lancer(_ context.Context, args ...string) ([]byte, []byte, error) {
	if len(args) > 0 && args[0] == "inspect" {
		if ip, ok := i[args[len(args)-1]]; ok {
			return []byte(ip), nil, nil
		}
	}
	return nil, nil, errors.New("inconnu")
}

func TestChaineLogQL(t *testing.T) {
	if ChaineLogQL(`a"b\c`) != `"a\"b\\c"` {
		t.Fatal(ChaineLogQL(`a"b\c`))
	}
}

// Un nom de conteneur avec un tiret bas (suivi_glitchtip) n'est pas un nom d'hôte valable : Django (GlitchTip)
// répond 400 à « Host: suivi_glitchtip:8000 ». L'agent se connecte toujours à l'adresse résolue, mais envoie un
// Host sans tiret bas.
func TestHoteSansTiretBas(t *testing.T) {
	recu := make(chan string, 1)
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		recu <- r.Host
		_, _ = w.Write([]byte(`{}`))
	}))
	defer s.Close()
	_, port, _ := net.SplitHostPort(strings.TrimPrefix(s.URL, "http://"))
	l := &Lecteur{Resoudre: func(context.Context, string) ([]net.IP, error) { return []net.IP{net.ParseIP("127.0.0.1")}, nil }}
	src := &manifeste.SourceSuivi{URL: "http://suivi_glitchtip:" + port}
	var v map[string]any
	if err := l.appel(context.Background(), src, "", "/api/0/", &v); err != nil {
		t.Fatal(err)
	}
	if h := <-recu; h != "suivi-glitchtip:"+port {
		t.Fatalf("Host envoyé : %q", h)
	}
}
