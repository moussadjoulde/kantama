package sauvegardes

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"time"
)

// Lanceur lance les commandes docker des sauvegardes (argv, jamais de shell). Remplaçable dans les tests.
type Lanceur interface {
	// Lancer : `entree` (nil : aucune) devient l'entrée standard, la sortie standard part dans `sortie`
	// (nil : ignorée) ; renvoie la fin de la sortie d'erreur (2 Kio au plus) et l'erreur éventuelle.
	Lancer(ctx context.Context, entree io.Reader, sortie io.Writer, nom string, args ...string) (stderr string, err error)
}

// Systeme : le Lanceur réel (os/exec).
type Systeme struct{}

// queue garde les derniers octets écrits (sortie d'erreur bornée).
type queue struct{ b []byte }

func (q *queue) Write(p []byte) (int, error) {
	q.b = append(q.b, p...)
	if len(q.b) > 2048 {
		q.b = q.b[len(q.b)-2048:]
	}
	return len(p), nil
}

// Lancer : la sortie standard (des giga-octets pour un pg_dump) part directement dans `sortie`, sans
// passer par un fichier.
func (Systeme) Lancer(ctx context.Context, entree io.Reader, sortie io.Writer, nom string, args ...string) (string, error) {
	c := exec.CommandContext(ctx, nom, args...)
	c.WaitDelay = 5 * time.Second
	if entree != nil {
		c.Stdin = entree
	}
	if sortie == nil {
		sortie = io.Discard
	}
	var e queue
	c.Stdout, c.Stderr = sortie, &e
	err := c.Run()
	msg := strings.TrimSpace(string(bytes.ToValidUTF8(e.b, nil)))
	if ctx.Err() != nil {
		return msg, ctx.Err()
	}
	var fin *exec.ExitError
	if errors.As(err, &fin) {
		return msg, fmt.Errorf("code de sortie %d", fin.ExitCode())
	}
	return msg, err
}

// derniereLigne : la dernière ligne non vide d'une sortie d'erreur (raison courte d'un échec).
func derniereLigne(s string) string {
	lignes := strings.Split(strings.TrimSpace(s), "\n")
	for i := len(lignes) - 1; i >= 0; i-- {
		if l := strings.TrimSpace(lignes[i]); l != "" {
			if len(l) > 300 {
				l = l[:300] + "…"
			}
			return l
		}
	}
	return ""
}
