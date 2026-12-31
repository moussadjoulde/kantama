package actions

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// Flux d'une ligne de sortie.
const (
	FluxSortie = "sortie" // sortie standard
	FluxErreur = "erreur" // sortie d'erreur
)

// Commandeur lance les commandes docker de l'agent. Remplaçable dans les tests.
type Commandeur interface {
	// Executer lance la commande (argv, jamais de shell), transmet chaque ligne de stdout et de
	// stderr à `ligne` avec son flux, et renvoie le code de sortie. Une erreur signale une commande
	// qui n'a pas pu se terminer normalement (introuvable, tuée par l'annulation de ctx).
	Executer(ctx context.Context, ligne func(flux, texte string), nom string, args ...string) (code int, err error)
	// Sortie exécute une commande courte et renvoie sa sortie standard.
	Sortie(ctx context.Context, nom string, args ...string) ([]byte, error)
}

// Systeme : le Commandeur réel (os/exec). L'environnement transmis est celui de l'agent : rien de
// celui du conteneur ne remonte (docker exec ne renvoie que la sortie de la commande).
type Systeme struct{}

// Executer : stdout et stderr lus séparément, ligne à ligne.
//
// Les sorties passent par des io.Writer (et non des tuyaux lus à la main) : si la commande est
// tuée alors qu'un sous-processus garde ses tuyaux ouverts (« docker compose » est un greffon lancé
// par « docker »), WaitDelay les referme au bout de 5 s au lieu de bloquer l'agent.
func (Systeme) Executer(ctx context.Context, ligne func(flux, texte string), nom string, args ...string) (int, error) {
	c := exec.CommandContext(ctx, nom, args...)
	c.Env = os.Environ()
	c.WaitDelay = 5 * time.Second
	var mu sync.Mutex
	so := &decoupeur{flux: FluxSortie, mu: &mu, ligne: ligne}
	se := &decoupeur{flux: FluxErreur, mu: &mu, ligne: ligne}
	c.Stdout, c.Stderr = so, se
	err := c.Run()
	so.vider()
	se.vider()
	if ctx.Err() != nil {
		return -1, ctx.Err()
	}
	var fin *exec.ExitError
	if errors.As(err, &fin) && fin.ExitCode() >= 0 {
		return fin.ExitCode(), nil
	}
	if err != nil {
		return -1, err
	}
	return 0, nil
}

// decoupeur transmet ce qu'on lui écrit ligne par ligne (une ligne trop longue est coupée à 64 Kio).
type decoupeur struct {
	flux  string
	mu    *sync.Mutex
	ligne func(flux, texte string)
	reste []byte
}

const ligneBrutMax = 64 << 10

func (d *decoupeur) Write(p []byte) (int, error) {
	d.reste = append(d.reste, p...)
	for {
		i := bytes.IndexByte(d.reste, '\n')
		if i < 0 {
			if len(d.reste) > ligneBrutMax {
				d.emettre(d.reste[:ligneBrutMax])
				d.reste = append([]byte(nil), d.reste[ligneBrutMax:]...)
				continue
			}
			return len(p), nil
		}
		d.emettre(d.reste[:i])
		d.reste = d.reste[i+1:]
	}
}

func (d *decoupeur) emettre(b []byte) {
	t := strings.TrimSuffix(string(b), "\r")
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.ligne != nil {
		d.ligne(d.flux, t)
	}
}

func (d *decoupeur) vider() {
	if len(d.reste) > 0 {
		d.emettre(d.reste)
		d.reste = nil
	}
}

// Sortie : sortie standard seule ; l'erreur standard est jointe à l'erreur éventuelle.
func (Systeme) Sortie(ctx context.Context, nom string, args ...string) ([]byte, error) {
	c := exec.CommandContext(ctx, nom, args...)
	var errb bytes.Buffer
	c.Stderr = &errb
	out, err := c.Output()
	if err != nil {
		return out, fmt.Errorf("%s %s : %w : %s", nom, strings.Join(args[:min(2, len(args))], " "), err, strings.TrimSpace(errb.String()))
	}
	return out, nil
}
