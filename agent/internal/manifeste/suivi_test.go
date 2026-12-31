package manifeste

import (
	"bytes"
	"errors"
	"net"
	"slices"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

// Lot N2 : la pile de suivi de KALOUM-SHOP telle qu'elle se déclarera (adresses du réseau Docker, jamais publiques).
const manifesteSuivi = `version: 1
project: {name: kaloum-shop}
environments: [production]
services:
  - {name: api_core, kind: compose, compose: /opt/kaloum-shop/docker-compose.yml}
observability:
  - name: prometheus
    kind: prometheus
    url: http://suivi_prometheus:9090
    queries:
      - {id: erreurs_5xx, label: Erreurs 5xx, promql: 'sum(rate(nginx_http_requests_total{status=~"5.."}[5m]))', unit: r/s, warn: 0.5, critical: 2}
      - {id: disponibilite, label: Cibles en ligne, promql: 'avg(up)', unit: "", warn: 1, critical: 0.5, below: true}
  - {name: loki, kind: loki, url: http://suivi_loki:3100, streams: ['{compose_project="kaloum-shop"}']}
  - {name: glitchtip, kind: glitchtip, url: http://suivi_glitchtip:8000, token: GLITCHTIP_TOKEN, organization: kaloum-shop}
  - {name: kuma, kind: uptime_kuma, url: http://127.0.0.1:3001, status_page: kaloum-shop, every: 30s}
  - {name: umami, kind: umami, url: http://10.0.0.7:3000, token: UMAMI_TOKEN, website: 3f1c2b4a-0d1e-4f5a-9b8c-7d6e5f4a3b2c}
`

func TestSuiviDeclare(t *testing.T) {
	m, err := Analyser([]byte(manifesteSuivi))
	if err != nil {
		t.Fatal(err)
	}
	if len(m.Observability) != 5 || m.SourceSuiviNommee("kuma").Intervalle() != 30*time.Second || m.SourceSuiviNommee("prometheus").Intervalle() != time.Minute {
		t.Fatalf("sources : %+v", m.Observability)
	}
	if m.SourceSuiviNommee("loki").Intervalle() != 0 || m.SourceSuiviNommee("glitchtip").Env != "production" {
		t.Fatal("Loki ne se lit qu'à la demande ; env par défaut : le premier")
	}
	// Une source qui a un jeton est une cible de variables (core.secrets.apply), comme un connecteur ; les autres non.
	cibles := m.Catalogue()["core.secrets.apply"].Params[0].Choices
	if !slices.Contains(cibles, "glitchtip") || !slices.Contains(cibles, "umami") || slices.Contains(cibles, "prometheus") {
		t.Fatalf("cibles : %v", cibles)
	}
}

func TestSuiviRefus(t *testing.T) {
	r := func(ancien, nouveau string) string { return strings.Replace(manifesteSuivi, ancien, nouveau, 1) }
	for nom, c := range map[string]struct{ yaml, contient string }{
		"adresse publique":        {r("http://10.0.0.7:3000", "http://8.8.8.8:3000"), "n'est pas une adresse locale"},
		"nom de domaine":          {r("http://suivi_loki:3100", "http://loki.exemple.com:3100"), "n'est pas une adresse locale"},
		"identifiants dans l'url": {r("http://suivi_loki:3100", "http://admin:mdp@suivi_loki:3100"), "sans identifiants"},
		"schéma":                  {r("http://suivi_loki:3100", "file:///etc/passwd"), "url http(s)"},
		"jeton manquant":          {r(", token: UMAMI_TOKEN", ""), "exige un jeton"},
		"valeur au lieu du nom":   {r("token: UMAMI_TOKEN", "token: \"abc def\""), "NOM d'une variable"},
		"genre inconnu":           {r("kind: uptime_kuma", "kind: datadog"), "kind \"datadog\" inconnu"},
		"champ d'un autre genre":  {r("status_page: kaloum-shop", "status_page: kaloum-shop, website: 3f1c2b4a-0d1e-4f5a-9b8c-7d6e5f4a3b2c"), "website ne s'applique pas"},
		"nom pris par un service": {r("name: loki", "name: api_core"), "déjà pris"},
		"sélecteur Loki":          {r(`streams: ['{compose_project="kaloum-shop"}']`, `streams: ['{a="b"} | line_format "x"']`), "sélecteur"},
		"sans requête":            {r("    queries:\n", "    queries: []\n    x_queries:\n"), "field x_queries not found"},
		"seuils inversés":         {r("warn: 0.5, critical: 2", "warn: 3, critical: 2"), "critical doit être au-delà"},
		"intervalle":              {r("every: 30s", "every: 5s"), "every"},
		"page de statut":          {r("status_page: kaloum-shop", "status_page: ../admin"), "status_page"},
		"clé inconnue":            {r("status_page: kaloum-shop", "status_page: kaloum-shop, query: x"), "field query not found"},
	} {
		_, err := Analyser([]byte(c.yaml))
		if !errors.Is(err, ErrManifeste) || !strings.Contains(err.Error(), c.contient) {
			t.Fatalf("%s : %v", nom, err)
		}
	}
}

func TestAdressesLocales(t *testing.T) {
	for _, h := range []string{"127.0.0.1", "::1", "10.1.2.3", "172.18.0.5", "192.168.1.9", "fd00::7", "localhost", "suivi_prometheus", "kuma-1"} {
		if !HoteLocal(h) {
			t.Fatalf("%s devrait être permis", h)
		}
	}
	for _, h := range []string{"", "8.8.8.8", "1.1.1.1", "2001:4860::8888", "exemple.com", "prometheus.internal", "100.64.0.1"} {
		if HoteLocal(h) {
			t.Fatalf("%s devrait être refusé", h)
		}
	}
	for f, ok := range map[string]bool{
		`{projet="kaloum-shop"}`: true, `{projet="kaloum-shop", level=~"warning|error|critical"}`: true, `{a="x\"|y"}`: true,
		`{a="b"} |= "x"`: false, `{a="b"} | json`: false, `{a="b"}{c="d"}`: false, `{a="b}`: false, `{a="b"} or {c="d"}`: false,
	} {
		if SelecteurLoki(f) != ok {
			t.Fatalf("sélecteur %s : %v attendu", f, ok)
		}
	}
	if AdresseLocale(net.ParseIP("93.184.216.34")) || !AdresseLocale(net.ParseIP("172.17.0.2")) {
		t.Fatal("revérification à la connexion")
	}
}

// Un agent d'avant ce lot décode kantama.yaml strictement : il REFUSE un manifeste qui déclare observability.
func TestAncienAgentRefuseLeBlocSuivi(t *testing.T) {
	type avant struct {
		Version      int       `yaml:"version"`
		Project      Projet    `yaml:"project"`
		Environments []string  `yaml:"environments"`
		Services     []Service `yaml:"services"`
	}
	dec := yaml.NewDecoder(bytes.NewReader([]byte(manifesteSuivi)))
	dec.KnownFields(true)
	var m avant
	if err := dec.Decode(&m); err == nil || !strings.Contains(err.Error(), "field observability not found") {
		t.Fatalf("un agent ancien aurait lu le bloc observability : %v", err)
	}
}
