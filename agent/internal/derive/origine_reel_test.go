package derive

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// Le vrai git (sauté s'il est absent) : copie propre poussée → reconnue ; commit local non poussé, puis fichier suivi
// modifié → raisons dites ; dossier hors dépôt → « pas une copie Git ». Et rien n'est écrit dans le dépôt (pas de verrou).
func TestGitSystemeReel(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git absent")
	}
	racine := t.TempDir()
	nu, copie := filepath.Join(racine, "nu.git"), filepath.Join(racine, "copie")
	var date []string // date imposée au prochain appel (commit et entrée du reflog)
	lancer := func(dir string, args ...string) {
		t.Helper()
		c := exec.Command("git", args...)
		c.Dir = dir
		c.Env = append(os.Environ(), "GIT_AUTHOR_NAME=essai", "GIT_AUTHOR_EMAIL=essai@exemple.invalid", "GIT_COMMITTER_NAME=essai", "GIT_COMMITTER_EMAIL=essai@exemple.invalid")
		c.Env, date = append(c.Env, date...), nil
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("git %v : %v %s", args, err, out)
		}
	}
	lancer(racine, "init", "-q", "--bare", "-b", "main", nu)
	lancer(racine, "clone", "-q", nu, copie)
	lancer(copie, "checkout", "-q", "-b", "main")
	_ = os.WriteFile(filepath.Join(copie, "compose.yml"), []byte("services: {}\n"), 0o600)
	lancer(copie, "add", ".")
	// Premier commit daté d'une heure plus tôt : son entrée du reflog se distingue de celle du commit suivant.
	date = []string{"GIT_AUTHOR_DATE=@" + strconv.FormatInt(time.Now().Unix()-3600, 10) + " +0000", "GIT_COMMITTER_DATE=@" + strconv.FormatInt(time.Now().Unix()-3600, 10) + " +0000"}
	lancer(copie, "commit", "-q", "-m", "Première mise en production")
	lancer(copie, "push", "-q", "-u", "origin", "main")

	s := &Surveillant{Git: GitSysteme{}, Manifeste: &manifeste.Manifeste{}}
	ctx := context.Background()
	g := s.lireGit(ctx, copie)
	if g.raison != "" || !reCommit.MatchString(g.commit) || g.branche != "origin/main" || g.titre != "Première mise en production" || g.date == 0 {
		t.Fatalf("copie propre : %+v", g)
	}
	lancer(copie, "commit", "-q", "--allow-empty", "-m", "pas encore poussé")
	if g := s.lireGit(ctx, copie); !strings.Contains(g.raison, "n'est pas sur origin/main") {
		t.Fatalf("non poussé : %+v", g)
	}
	lancer(copie, "push", "-q")
	_ = os.WriteFile(filepath.Join(copie, "compose.yml"), []byte("services: {api: {}}\n"), 0o600)
	if g := s.lireGit(ctx, copie); !strings.Contains(g.raison, "1 fichier(s) suivi(s) modifié(s)") {
		t.Fatalf("fichier modifié : %+v", g)
	}
	if _, err := os.Stat(filepath.Join(copie, ".git", "index.lock")); err == nil {
		t.Fatal("verrou d'index laissé")
	}
	// Reflog réel : le premier commit est retrouvé pour un conteneur démarré avant le second.
	_ = os.WriteFile(filepath.Join(copie, "compose.yml"), []byte("services: {}\n"), 0o600)
	g = s.lireGit(ctx, copie)
	if g.raison != "" || len(g.historique) < 2 {
		t.Fatalf("historique : %+v", g)
	}
	premier := g.historique[len(g.historique)-1]
	if o := s.precedent(ctx, &g, premier.at, &Origine{Project: "p", Dir: copie}); o == nil || o.Commit != premier.commit || !o.Earlier || o.Title != "Première mise en production" {
		t.Fatalf("commit précédent : %+v (historique %+v)", o, g.historique)
	}
	if g := s.lireGit(ctx, racine); !strings.Contains(g.raison, "pas une copie Git") {
		t.Fatalf("hors dépôt : %+v", g)
	}
}
