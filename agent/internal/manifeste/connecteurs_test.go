package manifeste

import (
	"strings"
	"testing"
)

const baseConn = `version: 1
project: {name: essai}
environments: [production, preproduction]
`

func TestConnecteursValides(t *testing.T) {
	m, err := Analyser([]byte(baseConn + `connectors:
  - {name: front, provider: vercel, token: VERCEL_TOKEN, project: prj_abc, team: team_x, costs: api}
  - {name: dns, provider: cloudflare, token: CF_TOKEN, env: preproduction, zones: [exemple.com]}
  - {name: base, provider: supabase, token: SB, project: abcdefghijklmnopqrst}
  - {name: mobile, provider: eas, token: EXPO_TOKEN, app: 0f6c1d2e-8b7a-45e1-9c3d-2a1b0c9d8e7f}
  - {name: depot, provider: github, token: GH, repo: vous/projet, workflows: [deploy.yml], costs: "org:vous"}
`))
	if err != nil {
		t.Fatal(err)
	}
	if m.ConnecteurNomme("front").Env != "production" || m.ConnecteurNomme("dns").Env != "preproduction" {
		t.Fatal("environnement par défaut")
	}
	c := m.Catalogue()
	for _, id := range []string{"core.vercel.redeploy", "core.vercel.promote", "core.cloudflare.purge", "core.github.rerun", "core.github.dispatch", "core.secrets.apply"} {
		if c[id] == nil {
			t.Fatalf("%s absente", id)
		}
	}
	for _, id := range []string{"core.supabase", "core.eas"} {
		for k := range c {
			if strings.HasPrefix(k, id) {
				t.Fatalf("%s : lecture seule à ce lot", k)
			}
		}
	}
	if c["core.vercel.promote"].NiveauEn("production") != Double || c["core.cloudflare.purge"].NiveauEn("preproduction") != Single ||
		c["core.github.rerun"].NiveauEn("production") != Double || c["core.github.rerun"].NiveauEn("preproduction") != Single || c["core.github.dispatch"].NiveauEn("production") != Double {
		t.Fatal("niveaux de signature")
	}
	if !c["core.cloudflare.purge"].DisponibleEn("preproduction") || c["core.cloudflare.purge"].DisponibleEn("production") {
		t.Fatal("la purge ne se signe que dans l'environnement du connecteur")
	}
	secrets := c["core.secrets.apply"].Params[0].Choices
	if strings.Join(secrets, ",") != "front,dns,base,mobile,depot" {
		t.Fatalf("cibles des variables : %v (un projet sans service a quand même ses jetons)", secrets)
	}
	d := c["core.github.dispatch"]
	if _, err := d.ValiderParams(map[string]any{"connector": "depot", "workflow": "deploy.yml", "ref": "main"}); err != nil {
		t.Fatal(err)
	}
	for _, ref := range []string{"-x", "a..b", "main.lock", "x/"} {
		if _, err := d.ValiderParams(map[string]any{"connector": "depot", "workflow": "deploy.yml", "ref": ref}); err == nil {
			t.Fatalf("ref %q acceptée", ref)
		}
	}
	p := c["core.vercel.promote"]
	if _, err := p.ValiderParams(map[string]any{"connector": "front", "deployment": "dpl_../x"}); err == nil {
		t.Fatal("identifiant de déploiement")
	}
	if _, err := c["core.cloudflare.purge"].ValiderParams(map[string]any{"connector": "front", "zone": "exemple.com"}); err == nil {
		t.Fatal("connecteur d'un autre fournisseur")
	}
}

func TestConnecteursRefuses(t *testing.T) {
	cas := map[string]string{
		"fournisseur inconnu": `{name: x, provider: railway, token: T, project: p}`,
		"URL arbitraire":      `{name: x, provider: vercel, token: T, project: p, url: "https://evil.example"}`,
		"jeton en clair":      `{name: x, provider: vercel, token: "vcp_abc-123", project: p}`,
		"préfixe réservé":     `{name: x, provider: vercel, token: KANTAMA_T, project: p}`,
		"champ d'un autre":    `{name: x, provider: vercel, token: T, project: p, repo: a/b}`,
		"ref supabase":        `{name: x, provider: supabase, token: T, project: Abc}`,
		"app eas":             `{name: x, provider: eas, token: T, app: "mon-app"}`,
		"dépôt":               `{name: x, provider: github, token: T, repo: "a/../b"}`,
		"workflow":            `{name: x, provider: github, token: T, repo: a/b, workflows: ["../x.yml"]}`,
		"coûts github":        `{name: x, provider: github, token: T, repo: a/b, costs: api}`,
		"coûts cloudflare":    `{name: x, provider: cloudflare, token: T, costs: api}`,
		"zone":                `{name: x, provider: cloudflare, token: T, zones: ["http://a"]}`,
		"environnement":       `{name: x, provider: github, token: T, repo: a/b, env: staging}`,
		"nom":                 `{name: X, provider: github, token: T, repo: a/b}`,
	}
	for nom, c := range cas {
		if _, err := Analyser([]byte(baseConn + "connectors:\n  - " + c + "\n")); err == nil {
			t.Errorf("%s : accepté", nom)
		}
	}
	if _, err := Analyser([]byte(baseConn + "services:\n  - {name: web, kind: compose, compose: c.yml}\nconnectors:\n  - {name: web, provider: github, token: T, repo: a/b}\n")); err == nil {
		t.Error("un connecteur ne peut pas porter le nom d'un service")
	}
	if _, err := Analyser([]byte(baseConn + "connectors:\n  - {name: a, provider: github, token: T, repo: a/b}\n  - {name: a, provider: github, token: T, repo: a/c}\n")); err == nil {
		t.Error("doublon accepté")
	}
}
