package deploiement

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// Essai réel (Git + Docker + kamal-proxy), activé par KANTAMA_DOCKER=1 :
//
//	KANTAMA_DOCKER=1 go test ./internal/deploiement/ -run Reel -v
//
// Proxy, réseau, conteneurs et images portent un nom aléatoire et sont retirés à la fin :
// l'essai ne touche jamais au kantama-proxy d'une vraie machine.
func TestDeploiementReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai Docker réel : KANTAMA_DOCKER=1 pour le lancer")
	}
	for _, outil := range []string{"git", "docker"} {
		if _, err := exec.LookPath(outil); err != nil {
			t.Skipf("%s absent", outil)
		}
	}
	ctx, annuler := context.WithTimeout(context.Background(), 8*time.Minute)
	defer annuler()

	alea := hexa(3)
	projet := "essai-" + alea
	depot := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		c := exec.Command("git", append([]string{"-C", depot, "-c", "user.name=Essai", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false"}, args...)...)
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v : %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	ecrire := func(nom, contenu string) {
		t.Helper()
		p := filepath.Join(depot, filepath.FromSlash(nom))
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(contenu), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	git("init", "--quiet", "--initial-branch", "main")
	ecrire("app/Dockerfile", "FROM busybox:1.36\nCOPY www /www\nCMD [\"httpd\", \"-f\", \"-p\", \"8080\", \"-h\", \"/www\"]\n")
	ecrire("app/www/up", "ok\n")
	ecrire("app/www/version", "v1\n")
	git("add", ".")
	git("commit", "--quiet", "-m", "première version")
	v1 := git("rev-parse", "HEAD")
	ecrire("app/www/version", "v2\n")
	git("commit", "--quiet", "-am", "deuxième version")
	v2 := git("rev-parse", "HEAD")
	git("checkout", "--quiet", "-b", "autre")
	ecrire("app/www/version", "hors-branche\n")
	git("commit", "--quiet", "-am", "pas sur main")
	horsBranche := git("rev-parse", "HEAD")
	git("checkout", "--quiet", "main")

	hote := "web." + alea + ".kantama.test"
	yaml := fmt.Sprintf(`version: 1
project: {name: %s, label: Essai}
environments: [production]
services:
  - name: web
    kind: app
    deploy:
      repo: %q
      branch: main
      context: app
      port: 8080
      health: /up
      hosts: {production: [%s]}
`, projet, filepath.ToSlash(depot), hote)
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	port := portLibre(t)
	mo := &Moteur{Dossier: t.TempDir(), Manifeste: m, Cmd: Systeme{Env: []string{"DOCKER_BUILDKIT=1"}},
		PortHTTP: port, Proxy: "kantama-proxy-essai-" + alea, ReseauDocker: "kantama-essai-" + alea}
	t.Cleanup(func() { nettoyer(projet, mo) })

	var journal []string
	var jmu sync.Mutex
	rapport := func(etape, ligne string) {
		jmu.Lock()
		journal = append(journal, etape+" | "+ligne)
		jmu.Unlock()
	}
	lire := func() (int, string, error) {
		req, _ := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/version", port), nil)
		req.Host = hote
		r, err := (&http.Client{Timeout: 3 * time.Second}).Do(req)
		if err != nil {
			return 0, "", err
		}
		defer r.Body.Close()
		b, _ := io.ReadAll(r.Body)
		return r.StatusCode, strings.TrimSpace(string(b)), nil
	}
	// Tir continu : chaque requête doit réussir, pendant toute la bascule.
	sousCharge := func(f func()) (total, erreurs int64, vues map[string]bool) {
		var fin atomic.Bool
		var mu sync.Mutex
		vues = map[string]bool{}
		var wg sync.WaitGroup
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for !fin.Load() {
					code, corps, err := lire()
					atomic.AddInt64(&total, 1)
					if err != nil || code != 200 {
						atomic.AddInt64(&erreurs, 1)
						t.Logf("requête en échec pendant la bascule : %d %v", code, err)
					} else {
						mu.Lock()
						vues[corps] = true
						mu.Unlock()
					}
					time.Sleep(15 * time.Millisecond)
				}
			}()
		}
		f()
		time.Sleep(500 * time.Millisecond)
		fin.Store(true)
		wg.Wait()
		return
	}

	// 1. Première mise en ligne.
	r1, err := mo.Deployer(ctx, "production", "web", v1, "ord_essai_1", rapport)
	if err != nil {
		t.Fatalf("déploiement v1 : %v\n%s", err, strings.Join(journal, "\n"))
	}
	if code, corps, err := lire(); err != nil || code != 200 || corps != "v1" {
		t.Fatalf("après v1 : %d %q %v", code, corps, err)
	}
	if !strings.HasPrefix(r1.ImageID, "sha256:") || r1.Commit != v1 {
		t.Fatalf("résultat v1 : %+v", r1)
	}

	// 2. v2 sous charge : zéro requête perdue.
	total, erreurs, vues := sousCharge(func() {
		if _, err := mo.Deployer(ctx, "production", "web", v2, "ord_essai_2", rapport); err != nil {
			t.Errorf("déploiement v2 : %v", err)
		}
	})
	t.Logf("bascule v1 → v2 : %d requêtes, %d erreurs, versions vues %v", total, erreurs, vues)
	if erreurs != 0 || total < 20 || !vues["v2"] {
		t.Fatalf("bascule v1 → v2 : %d erreurs sur %d (vues %v)", erreurs, total, vues)
	}
	if _, corps, _ := lire(); corps != "v2" {
		t.Fatalf("après v2 : %q", corps)
	}

	// 3. Un commit qui n'est pas sur la branche déclarée est refusé, rien ne change.
	if _, err := mo.Deployer(ctx, "production", "web", horsBranche, "ord_essai_3", rapport); !errors.Is(err, ErrRefus) {
		t.Fatalf("commit hors branche : %v", err)
	}
	if _, corps, _ := lire(); corps != "v2" {
		t.Fatalf("après refus : %q", corps)
	}

	// 4. Retour à N-1 sous charge, sans reconstruire.
	total, erreurs, _ = sousCharge(func() {
		if _, err := mo.Revenir(ctx, "production", "web", "ord_essai_4", rapport); err != nil {
			t.Errorf("retour arrière : %v", err)
		}
	})
	if erreurs != 0 {
		t.Fatalf("retour arrière : %d erreurs sur %d", erreurs, total)
	}
	if _, corps, _ := lire(); corps != "v1" {
		t.Fatalf("après retour : %q", corps)
	}

	// 5. État annoncé au central : actuel v1, précédent v2, commits de la branche.
	etats := mo.Etats(ctx, true)
	if len(etats) != 1 || etats[0].Actuel == nil || etats[0].Actuel.Commit != v1 || etats[0].Precedent.Commit != v2 {
		t.Fatalf("états : %+v", etats)
	}
	if len(etats[0].Commits) != 2 || etats[0].Commits[0].SHA != v2 || etats[0].Commits[0].Sujet != "deuxième version" {
		t.Fatalf("commits : %+v", etats[0].Commits)
	}
}

func hexa(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func portLibre(t *testing.T) int {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func nettoyer(projet string, mo *Moteur) {
	ctx := context.Background()
	if ids, err := exec.Command("docker", "ps", "-aq", "--filter", "label=kantama.projet="+projet).Output(); err == nil {
		for _, id := range strings.Fields(string(ids)) {
			_ = exec.CommandContext(ctx, "docker", "rm", "-f", id).Run()
		}
	}
	_ = exec.CommandContext(ctx, "docker", "rm", "-f", mo.proxy()).Run()
	_ = exec.CommandContext(ctx, "docker", "network", "rm", mo.reseau()).Run()
	_ = exec.CommandContext(ctx, "docker", "volume", "rm", mo.volume()).Run()
	if ids, err := exec.Command("docker", "images", "-q", "--filter", "label=kantama.projet="+projet).Output(); err == nil {
		for _, id := range strings.Fields(string(ids)) {
			_ = exec.CommandContext(ctx, "docker", "image", "rm", "-f", id).Run()
		}
	}
}
