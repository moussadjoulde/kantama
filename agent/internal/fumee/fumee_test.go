package fumee

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// smoke : un bloc source.smoke validé par le manifeste (valeurs par défaut remplies).
func smoke(t *testing.T, base string, yaml string) *manifeste.Smoke {
	t.Helper()
	m, err := manifeste.Analyser([]byte(strings.ReplaceAll(manifesteSmoke, "@CHECKS@", strings.ReplaceAll(yaml, "@BASE@", base))))
	if err != nil {
		t.Fatal(err)
	}
	return m.Source.Smoke
}

const manifesteSmoke = `version: 1
project: {name: boutique}
environments: [production]
services:
  - {name: api, kind: compose, compose: [/srv/b/compose.yml], build: true, health: {docker: true}}
source:
  path: /srv/b
  branch: main
  smoke:
    retries: 3
    delay: 1s
    checks:
@CHECKS@
`

func sansPause(context.Context, time.Duration) error { return nil }

func TestToutPasse(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("<title>KALOUM-SHOP</title>"))
	}))
	defer srv.Close()
	s := smoke(t, srv.URL, "      - {name: accueil, url: \"@BASE@/\", contains: \"KALOUM-SHOP\"}\n      - {name: api, url: \"@BASE@/api\"}")
	r := (&Lanceur{Attendre: sansPause}).Lancer(context.Background(), s)
	if r.Status != Passe || len(r.Checks) != 2 || !r.Checks[0].OK || r.Checks[0].Attempts != 1 || r.Checks[0].Status != 200 {
		t.Fatalf("%+v", r)
	}
}

func TestCodeInattendu(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(500) }))
	defer srv.Close()
	s := smoke(t, srv.URL, "      - {name: accueil, url: \"@BASE@/\"}")
	r := (&Lanceur{Attendre: sansPause}).Lancer(context.Background(), s)
	v := r.Checks[0]
	if r.Status != Echoue || v.OK || v.Status != 500 || v.Attempts != 3 || v.Reason != "code 500 au lieu de 200" {
		t.Fatalf("%+v", r)
	}
}

func TestTexteAbsent(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("Erreur interne")) }))
	defer srv.Close()
	s := smoke(t, srv.URL, "      - {name: accueil, url: \"@BASE@/\", contains: \"KALOUM-SHOP\"}")
	r := (&Lanceur{Attendre: sansPause}).Lancer(context.Background(), s)
	if r.Status != Echoue || !strings.Contains(r.Checks[0].Reason, "texte attendu absent") {
		t.Fatalf("%+v", r)
	}
}

func TestDelaiDepasse(t *testing.T) {
	bloque := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-bloque:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(bloque)
	s := smoke(t, srv.URL, "      - {name: lente, url: \"@BASE@/\", timeout: 1s}")
	s.Retries = 1
	r := (&Lanceur{Attendre: sansPause}).Lancer(context.Background(), s)
	if r.Status != Echoue || r.Checks[0].Status != 0 || !strings.Contains(r.Checks[0].Reason, "pas de réponse en 1s") {
		t.Fatalf("%+v", r)
	}
}

func TestEssaisSuccessifs(t *testing.T) {
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if n.Add(1) < 3 { // le service chauffe : deux 502, puis 200
			w.WriteHeader(502)
			return
		}
		w.WriteHeader(200)
	}))
	defer srv.Close()
	s := smoke(t, srv.URL, "      - {name: accueil, url: \"@BASE@/\"}")
	pauses := 0
	r := (&Lanceur{Attendre: func(_ context.Context, d time.Duration) error {
		if d != time.Second {
			t.Fatalf("délai entre essais : %s", d)
		}
		pauses++
		return nil
	}}).Lancer(context.Background(), s)
	if r.Status != Passe || r.Checks[0].Attempts != 3 || pauses != 2 {
		t.Fatalf("%+v (pauses %d)", r, pauses)
	}
}

func TestAucuneFuite(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Set-Cookie", "session=SECRET-COOKIE")
		w.Header().Set("X-Api-Key", "SECRET-CLE")
		w.WriteHeader(503)
		_, _ = w.Write([]byte("panic: mot de passe SECRET-CORPS"))
	}))
	defer srv.Close()
	s := smoke(t, srv.URL, "      - {name: accueil, url: \"@BASE@/\"}")
	r := (&Lanceur{Attendre: sansPause}).Lancer(context.Background(), s)
	o, _ := json.Marshal(r)
	for _, secret := range []string{"SECRET-COOKIE", "SECRET-CLE", "SECRET-CORPS", "Set-Cookie"} {
		if strings.Contains(string(o), secret) {
			t.Fatalf("%q dans le rapport : %s", secret, o)
		}
	}
}

func TestManifesteRefuse(t *testing.T) {
	for nom, checks := range map[string]string{
		"identifiants dans l'adresse": "      - {name: a, url: \"https://moi:pass@exemple.com/\"}",
		"pas http":                    "      - {name: a, url: \"ftp://exemple.com/\"}",
		"nom en double":               "      - {name: a, url: \"https://exemple.com/\"}\n      - {name: a, url: \"https://exemple.com/x\"}",
		"code impossible":             "      - {name: a, url: \"https://exemple.com/\", expect: 42}",
		"délai trop long":             "      - {name: a, url: \"https://exemple.com/\", timeout: 5m}",
	} {
		if _, err := manifeste.Analyser([]byte(strings.ReplaceAll(manifesteSmoke, "@CHECKS@", checks))); err == nil {
			t.Fatalf("%s : accepté", nom)
		}
	}
	s := smoke(t, "", "      - {name: a, url: \"https://exemple.com/\"}")
	if s.Checks[0].Expect != 200 || s.Checks[0].Delai() != 10*time.Second || s.Delai() != time.Second {
		t.Fatalf("valeurs par défaut : %+v", s.Checks[0])
	}
}
