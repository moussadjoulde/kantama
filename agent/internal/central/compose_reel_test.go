package central

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/confiance"
	"kantama/agent/internal/deploiement"
	"kantama/agent/internal/derive"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/observation"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/politique"
	"kantama/agent/internal/sondes"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

// Essai réel du déploiement compose, activé par KANTAMA_DOCKER=1 :
//
//	KANTAMA_DOCKER=1 go test ./internal/central/ -run ComposeReel -v
//
// Reproduit la production KALOUM-SHOP en local, jamais sur un vrai serveur : un dépôt « distant » nu, un clone de travail
// sur develop (son nom de dossier donne le projet compose), deux fichiers compose (base + override de production), un
// .env.prod non suivi avec une variable obligatoire `${VAR:?…}`, un service construit avec healthcheck, un nginx pour
// le geste après déploiement et un service qui ne doit jamais être touché. Le projet est lancé à la main comme là-bas,
// puis les ordres SIGNÉS (passkey simulée, vérification complète) passent par Traiter, le code de la connexion.
func TestComposeReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai Docker réel : KANTAMA_DOCKER=1 pour le lancer")
	}
	for _, outil := range []string{"git", "docker"} {
		if _, err := exec.LookPath(outil); err != nil {
			t.Skipf("%s absent", outil)
		}
	}
	ctx, annuler := context.WithTimeout(context.Background(), 15*time.Minute)
	defer annuler()
	alea := make([]byte, 3)
	_, _ = rand.Read(alea)
	suffixe := hex.EncodeToString(alea)
	if s := os.Getenv("KANTAMA_ESSAI"); s != "" {
		suffixe = s + "-" + suffixe
	}
	racine := t.TempDir()
	projetCompose := "kantama-essai-" + suffixe + "-pile"
	distant, travail, poste := filepath.Join(racine, "distant.git"), filepath.Join(racine, projetCompose), filepath.Join(racine, "poste")
	imageAPI := projetCompose + "-api:local"
	projetKantama := "essai-cmp-" + hex.EncodeToString(alea) // aucun autre conteneur de la machine ne porte ce projet
	docker := func(args ...string) string {
		t.Helper()
		out, err := exec.Command("docker", args...).CombinedOutput()
		if err != nil {
			t.Fatalf("docker %v : %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git := func(dir string, args ...string) string {
		t.Helper()
		out, err := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=Essai", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v : %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	ecrire := func(dir, nom, texte string) {
		t.Helper()
		p := filepath.Join(dir, filepath.FromSlash(nom))
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(texte), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if out := docker("ps", "-aq", "--filter", "label=com.docker.compose.project="+projetCompose); out != "" {
		t.Fatalf("le projet %s existe déjà : essai annulé pour ne pas y toucher", projetCompose)
	}

	// ── Le dépôt et la production lancée « à la main » ──
	git(racine, "init", "--quiet", "--bare", "--initial-branch", "develop", distant)
	git(racine, "clone", "--quiet", distant, travail)
	git(travail, "checkout", "--quiet", "-b", "develop")
	ecrire(travail, ".gitignore", ".env.prod\n")
	ecrire(travail, "docker-compose.yml", fmt.Sprintf(`services:
  api:
    build: ./api
    image: %s
    environment:
      SECRET_PROD: ${SECRET_PROD:?SECRET_PROD manquante (.env.prod)}
    healthcheck:
      test: ["CMD", "sh", "-c", "test ! -f /tmp/malade"]
      interval: 1s
      timeout: 2s
      retries: 2
  nginx:
    image: nginx:1.27-alpine
  autre:
    image: busybox:1.37.0
    command: [sleep, "86400"]
`, imageAPI))
	ecrire(travail, "docker-compose.prod.yml", "services:\n  api:\n    environment:\n      DEPUIS_OVERRIDE: prod\n")
	ecrire(travail, "api/Dockerfile", "FROM busybox:1.37.0\nCOPY version /version\nCMD [\"sleep\", \"86400\"]\n")
	ecrire(travail, "api/version", "v1\n")
	git(travail, "add", ".")
	git(travail, "commit", "--quiet", "-m", "v1 : première version")
	v1 := git(travail, "rev-parse", "HEAD")
	git(travail, "push", "--quiet", "-u", "origin", "develop")
	ecrire(travail, ".env.prod", "SECRET_PROD=valeur-de-production\n")
	base, prod, envProd := filepath.Join(travail, "docker-compose.yml"), filepath.Join(travail, "docker-compose.prod.yml"), filepath.Join(travail, ".env.prod")
	t.Cleanup(func() {
		_ = exec.Command("docker", "compose", "-p", projetCompose, "--env-file", envProd, "-f", base, "-f", prod, "down", "-t", "0", "--remove-orphans").Run()
		_ = exec.Command("docker", "image", "rm", "-f", imageAPI).Run()
		if out, _ := exec.Command("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project="+projetCompose).Output(); strings.TrimSpace(string(out)) != "" {
			t.Errorf("conteneurs d'essai restants : %s", out)
		}
	})
	main := exec.Command("docker", "compose", "--env-file", ".env.prod", "-f", "docker-compose.yml", "-f", "docker-compose.prod.yml", "up", "-d", "--build", "--quiet-pull")
	main.Dir = travail
	if out, err := main.CombinedOutput(); err != nil {
		t.Fatalf("lancement à la main : %v\n%s", err, out)
	}
	conteneur := func(service string) string {
		return docker("ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project="+projetCompose, "--filter", "label=com.docker.compose.service="+service)
	}
	attendreSante := func(service, etat string) {
		t.Helper()
		fin := time.Now().Add(60 * time.Second)
		for docker("inspect", "--format", "{{.State.Health.Status}}", conteneur(service)) != etat {
			if time.Now().After(fin) {
				t.Fatalf("%s n'est pas %s", service, etat)
			}
			time.Sleep(300 * time.Millisecond)
		}
	}
	attendreSante("api", "healthy")
	idNginx, idAutre := conteneur("nginx"), conteneur("autre")

	// ── L'agent ──
	kantama := filepath.Join(racine, "kantama")
	_ = os.MkdirAll(kantama, 0o700)
	pile := fmt.Sprintf("compose: [%q, %q]\n    env_file: %q", filepath.ToSlash(base), filepath.ToSlash(prod), filepath.ToSlash(envProd))
	yaml := fmt.Sprintf(`version: 1
project: {name: %s}
environments: [production]
source: {path: %q, branch: develop, after_deploy: [nginx.reload], health_timeout: 90s}
services:
  - name: api
    kind: compose
    %s
    build: true
    health: {docker: true}
  - name: nginx
    kind: compose
    %s
  - name: autre
    kind: compose
    %s
actions:
  - id: nginx.reload
    label: Recharger nginx
    level: single
    run: {service: nginx, command: [nginx, -s, reload]}
`, projetKantama, filepath.ToSlash(travail), pile, pile, pile)
	cheminManifeste := filepath.Join(kantama, "kantama.yaml")
	ecrire(kantama, "kantama.yaml", yaml)
	m, err := manifeste.Charger(cheminManifeste)
	if err != nil {
		t.Fatal(err)
	}
	dossier := filepath.Join(kantama, "etat")
	_ = os.MkdirAll(dossier, 0o700)
	id, _ := identite.Creer(filepath.Join(dossier, "agent.pem"))
	l, _ := confiance.Charger(filepath.Join(dossier, FichierConfiance))
	pc := webauthntest.NouveauES256("PC")
	if err := l.Ajouter(pc.Cle); err != nil {
		t.Fatal(err)
	}
	regles := politique.Charger(dossier)
	v := ordre.Nouveau(ordre.Options{Agent: id.Empreinte(), Manifeste: m, Confiance: l, Politique: polWA, Demarrage: time.Now().Add(-time.Minute),
		Registre: ordre.NouveauRegistre(dossier), Regles: regles})
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Confiance: l, Envs: m.Environments, Politique: regles, Catalogue: m.Catalogue(),
		Actions: &actions.Executant{Manifeste: m, Base: kantama, Cmd: actions.Systeme{}}}
	ex.Pile = &deploiement.Pile{Manifeste: m, Base: kantama, Dossier: dossier,
		Cmd: deploiement.Systeme{Env: []string{"GIT_TERMINAL_PROMPT=0", "DOCKER_BUILDKIT=1", "BUILDKIT_PROGRESS=plain", "COMPOSE_ANSI=never"}}, Geste: ex.GesteDeclare(m.Catalogue())}
	surveillant := &derive.Surveillant{Dossier: dossier, Manifeste: m, CheminManifeste: cheminManifeste, Base: kantama, Docker: observation.Systeme{},
		Identite: id, Envoyer: boite.Poster, Confirmation: -1, Occupe: ex.Occupe}
	ex.Derive = surveillant
	o := OptionsConnexion{Identite: id, Verifieur: v, Reserver: ex.Reserver, Liberer: ex.Liberer}
	n := 0
	signerParams := func(action string, params map[string]any) (Recu, Resultat) {
		t.Helper()
		n++
		maintenant := time.Now()
		ord, _ := json.Marshal(map[string]any{"v": 1, "id": fmt.Sprintf("ord_essai_compose_%04d", n), "agent": id.Empreinte(), "project": projetKantama,
			"env": "production", "action": action, "params": params,
			"issued_at": maintenant.Unix(), "expires_at": maintenant.Unix() + 120, "nonce": webauthn.Encoder64([]byte(fmt.Sprintf("nonce-essai-%06d", n)))})
		r, acc := o.Traiter(enveloppePol(ord, pc), "")
		var res Resultat
		if acc != nil {
			ex.Lancer(acc)
			ex.Attendre()
		}
		for _, msg := range boite.prendre() {
			if msg["type"] == "result" {
				b, _ := webauthn.Decoder64(msg["result"].(string))
				_ = json.Unmarshal(b, &res)
			}
			if msg["type"] == "execution" && testing.Verbose() {
				t.Logf("  %s | %s", msg["step"], msg["line"])
			}
		}
		return r, res
	}
	signer := func(action, commit, services string) (Recu, Resultat) {
		t.Helper()
		return signerParams(action, map[string]any{"commit": commit, "services": services, "after_deploy": "nginx.reload"})
	}
	controles := func(l []derive.Ecart) string {
		var x []string
		for _, e := range l {
			x = append(x, e.Subject+":"+e.Check)
		}
		return strings.Join(x, " ")
	}
	enService := func(service string, cmd ...string) string {
		return docker(append([]string{"compose", "--env-file", envProd, "-f", base, "-f", prod, "exec", "-T", service}, cmd...)...)
	}

	// 1. Référence de la dérive : la production telle qu'elle tourne.
	if l := surveillant.Passer(ctx); len(l) != 0 {
		t.Fatalf("référence initiale : %s", controles(l))
	}
	sonde := sondes.Cibles(m, kantama, nil, 0, 0)
	if len(sonde) != 1 || sonde[0].Cle != "docker/api" {
		t.Fatalf("sondes : %+v", sonde)
	}
	if mes := sondes.Sonder(ctx, sonde[0], 0); !mes.OK {
		t.Fatalf("sonde santé Docker avant tout : %+v", mes)
	}

	// 2. v2 poussée depuis un poste ; le fetch de l'agent la propose.
	git(racine, "clone", "--quiet", "--branch", "develop", distant, poste)
	ecrire(poste, "api/version", "v2\n")
	git(poste, "commit", "--quiet", "-am", "v2 : nouvelle version de l'API")
	v2 := git(poste, "rev-parse", "HEAD")
	git(poste, "push", "--quiet", "origin", "develop")
	etat := ex.Pile.Etat(ctx, true)
	if len(etat.Commits) < 2 || etat.Commits[0].SHA != v2 || etat.Head.SHA != v1 || etat.Modified != 0 || !etat.OnBranch {
		t.Fatalf("commits proposés : %+v", etat)
	}
	t.Logf("commits proposés : %s (%s), %s", etat.Commits[0].SHA[:12], etat.Commits[0].Sujet, etat.Commits[1].SHA[:12])
	idAPI := conteneur("api")

	// 3. Déploiement SIGNÉ de v2 : reconstruit, sain, nginx rechargé, variables de l'override et de .env.prod présentes.
	debut := time.Now()
	recu, res := signer(manifeste.ActionComposeDeploy, v2, "api")
	if recu.Status != "accepted" || res.Status != "succeeded" || res.Compose == nil || res.Compose.Phase != deploiement.PhaseTermine {
		t.Fatalf("déploiement de v2 : reçu %+v, résultat %+v", recu, res)
	}
	t.Logf("v2 déployé en %s : %+v", time.Since(debut).Round(time.Second), *res.Compose)
	if git(travail, "rev-parse", "HEAD") != v2 || git(travail, "symbolic-ref", "HEAD") != "refs/heads/develop" {
		t.Fatal("l'arbre n'est pas sur v2, branche develop")
	}
	if conteneur("api") == idAPI || enService("api", "cat", "/version") != "v2" {
		t.Fatal("api n'a pas été reconstruit sur v2")
	}
	env := enService("api", "env")
	if !strings.Contains(env, "SECRET_PROD=valeur-de-production") || !strings.Contains(env, "DEPUIS_OVERRIDE=prod") {
		t.Fatalf("variables de .env.prod ou de l'override absentes : %s", env)
	}
	if !res.Compose.Health[0].Healthy || len(res.Compose.After) != 1 || res.Compose.After[0].Status != "succeeded" {
		t.Fatalf("santé et geste : %+v", res.Compose)
	}
	if logs, _ := exec.Command("docker", "logs", idNginx).CombinedOutput(); !strings.Contains(string(logs), "SIGHUP") {
		t.Fatalf("nginx n'a pas été rechargé :\n%s", logs)
	}
	if conteneur("nginx") != idNginx || conteneur("autre") != idAutre {
		t.Fatal("un service hors de la liste signée a été touché")
	}
	if strings.Contains(string(enJSON(res)), "valeur-de-production") {
		t.Fatal("une valeur de .env.prod dans le résultat signé")
	}
	// Aucune fausse dérive après le déploiement signé.
	if l := surveillant.Passer(ctx); len(l) != 0 {
		t.Fatalf("dérive après un déploiement signé : %s", controles(l))
	}

	// 4. Arbre modifié à la main : refus, rien d'écrasé.
	ecrire(travail, "api/version", "modifié sur le serveur\n")
	recu, res = signer(manifeste.ActionComposeDeploy, v2, "api")
	if res.Status != "failed" || !strings.Contains(res.Reason, "arbre modifié") || res.Compose.Touche() {
		t.Fatalf("arbre modifié : %+v", res)
	}
	if data, _ := os.ReadFile(filepath.Join(travail, "api", "version")); string(data) != "modifié sur le serveur\n" {
		t.Fatal("modification locale écrasée")
	}
	git(travail, "checkout", "--quiet", "--", "api/version")
	t.Logf("arbre modifié : %s", res.Reason)

	// 5. Commit hors de la branche (présent dans le clone) : refus.
	git(poste, "checkout", "--quiet", "-b", "essai")
	ecrire(poste, "api/version", "essai\n")
	git(poste, "commit", "--quiet", "-am", "branche d'essai")
	essai := git(poste, "rev-parse", "HEAD")
	git(poste, "push", "--quiet", "origin", "essai")
	git(travail, "fetch", "--quiet", "origin", "essai")
	_, res = signer(manifeste.ActionComposeDeploy, essai, "api")
	if res.Status != "failed" || !strings.Contains(res.Reason, "n'est pas sur origin/develop") || git(travail, "rev-parse", "HEAD") != v2 {
		t.Fatalf("commit hors branche : %+v", res)
	}
	t.Logf("hors branche : %s", res.Reason)

	// 6. Gel de production : le déploiement est refusé par la politique ; le retour arrière (secours) passe.
	if r, _ := signerParams(politique.ActionGeler, map[string]any{"until": time.Now().Add(time.Hour).Unix(), "reason": "Essai de gel"}); r.Status != "accepted" {
		t.Fatalf("gel signé : %+v", r)
	}
	recu, _ = signer(manifeste.ActionComposeDeploy, v2, "api")
	if recu.Status != "refused" || !strings.Contains(recu.Reason, "gel") {
		t.Fatalf("déploiement pendant un gel : %+v", recu)
	}
	recu, res = signer(manifeste.ActionComposeRollback, v1, "api")
	if recu.Status != "accepted" || res.Status != "succeeded" || git(travail, "rev-parse", "HEAD") != v1 || enService("api", "cat", "/version") != "v1" {
		t.Fatalf("retour arrière vers v1 : %+v %+v", recu, res)
	}
	if conteneur("nginx") != idNginx || conteneur("autre") != idAutre {
		t.Fatal("un service hors de la liste signée a été touché")
	}
	if l := surveillant.Passer(ctx); len(l) != 0 {
		t.Fatalf("dérive après le retour arrière : %s", controles(l))
	}
	h := ex.Pile.Historique()
	if len(h) != 2 || h[0].Commit != v1 || !h[0].Rollback || h[1].Commit != v2 || h[1].Previous != v1 {
		t.Fatalf("historique : %+v", h)
	}

	// 7. Sonde « santé Docker » : api rendu malade → unhealthy → la sonde échoue (le central en ouvre une alerte).
	enService("api", "touch", "/tmp/malade")
	attendreSante("api", "unhealthy")
	mes := sondes.Sonder(ctx, sonde[0], 0)
	if mes.OK || !strings.Contains(mes.Erreur, "unhealthy") {
		t.Fatalf("sonde d'un service unhealthy : %+v", mes)
	}
	t.Logf("sonde santé Docker : %s", mes.Erreur)
}

func enJSON(v any) []byte {
	b, _ := json.Marshal(v)
	return b
}
