package suivi

// Essai RÉEL (Docker) du lot N2 : une vraie pile Prometheus + node_exporter + Loki, lancée en local et jetée à la fin.
//
//	KANTAMA_DOCKER=1 go test ./internal/suivi/ -run PileReelle -v
//
// Prometheus scrute node_exporter sur un réseau Docker dédié ; l'agent ne lit que les requêtes déclarées, à l'adresse
// locale publiée (127.0.0.1). Une ligne contenant un secret est poussée dans Loki : la recherche de l'agent la rend masquée.

import (
	"bytes"
	"context"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

func docker(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s : %v\n%s", strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

func TestPileReelle(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai Docker réel : KANTAMA_DOCKER=1")
	}
	suffixe := os.Getenv("KANTAMA_ESSAI")
	if suffixe == "" {
		suffixe = "go"
	}
	reseau, prom, node, loki := "kantama-suivi-"+suffixe, "kantama-prom-"+suffixe, "kantama-node-"+suffixe, "kantama-loki-"+suffixe
	portProm, portLoki := "18541", "18542"
	for _, c := range []string{prom, node, loki} {
		if exec.Command("docker", "inspect", c).Run() == nil {
			t.Fatalf("le conteneur %s existe déjà : essai annulé pour ne pas y toucher", c)
		}
	}
	nettoyer := func() {
		for _, c := range []string{prom, node, loki} {
			_ = exec.Command("docker", "rm", "-f", c).Run()
		}
		_ = exec.Command("docker", "network", "rm", reseau).Run()
	}
	nettoyer()
	t.Cleanup(nettoyer)
	dir := t.TempDir()
	config := fmt.Sprintf("global: {scrape_interval: 2s, evaluation_interval: 2s}\nscrape_configs:\n  - job_name: node\n    static_configs: [{targets: ['%s:9100']}]\n  - job_name: prometheus\n    static_configs: [{targets: ['localhost:9090']}]\n", node)
	if err := os.WriteFile(filepath.Join(dir, "prometheus.yml"), []byte(config), 0o644); err != nil {
		t.Fatal(err)
	}
	docker(t, "network", "create", reseau)
	docker(t, "run", "-d", "--name", node, "--network", reseau, "prom/node-exporter:v1.8.2")
	docker(t, "run", "-d", "--name", prom, "--network", reseau, "-p", "127.0.0.1:"+portProm+":9090",
		"-v", filepath.ToSlash(dir)+":/config:ro", "prom/prometheus:v3.15.0", "--config.file=/config/prometheus.yml")
	docker(t, "run", "-d", "--name", loki, "--network", reseau, "-p", "127.0.0.1:"+portLoki+":3100", "grafana/loki:3.7.8", "-config.file=/etc/loki/local-config.yaml")

	m, err := manifeste.Analyser([]byte(`version: 1
project: {name: kaloum-shop}
environments: [production]
observability:
  - name: prometheus
    kind: prometheus
    url: http://127.0.0.1:` + portProm + `
    queries:
      - {id: node_up, label: node_exporter en ligne, promql: 'up{job="node"}', warn: 1, critical: 0.5, below: true}
      - {id: memoire, label: Mémoire disponible, promql: 'node_memory_MemAvailable_bytes', unit: o}
      - {id: cibles, label: Cibles, promql: 'count(up)'}
  - {name: loki, kind: loki, url: 'http://127.0.0.1:` + portLoki + `', streams: ['{job="essai-kantama"}']}
`))
	if err != nil {
		t.Fatal(err)
	}
	l := &Lecteur{Manifeste: m, Masquer: func(s string) string { return strings.ReplaceAll(s, "sk_live_reel123456", "••••") }}

	// Prometheus : attendre que node_exporter soit scruté (2 s), puis lire les trois requêtes déclarées.
	var qs []map[string]any
	limite := time.Now().Add(90 * time.Second)
	for {
		x := l.lire(context.Background(), m.SourceSuiviNommee("prometheus"))
		if x["ok"] == true {
			qs = x["prometheus"].(map[string]any)["queries"].([]map[string]any)
			v, _ := qs[0]["value"].(*float64)
			c, _ := qs[2]["value"].(*float64)
			if v != nil && *v == 1 && c != nil && *c == 2 {
				break
			}
		}
		if time.Now().After(limite) {
			t.Fatalf("Prometheus n'a pas scruté node_exporter à temps : %+v", x)
		}
		time.Sleep(time.Second)
	}
	if v := qs[1]["value"].(*float64); v == nil || *v <= 0 {
		t.Fatalf("mémoire disponible lue par node_exporter : %+v", qs[1])
	}
	if v := qs[2]["value"].(*float64); v == nil || *v != 2 {
		t.Fatalf("deux cibles (node, prometheus) : %+v", qs[2])
	}
	t.Logf("Prometheus réel : up{job=node}=1, mémoire disponible=%v o, cibles=%v", *qs[1]["value"].(*float64), *qs[2]["value"].(*float64))

	// Loki : attendre qu'il soit prêt, pousser deux lignes (dont un secret), les chercher par l'agent.
	limite = time.Now().Add(120 * time.Second)
	for {
		if x := l.lire(context.Background(), m.SourceSuiviNommee("loki")); x["ok"] == true {
			break
		}
		if time.Now().After(limite) {
			t.Fatal("Loki n'est pas prêt à temps")
		}
		time.Sleep(time.Second)
	}
	ns := time.Now().UnixNano()
	corps := fmt.Sprintf(`{"streams":[{"stream":{"job":"essai-kantama","container":"kaloum-shop-api_core-1"},"values":[["%d","démarrage du worker"],["%d","paiement refusé token=sk_live_reel123456"]]}]}`, ns-int64(time.Second), ns)
	var r map[string]any
	limite = time.Now().Add(60 * time.Second)
	for {
		rep, err := http.Post("http://127.0.0.1:"+portLoki+"/loki/api/v1/push", "application/json", bytes.NewReader([]byte(corps)))
		if err == nil {
			rep.Body.Close()
		}
		if err == nil && rep.StatusCode == 204 {
			r = l.Chercher(context.Background(), Demande{ID: "lki_reel", Source: "loki", Stream: 0, Text: "refusé", Limit: 20})
			if r["error"] == nil && len(r["lines"].([]any)) == 1 {
				break
			}
		}
		if time.Now().After(limite) {
			t.Fatalf("recherche Loki : %+v (%v)", r, err)
		}
		time.Sleep(2 * time.Second)
	}
	ligne := r["lines"].([]any)[0].(map[string]any)
	if !strings.Contains(ligne["text"].(string), "••••") || strings.Contains(ligne["text"].(string), "sk_live") || !strings.Contains(ligne["labels"].(string), "job=essai-kantama") {
		t.Fatalf("ligne : %+v", ligne)
	}
	t.Logf("Loki réel : %q (%s)", ligne["text"], r["query"])
}
