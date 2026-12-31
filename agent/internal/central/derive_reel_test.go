package central

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/deploiement"
	"kantama/agent/internal/derive"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/observation"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
)

// Essai réel de la dérive (lot K), activé par KANTAMA_DOCKER=1 :
//
//	KANTAMA_DOCKER=1 go test ./internal/central/ -run Reel -v
//
// Un service « app » est déployé par un ordre (vrai Git, vrai build, vrai kamal-proxy) à côté d'un projet compose : la
// dérive ne voit RIEN après ce déploiement signé, ni après un redémarrage par la politique « restart » de Docker. Puis
// des gestes `docker` à la main : redémarrage d'un conteneur, conteneur de l'app remplacé par une autre image, service
// compose recréé avec une variable de plus → chaque écart part dans un avis signé, sans aucune valeur. Le redéploiement
// signé du même commit (« Reprendre l'état signé ») clôt les dérives de l'app ; l'acceptation clôt les autres.
func TestDeriveReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai Docker réel : KANTAMA_DOCKER=1 pour le lancer")
	}
	for _, outil := range []string{"git", "docker"} {
		if _, err := exec.LookPath(outil); err != nil {
			t.Skipf("%s absent", outil)
		}
	}
	ctx, annuler := context.WithTimeout(context.Background(), 10*time.Minute)
	defer annuler()
	alea := make([]byte, 3)
	_, _ = rand.Read(alea)
	suffixe := hex.EncodeToString(alea)
	if s := os.Getenv("KANTAMA_ESSAI"); s != "" {
		suffixe = s + "-" + suffixe
	}
	projet := "essai-drv-" + hex.EncodeToString(alea)
	projetCompose := "kantama-essai-" + suffixe + "-drv"
	proxy, reseau := "kantama-proxy-"+suffixe, "kantama-"+suffixe
	imageManuelle := "kantama-essai-manuel-" + suffixe + ":1"
	docker := func(args ...string) string {
		t.Helper()
		out, err := exec.Command("docker", args...).CombinedOutput()
		if err != nil {
			t.Fatalf("docker %v : %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}

	// Dépôt de l'app.
	depot := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		out, err := exec.Command("git", append([]string{"-C", depot, "-c", "user.name=Essai", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v : %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	_ = os.MkdirAll(filepath.Join(depot, "app", "www"), 0o755)
	_ = os.WriteFile(filepath.Join(depot, "app", "Dockerfile"), []byte("FROM busybox:1.37.0\nCOPY www /www\nCMD [\"httpd\", \"-f\", \"-p\", \"8080\", \"-h\", \"/www\"]\n"), 0o644)
	_ = os.WriteFile(filepath.Join(depot, "app", "www", "up"), []byte("ok\n"), 0o644)
	git("init", "--quiet", "--initial-branch", "main")
	git("add", ".")
	git("commit", "--quiet", "-m", "app")
	v1 := git("rev-parse", "HEAD")

	// Projet compose : un service (unless-stopped) et un service qui tombe une fois puis est relancé par Docker.
	base := t.TempDir()
	compose := filepath.Join(base, "compose.yml")
	ecrireCompose := func(env string) {
		contenu := fmt.Sprintf(`name: %s
services:
  outil:
    image: busybox:1.37.0
    command: [sleep, "86400"]
    restart: unless-stopped%s
  fragile:
    image: busybox:1.37.0
    command: [sh, -c, "if [ ! -f /tmp/deja ]; then touch /tmp/deja; sleep 3; exit 1; fi; sleep 86400"]
    restart: on-failure
`, projetCompose, env)
		if err := os.WriteFile(compose, []byte(contenu), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ecrireCompose("")
	t.Cleanup(func() {
		_ = exec.Command("docker", "compose", "-f", compose, "down", "-t", "0", "--remove-orphans").Run()
		nettoyerReel(projet, proxy, reseau)
		_ = exec.Command("docker", "image", "rm", "-f", imageManuelle).Run()
	})
	docker("compose", "-f", compose, "up", "-d", "--quiet-pull")
	yaml := fmt.Sprintf(`version: 1
project: {name: %s}
environments: [production]
services:
  - {name: outil, kind: compose, compose: compose.yml}
  - name: web
    kind: app
    deploy: {repo: %q, branch: main, context: app, port: 8080, health: /up, hosts: {production: [web.%s.kantama.test]}}
`, projet, filepath.ToSlash(depot), hex.EncodeToString(alea))
	_ = os.WriteFile(filepath.Join(base, "kantama.yaml"), []byte(yaml), 0o600)
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()
	dossier := t.TempDir()
	id, _ := identite.Creer(filepath.Join(dossier, "identite.pem"))
	mo := &deploiement.Moteur{Dossier: dossier, Manifeste: m, Cmd: deploiement.Systeme{Env: []string{"DOCKER_BUILDKIT=1"}}, PortHTTP: port, Proxy: proxy, ReseauDocker: reseau}
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Moteur: mo, Actions: &actions.Executant{Manifeste: m, Base: base, Cmd: actions.Systeme{}, EnLigne: mo.EnLigne}}
	s := &derive.Surveillant{Dossier: dossier, Manifeste: m, CheminManifeste: filepath.Join(base, "kantama.yaml"), Base: base, Docker: observation.Systeme{},
		Identite: id, Envoyer: boite.Poster, Confirmation: -1, Occupe: ex.Occupe}
	ex.Derive = s
	cat := m.Catalogue()
	n := 0
	executer := func(action string, valeurs map[string]string) Resultat {
		t.Helper()
		n++
		acc := &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: fmt.Sprintf("ord_essai_derive_%04d", n), Project: projet, Env: "production", Action: action}, Action: cat[action],
			Valeurs: valeurs, SHA256: "ab"}
		if err := ex.Reserver(acc); err != nil {
			t.Fatalf("%s refusé : %v", action, err)
		}
		ex.Lancer(acc)
		ex.Attendre()
		var r Resultat
		for _, msg := range boite.prendre() {
			if msg["type"] == "result" {
				o, _ := webauthn.Decoder64(msg["result"].(string))
				_ = json.Unmarshal(o, &r)
			}
		}
		if r.Status != "succeeded" {
			t.Fatalf("%s : %+v", action, r)
		}
		return r
	}
	avis := func() []derive.Avis {
		var l []derive.Avis
		for _, msg := range boite.prendre() {
			if msg["type"] == "notice" {
				o, _ := webauthn.Decoder64(msg["notice"].(string))
				if strings.Contains(string(o), "valeur-tres-secrete") {
					t.Fatalf("valeur de variable dans un avis : %s", o)
				}
				var a derive.Avis
				_ = json.Unmarshal(o, &a)
				l = append(l, a)
			}
		}
		return l
	}
	controles := func(l []derive.Ecart) string {
		var x []string
		for _, e := range l {
			x = append(x, e.Subject+":"+e.Check)
		}
		return strings.Join(x, " ")
	}
	nomConteneur := func(service string) string {
		return docker("ps", "-aq", "--filter", "label=com.docker.compose.project="+projetCompose, "--filter", "label=com.docker.compose.service="+service)
	}

	// 1. Référence initiale, puis déploiement SIGNÉ de l'app : aucune dérive.
	if l := s.Passer(ctx); len(l) != 0 {
		t.Fatalf("référence initiale : %s", controles(l))
	}
	executer("core.deploy", map[string]string{"service": "web", "commit": v1})
	app := mo.EnLigne("production", "web")
	if l := s.Passer(ctx); len(l) != 0 {
		t.Fatalf("après un déploiement signé : %s", controles(l))
	}
	// 2. Le service fragile tombe et Docker le relance (politique « restart ») : pas une dérive.
	fragile := nomConteneur("fragile")
	deadline := time.Now().Add(60 * time.Second)
	for docker("inspect", "--format", "{{.RestartCount}} {{.State.Running}}", fragile) != "1 true" {
		if time.Now().After(deadline) {
			t.Fatalf("le service fragile n'a pas été relancé par Docker : %s", docker("inspect", "--format", "{{json .State}} {{.RestartCount}}", fragile))
		}
		time.Sleep(500 * time.Millisecond)
	}
	if l := s.Passer(ctx); len(l) != 0 {
		t.Fatalf("après un redémarrage par la politique « restart » : %s", controles(l))
	}
	if len(avis()) != 0 {
		t.Fatal("avis sans dérive")
	}

	// 3. Gestes à la main : `docker restart` d'outil ; l'app relancée sous le même nom avec une autre image.
	docker("restart", "-t", "0", nomConteneur("outil"))
	docker("commit", app, imageManuelle)
	docker("rm", "-f", app)
	docker("run", "-d", "--name", app, "--network", reseau, "--restart", "unless-stopped", "--label", "kantama.projet="+projet, "--label", "kantama.env=production",
		"--label", "kantama.service=web", imageManuelle)
	ecarts := s.Passer(ctx)
	if controles(ecarts) != "app/production/web:container app/production/web:image compose/outil:restart" {
		t.Fatalf("après les gestes à la main : %s", controles(ecarts))
	}
	ouverts := avis()
	if len(ouverts) != 3 || ouverts[1].Expected["commit"] != v1 || ouverts[1].Actual["image_id"] == ouverts[1].Expected["image_id"] {
		t.Fatalf("avis : %+v", ouverts)
	}
	t.Logf("dérives constatées : %s", controles(ecarts))

	// 4. Service compose recréé avec une variable de plus (fichier compose modifié).
	ecrireCompose("\n    environment: {JETON: valeur-tres-secrete}")
	docker("compose", "-f", compose, "up", "-d", "outil")
	ecarts = s.Passer(ctx)
	if controles(ecarts) != "app/production/web:container app/production/web:image compose-file/compose.yml:content compose/outil:container compose/outil:env" {
		t.Fatalf("après la recréation : %s", controles(ecarts))
	}
	for _, a := range avis() {
		if a.Check == "env" && fmt.Sprint(a.Actual["added"]) != "[JETON]" {
			t.Fatalf("variable ajoutée : %+v", a.Actual)
		}
	}

	// 5. « Reprendre l'état signé » : redéploiement signé du même commit. Les dérives de l'app sont closes PAR CET ORDRE.
	r := executer("core.deploy", map[string]string{"service": "web", "commit": v1})
	ecarts = s.Passer(ctx)
	if controles(ecarts) != "compose-file/compose.yml:content compose/outil:container compose/outil:env" {
		t.Fatalf("après la reprise : %s", controles(ecarts))
	}
	closes := 0
	for _, a := range avis() {
		if a.Status == "resolved" {
			closes++
			if a.Subject != "app/production/web" || a.Resolution != "order" || a.OrderID != r.OrderID {
				t.Fatalf("fin de dérive : %+v", a)
			}
		}
	}
	if closes != 2 { // le conteneur et l'image de l'app
		t.Fatalf("%d dérive(s) close(s)", closes)
	}

	// 6. Accepter l'état observé (ce que fait core.drift.accept avant le reçu) : plus rien d'ouvert.
	var ids, obs []string
	for _, e := range ecarts {
		ids, obs = append(ids, e.ID), append(obs, e.Observed)
	}
	if err := s.Accepter(ctx, ids, obs, "ord_essai_accepte_01"); err != nil {
		t.Fatal(err)
	}
	if fin := s.Publier("ord_essai_accepte_01"); len(fin) != 3 {
		t.Fatalf("acceptation : %+v", fin)
	}
	if l := s.Passer(ctx); len(l) != 0 {
		t.Fatalf("après acceptation : %s", controles(l))
	}
	// Images : identifiant, date de construction et système de base lus sans réseau.
	for _, im := range s.Images() {
		if im.ImageID == "" || im.Created == "" || im.OS == nil || im.OS.ID != "busybox" && im.OS.PrettyName == "" {
			t.Logf("image %s : %+v (système de base %+v)", im.Subject, im, im.OS)
		}
	}
}
