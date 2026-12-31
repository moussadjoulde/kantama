package manifeste

import (
	"strings"
	"testing"
	"time"
)

// Le bloc source.watch de KALOUM-SHOP : le connecteur github déjà déclaré et la procédure « Mettre en production ».
const finWatch = `connectors:
  - {name: github, provider: github, token: GITHUB_TOKEN, repo: exemple-org/kaloum-shop}
procedures:
  - id: mise-en-production
    label: Mettre en production
    steps:
      - action: core.compose.deploy
`

func manifesteWatch(watch string) string {
	return strings.Replace(manifesteSource, "  after_deploy: [nginx.reload]\n", "  after_deploy: [nginx.reload]\n"+watch, 1) + finWatch
}

func TestWatchValide(t *testing.T) {
	m, err := Analyser([]byte(manifesteWatch("  watch: {github: github, procedure: mise-en-production}\n")))
	if err != nil {
		t.Fatal(err)
	}
	w := m.Source.Watch
	if w.Repo != "exemple-org/kaloum-shop" || w.Intervalle() != 2*time.Minute {
		t.Fatalf("valeurs par défaut : %+v %s", w, w.Intervalle())
	}
	m, err = Analyser([]byte(manifesteWatch("  watch: {github: github, repo: exemple-org/kaloum-shop, interval: 5m, procedure: mise-en-production}\n")))
	if err != nil || m.Source.Watch.Intervalle() != 5*time.Minute {
		t.Fatalf("intervalle déclaré : %v", err)
	}
	// Sans bloc watch : rien ne change (le suivi est facultatif).
	if m, err := Analyser([]byte(manifesteSource)); err != nil || m.Source.Watch != nil {
		t.Fatalf("sans watch : %v", err)
	}
}

func TestWatchRefus(t *testing.T) {
	for nom, w := range map[string]string{
		"connecteur inconnu":    "  watch: {github: autre, procedure: mise-en-production}\n",
		"autre dépôt":           "  watch: {github: github, repo: quelquun/autre, procedure: mise-en-production}\n",
		"intervalle trop court": "  watch: {github: github, interval: 10s, procedure: mise-en-production}\n",
		"intervalle illisible":  "  watch: {github: github, interval: souvent, procedure: mise-en-production}\n",
		"procédure inconnue":    "  watch: {github: github, procedure: inconnue}\n",
		"clé inconnue":          "  watch: {github: github, procedure: mise-en-production, auto: true}\n",
	} {
		if _, err := Analyser([]byte(manifesteWatch(w))); err == nil {
			t.Fatalf("%s : accepté", nom)
		}
	}
	// Une procédure sans core.compose.deploy ne peut pas porter le prochain déploiement.
	sansDeploy := strings.Replace(manifesteWatch("  watch: {github: github, procedure: mise-en-production}\n"),
		"      - action: core.compose.deploy\n", "      - action: nginx.reload\n", 1)
	if _, err := Analyser([]byte(sansDeploy)); err == nil || !strings.Contains(err.Error(), "core.compose.deploy") {
		t.Fatalf("procédure sans déploiement : %v", err)
	}
}
