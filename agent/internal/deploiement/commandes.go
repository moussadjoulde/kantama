// Package deploiement construit et met en ligne les services « app » d'un projet,
// sur le serveur même (décision D5) : dépôt Git → image BuildKit → conteneur →
// bascule par kamal-proxy après contrôle de santé (décision D9) → retour à N-1.
//
// Toutes les commandes sont lancées en argv, jamais par un shell ; les valeurs
// venant d'un ordre (service, commit) ont déjà été validées par l'agent.
package deploiement

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
)

// Commandeur lance des commandes externes (git, docker). Remplaçable dans les tests.
type Commandeur interface {
	// Lancer exécute la commande et transmet chaque ligne de sortie (stdout et stderr) à `ligne`.
	Lancer(ctx context.Context, ligne func(string), nom string, args ...string) error
	// Sortie exécute la commande et renvoie sa sortie standard.
	Sortie(ctx context.Context, nom string, args ...string) ([]byte, error)
}

// Systeme : le Commandeur réel (os/exec).
type Systeme struct {
	Env []string // variables ajoutées à l'environnement du processus
}

func (s Systeme) commande(ctx context.Context, nom string, args ...string) *exec.Cmd {
	c := exec.CommandContext(ctx, nom, args...)
	c.Env = append(os.Environ(), s.Env...)
	return c
}

// Lancer : sortie combinée, ligne à ligne.
func (s Systeme) Lancer(ctx context.Context, ligne func(string), nom string, args ...string) error {
	c := s.commande(ctx, nom, args...)
	r, w := io.Pipe()
	c.Stdout, c.Stderr = w, w
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			if ligne != nil {
				ligne(sc.Text())
			}
		}
		_, _ = io.Copy(io.Discard, r)
	}()
	err := c.Run()
	_ = w.Close()
	wg.Wait()
	if err != nil {
		return fmt.Errorf("%s %s : %w", nom, premier(args), err)
	}
	return nil
}

// Sortie : sortie standard seule ; l'erreur standard est jointe à l'erreur éventuelle.
func (s Systeme) Sortie(ctx context.Context, nom string, args ...string) ([]byte, error) {
	c := s.commande(ctx, nom, args...)
	var errb bytes.Buffer
	c.Stderr = &errb
	out, err := c.Output()
	if err != nil {
		return out, fmt.Errorf("%s %s : %w : %s", nom, premier(args), err, strings.TrimSpace(errb.String()))
	}
	return out, nil
}

func premier(args []string) string {
	if len(args) == 0 {
		return ""
	}
	return args[0]
}
