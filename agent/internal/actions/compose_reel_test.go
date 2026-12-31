package actions

// Essai RÉEL (Docker requis) : KANTAMA_DOCKER=1 go test ./internal/actions/ -run Reel -v
//
// Reproduit la structure de la production KALOUM-SHOP (un dossier, deux fichiers compose : base + override de
// production) dans un dossier temporaire « kantama-essai-<KANTAMA_ESSAI>-pile », lancé à la main comme là-bas
// (`docker compose -f base -f prod up -d`), puis piloté par l'agent. Ne touche à aucun autre conteneur.

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

type inspectionPile struct {
	ID     string `json:"Id"`
	Config struct {
		Env    []string          `json:"Env"`
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	HostConfig struct {
		PortBindings map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string `json:"HostPort"`
		} `json:"PortBindings"`
	} `json:"HostConfig"`
}

func TestComposePlusieursFichiersReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai réel : KANTAMA_DOCKER=1")
	}
	suffixe := os.Getenv("KANTAMA_ESSAI")
	if suffixe == "" {
		suffixe = "go"
	}
	racine := t.TempDir()
	projetDir := filepath.Join(racine, "kantama-essai-"+suffixe+"-pile") // le nom du dossier donne le nom du projet
	kantamaDir := filepath.Join(racine, "kantama")                       // kantama.yaml ailleurs, comme sur un serveur
	for _, d := range []string{projetDir, kantamaDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	projet := manifeste.NomProjetCompose(projetDir)
	if projet != "kantama-essai-"+suffixe+"-pile" {
		t.Fatalf("nom de projet déduit : %q", projet)
	}
	if out := docker(t, "ps", "-aq", "--filter", "label=com.docker.compose.project="+projet); strings.TrimSpace(out) != "" {
		t.Fatalf("le projet %s existe déjà : essai annulé pour ne pas y toucher", projet)
	}
	port := os.Getenv("KANTAMA_PORT_PILE")
	if port == "" {
		port = "18473"
	}
	base := filepath.Join(projetDir, "docker-compose.yml")
	prod := filepath.Join(projetDir, "docker-compose.prod.yml")
	variables := filepath.Join(kantamaDir, "variables", "production", "outil.env")
	if err := os.MkdirAll(filepath.Dir(variables), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(variables, []byte("DEPUIS_KANTAMA=1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Base : l'image et la commande. Override : une variable, un port et le fichier de variables, SEULEMENT là.
	ecrire := func(f, texte string) {
		if err := os.WriteFile(f, []byte(texte), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ecrire(base, fmt.Sprintf("services:\n  outil:\n    image: %s\n    command: [sleep, \"86400\"]\n    environment:\n      DE_LA_BASE: \"1\"\n", ImageArret))
	ecrire(prod, fmt.Sprintf("services:\n  outil:\n    environment:\n      SEULEMENT_OVERRIDE: prod\n    ports: [\"127.0.0.1:%s:8080\"]\n    env_file: [%q]\n", port, filepath.ToSlash(variables)))

	// Lancé à la main, depuis un autre dossier, comme sur le serveur.
	main := exec.Command("docker", "compose", "-f", base, "-f", prod, "up", "-d", "--quiet-pull")
	main.Dir = racine
	if out, err := main.CombinedOutput(); err != nil {
		t.Fatalf("up : %v\n%s", err, out)
	}
	t.Cleanup(func() {
		_ = exec.Command("docker", "compose", "-p", projet, "-f", base, "-f", prod, "down", "-t", "0", "--remove-orphans").Run()
		if out, _ := exec.Command("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project="+projet).Output(); strings.TrimSpace(string(out)) != "" {
			t.Errorf("conteneurs d'essai restants : %s", out)
		}
	})

	inspecter := func() inspectionPile {
		t.Helper()
		ids := strings.Fields(docker(t, "ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project="+projet, "--filter", "label=com.docker.compose.service=outil"))
		if len(ids) != 1 {
			t.Fatalf("un seul conteneur attendu pour outil dans %s : %v", projet, ids)
		}
		var l []inspectionPile
		if err := json.Unmarshal([]byte(docker(t, "inspect", ids[0])), &l); err != nil || len(l) != 1 {
			t.Fatalf("inspect : %v", err)
		}
		return l[0]
	}
	complet := func(quand string, c inspectionPile, variablesKantama bool) {
		t.Helper()
		env := strings.Join(c.Config.Env, " ")
		if !strings.Contains(env, "DE_LA_BASE=1") || !strings.Contains(env, "SEULEMENT_OVERRIDE=prod") {
			t.Fatalf("%s : configuration incomplète, env %q", quand, c.Config.Env)
		}
		if variablesKantama && !strings.Contains(env, "DEPUIS_KANTAMA=2") {
			t.Fatalf("%s : fichier de variables non relu : %q", quand, c.Config.Env)
		}
		b := c.HostConfig.PortBindings["8080/tcp"]
		if len(b) != 1 || b[0].HostPort != port || b[0].HostIP != "127.0.0.1" {
			t.Fatalf("%s : port de l'override perdu : %+v", quand, c.HostConfig.PortBindings)
		}
		if c.Config.Labels["com.docker.compose.project"] != projet {
			t.Fatalf("%s : projet %q, attendu %q", quand, c.Config.Labels["com.docker.compose.project"], projet)
		}
		if cf := c.Config.Labels["com.docker.compose.project.config_files"]; !strings.Contains(cf, "docker-compose.yml") || !strings.Contains(cf, "docker-compose.prod.yml") {
			t.Fatalf("%s : config_files %q", quand, cf)
		}
		t.Logf("%s : projet=%s, conteneur=%s, SEULEMENT_OVERRIDE=prod, port 127.0.0.1:%s→8080, config_files=%s", quand, projet, c.ID[:12], port,
			c.Config.Labels["com.docker.compose.project.config_files"])
	}
	avant := inspecter()
	complet("lancé à la main", avant, false)

	yaml := fmt.Sprintf("version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nservices:\n  - {name: outil, kind: compose, compose: [%q, %q]}\n",
		filepath.ToSlash(base), filepath.ToSlash(prod))
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	x := &Executant{Manifeste: m, Base: kantamaDir, Cmd: Systeme{}, Grace: 3 * time.Second,
		FichierVariables: func(env, service string) string { return variables }}

	// core.service.restart : même conteneur, configuration complète, même projet.
	s := &sortieReelle{}
	b, err := x.Redemarrer(context.Background(), "production", "outil", "ord-reel-pile-restart", s.rapport)
	if err != nil || b.Code == nil || *b.Code != 0 {
		t.Fatalf("restart : %v %q", err, s.de(EtapeErreur))
	}
	t.Logf("$ %s", Afficher(b.Commande))
	apres := inspecter()
	if apres.ID != avant.ID {
		t.Fatalf("restart a remplacé le conteneur (%s → %s)", avant.ID[:12], apres.ID[:12])
	}
	complet("après restart", apres, false)

	// core.secrets.apply : up --no-deps --force-recreate, nouveau conteneur, configuration complète, même projet.
	if err := os.WriteFile(variables, []byte("DEPUIS_KANTAMA=2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	s = &sortieReelle{}
	b, reference, err := x.Recreer(context.Background(), "production", "outil", "ord-reel-pile-recreer", s.rapport)
	if err != nil || !reference || b.Code == nil || *b.Code != 0 {
		t.Fatalf("recreate : référence=%v err=%v %q", reference, err, s.de(EtapeErreur))
	}
	t.Logf("$ %s", Afficher(b.Commande))
	recree := inspecter()
	if recree.ID == avant.ID {
		t.Fatal("le conteneur n'a pas été recréé")
	}
	complet("après up --no-deps --force-recreate", recree, true)

	// Exec (actions métier) dans le même conteneur.
	f, _ := x.fichiersCompose(m.ServiceNomme("outil"), "")
	id, err := x.conteneurCompose(f, "outil")(context.Background())
	if err != nil || !strings.HasPrefix(recree.ID, id) {
		t.Fatalf("ps -q : %q %v", id, err)
	}
}
