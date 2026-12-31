package connecteurs

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// Chaque connecteur reprend sa LECTURE après une limite de débit (429, ou 403 de limite chez GitHub), en
// attendant ce que le fournisseur annonce (Retry-After, x-ratelimit-reset).
func TestLimiteDeDebitChaqueConnecteur(t *testing.T) {
	cas := []struct {
		nom, prefixe string
		github       bool
	}{
		{"front", "/vercel/v7/deployments", false},
		{"dns-un", "/cloudflare/client/v4/zones", false},
		{"base", "/supabase/v1/projects", false},
		{"mobile", "/eas/graphql", false},
		{"depot", "/github/repos/essai/site", true},
	}
	for _, c := range cas {
		t.Run(c.nom, func(t *testing.T) {
			b := nouveauBanc(t, jetonEssai)
			b.f.Limiter(c.prefixe, 1, c.github)
			e := b.etat(t, c.nom)
			if e.Error != "" || e.Status == "" {
				t.Fatalf("la lecture doit reprendre après la limite : %+v", e)
			}
			if len(b.attente) != 1 {
				t.Fatalf("une attente attendue : %v", b.attente)
			}
			refus := 0
			for _, a := range b.f.Appels() {
				if strings.HasPrefix(a.Chemin, c.prefixe) && (a.Statut == 429 || a.Statut == 403) {
					refus++
				}
			}
			if refus != 1 {
				t.Fatalf("%d refus pour limite de débit", refus)
			}
		})
	}
}

// Chaque geste reprend après une limite de débit (le fournisseur n'a rien fait) et aboutit une seule fois.
func TestGesteRepriseApresLimite(t *testing.T) {
	cas := []struct {
		action, prefixe, chemin string
		v                       map[string]string
		github                  bool
	}{
		{"core.vercel.redeploy", "/vercel/v13/deployments", "/vercel/v13/deployments", map[string]string{"connector": "front", "deployment": "dpl_essai02"}, false},
		{"core.vercel.promote", "/vercel/v10/projects", "/vercel/v10/projects/prj_essai/promote/dpl_essai04", map[string]string{"connector": "front", "deployment": "dpl_essai04"}, false},
		{"core.cloudflare.purge", "/cloudflare/client/v4/zones/00000000000000000000000000000001/purge_cache", "/cloudflare/client/v4/zones/00000000000000000000000000000001/purge_cache", map[string]string{"connector": "dns-un", "zone": "exemple.com"}, false},
		{"core.github.rerun", "/github/repos/essai/site/actions/runs/9000/rerun", "/github/repos/essai/site/actions/runs/9000/rerun", map[string]string{"connector": "depot", "run": "9000", "mode": "all"}, true},
		{"core.github.dispatch", "/github/repos/essai/site/actions/workflows/deploy.yml/dispatches", "/github/repos/essai/site/actions/workflows/deploy.yml/dispatches", map[string]string{"connector": "depot", "workflow": "deploy.yml", "ref": "main"}, false},
	}
	for _, c := range cas {
		t.Run(c.action, func(t *testing.T) {
			b := nouveauBanc(t, jetonEssai)
			b.f.Limiter(c.prefixe, 1, c.github)
			bl, err := b.g.Agir(context.Background(), c.action, c.v, func(string, string) {})
			if err != nil || bl.HTTP < 200 || bl.HTTP > 299 {
				t.Fatalf("le geste doit aboutir après la reprise : %+v %v", bl, err)
			}
			reussis := 0
			for _, a := range b.f.Appels() {
				if a.Methode == "POST" && strings.HasPrefix(a.Chemin, c.chemin) && a.Statut >= 200 && a.Statut < 300 {
					reussis++
				}
			}
			if reussis != 1 || len(b.attente) != 1 {
				t.Fatalf("%d POST réussi(s), %d attente(s) : le geste doit être fait une fois, après une attente", reussis, len(b.attente))
			}
		})
	}
}

// Un geste qui reçoit une 5xx ou une erreur réseau a PEUT-ÊTRE été exécuté : il n'est jamais renvoyé
// (pas de second déploiement). Une lecture, elle, est reprise.
func TestGesteJamaisRenvoyeApres5xx(t *testing.T) {
	var posts, gets atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" {
			posts.Add(1)
		} else {
			gets.Add(1)
		}
		w.WriteHeader(502)
	}))
	defer srv.Close()
	cl := &Client{Bases: map[string]string{manifeste.Vercel: srv.URL}, Dormir: func(context.Context, time.Duration) error { return nil }}
	_, err := cl.Appeler(context.Background(), Requete{Fournisseur: manifeste.Vercel, Jeton: jetonEssai, Methode: "POST", Chemin: "/v13/deployments", Corps: map[string]any{"name": "x"}})
	if err == nil || !strings.Contains(err.Error(), "n'a pas été renvoyé") || posts.Load() != 1 {
		t.Fatalf("POST en 502 : %v, %d envoi(s)", err, posts.Load())
	}
	if _, err := cl.Appeler(context.Background(), Requete{Fournisseur: manifeste.Vercel, Jeton: jetonEssai, Methode: "GET", Chemin: "/v6/deployments"}); err == nil || gets.Load() != 3 {
		t.Fatalf("GET en 502 : %v, %d envoi(s) (3 attendus)", err, gets.Load())
	}
	if _, err := cl.Appeler(context.Background(), Requete{Fournisseur: manifeste.Vercel, Jeton: jetonEssai, Methode: "POST", Chemin: "/graphql", Lecture: true}); err == nil || posts.Load() != 4 {
		t.Fatalf("lecture GraphQL en 502 : %v, %d envoi(s) au total (4 attendus)", err, posts.Load())
	}
}

// Aucune URL d'API ne vient d'ailleurs que de l'agent lui-même : ni du manifeste, ni d'un ordre (donc ni
// du central), ni d'une réponse de fournisseur. Les paramètres signés qui ressemblent à une adresse sont
// refusés avant le reçu ; un manifeste qui déclare une adresse est refusé.
func TestURLVenueDAilleursRefusee(t *testing.T) {
	m, err := manifeste.Analyser([]byte(manifesteEssai))
	if err != nil {
		t.Fatal(err)
	}
	c := m.Catalogue()
	pieges := []string{"https://evil.example/v13", "http://127.0.0.1:9/x", "//evil.example", "evil.example:443/a", "dpl_x@evil.example", "dpl_x/../../x", "main?x=https://evil"}
	champs := map[string][]string{
		"core.vercel.redeploy":  {"deployment"},
		"core.vercel.promote":   {"deployment"},
		"core.cloudflare.purge": {"zone"},
		"core.github.rerun":     {"run"},
		"core.github.dispatch":  {"ref"},
	}
	bons := map[string]map[string]any{
		"core.vercel.redeploy":  {"connector": "front", "deployment": "dpl_essai01"},
		"core.vercel.promote":   {"connector": "front", "deployment": "dpl_essai01"},
		"core.cloudflare.purge": {"connector": "dns-un", "zone": "exemple.com"},
		"core.github.rerun":     {"connector": "depot", "run": "9000", "mode": "all"},
		"core.github.dispatch":  {"connector": "depot", "workflow": "deploy.yml", "ref": "main"},
	}
	for action, noms := range champs {
		if _, err := c[action].ValiderParams(bons[action]); err != nil {
			t.Fatalf("%s : paramètres valides refusés : %v", action, err)
		}
		for _, n := range noms {
			for _, p := range pieges {
				v := map[string]any{}
				for k, x := range bons[action] {
					v[k] = x
				}
				v[n] = p
				if _, err := c[action].ValiderParams(v); err == nil {
					t.Errorf("%s : %s = %q accepté", action, n, p)
				}
			}
		}
		// Un paramètre de plus (une « base » glissée dans l'ordre) est refusé.
		v := map[string]any{"base": "https://evil.example"}
		for k, x := range bons[action] {
			v[k] = x
		}
		if _, err := c[action].ValiderParams(v); err == nil {
			t.Errorf("%s : paramètre inconnu « base » accepté", action)
		}
	}
	for _, champ := range []string{"url", "api", "base_url", "endpoint", "api_url"} {
		yaml := "version: 1\nproject: {name: essai}\nenvironments: [production]\nconnectors:\n  - {name: front, provider: vercel, token: T, project: p, " + champ + ": \"https://evil.example\"}\n"
		if _, err := manifeste.Analyser([]byte(yaml)); err == nil {
			t.Errorf("manifeste avec %s accepté", champ)
		}
	}
	// Sans adresse d'essai, le client vise les adresses de production compilées, et rien d'autre.
	for f, u := range BasesProduction {
		if b, err := (&Client{}).base(f); err != nil || b != u || !strings.HasPrefix(b, "https://api.") {
			t.Fatalf("%s : %s %v", f, b, err)
		}
	}
	if _, err := (&Client{}).base("railway"); err == nil {
		t.Fatal("fournisseur hors liste fermée accepté")
	}
}

// Jeton refusé (401) pendant un geste : échec clair, rien n'est fait, rien n'est renvoyé.
func TestGesteJetonRefuse401(t *testing.T) {
	b := nouveauBanc(t, "mauvais-jeton")
	gestes := map[string]map[string]string{
		"core.vercel.redeploy":  {"connector": "front", "deployment": "dpl_essai02"},
		"core.vercel.promote":   {"connector": "front", "deployment": "dpl_essai04"},
		"core.cloudflare.purge": {"connector": "dns-un", "zone": "exemple.com"},
		"core.github.rerun":     {"connector": "depot", "run": "9000", "mode": "failed"},
		"core.github.dispatch":  {"connector": "depot", "workflow": "deploy.yml", "ref": "main"},
	}
	for action, v := range gestes {
		if _, err := b.g.Agir(context.Background(), action, v, func(string, string) {}); err == nil || !strings.Contains(err.Error(), "401") {
			t.Errorf("%s : %v", action, err)
		}
	}
	for _, a := range b.f.Appels() {
		if a.Statut != 401 {
			t.Errorf("%s %s a reçu %d avec un mauvais jeton", a.Methode, a.Chemin, a.Statut)
		}
	}
	if len(b.attente) != 0 {
		t.Fatalf("un 401 ne se reprend pas : %v", b.attente)
	}
}
