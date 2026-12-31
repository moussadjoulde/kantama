// Package fumee : tests de fumée après un déploiement compose (source.smoke).
//
// L'agent appelle, depuis le serveur, les adresses déclarées et compare le code HTTP (et, au besoin, un texte de la
// réponse). Le rapport ne garde ni le corps de la réponse ni ses en-têtes : seulement le code obtenu, la durée, le
// nombre d'essais et, en cas d'échec, une raison courte. Rien ne revient en arrière tout seul : un échec est signalé
// (alerte, proposition de retour arrière à signer), jamais corrigé d'office.
package fumee

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Statuts du rapport.
const (
	Passe  = "passed"
	Echoue = "failed"
)

const (
	lectureMax = 1 << 20 // octets lus au plus pour chercher « contains »
	raisonMax  = 160
)

// Verification : le résultat d'une vérification (signé dans le reçu de l'ordre de déploiement).
type Verification struct {
	Name       string `json:"name"`
	URL        string `json:"url"`
	Expect     int    `json:"expect"`
	Status     int    `json:"status,omitempty"` // code HTTP du dernier essai (0 : pas de réponse)
	OK         bool   `json:"ok"`
	Attempts   int    `json:"attempts"`
	DurationMs int64  `json:"duration_ms"` // dernier essai
	Reason     string `json:"reason,omitempty"`
}

// Rapport : l'ensemble des vérifications d'un passage.
type Rapport struct {
	Status     string         `json:"status"` // passed, failed
	Checks     []Verification `json:"checks"`
	At         int64          `json:"at"`
	DurationMs int64          `json:"duration_ms"`
}

// Lanceur : lance les vérifications (client HTTP et horloge remplaçables en test).
type Lanceur struct {
	Client     *http.Client
	Maintenant func() time.Time
	// Attendre : pause entre deux essais (remplaçable en test).
	Attendre func(ctx context.Context, d time.Duration) error
	Version  string
}

func (l *Lanceur) maintenant() time.Time {
	if l.Maintenant != nil {
		return l.Maintenant()
	}
	return time.Now()
}

func attendre(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// Lancer : toutes les vérifications, l'une après l'autre ; chacune est réessayée (smoke.retries) avant d'échouer.
func (l *Lanceur) Lancer(ctx context.Context, s *manifeste.Smoke) Rapport {
	debut := l.maintenant()
	r := Rapport{Status: Passe, Checks: []Verification{}, At: debut.Unix()}
	if s == nil {
		return r
	}
	for i := range s.Checks {
		v := l.verifier(ctx, s, &s.Checks[i])
		if !v.OK {
			r.Status = Echoue
		}
		r.Checks = append(r.Checks, v)
	}
	r.DurationMs = l.maintenant().Sub(debut).Milliseconds()
	return r
}

func (l *Lanceur) verifier(ctx context.Context, s *manifeste.Smoke, c *manifeste.SmokeCheck) Verification {
	v := Verification{Name: c.Name, URL: c.URL, Expect: c.Expect}
	pause := l.Attendre
	if pause == nil {
		pause = attendre
	}
	for essai := 1; essai <= s.Retries; essai++ {
		v.Attempts = essai
		v.Status, v.DurationMs, v.Reason = l.essai(ctx, c)
		v.OK = v.Reason == ""
		if v.OK || essai == s.Retries || ctx.Err() != nil {
			break
		}
		if pause(ctx, s.Delai()) != nil {
			break
		}
	}
	return v
}

func (l *Lanceur) essai(ctx context.Context, c *manifeste.SmokeCheck) (int, int64, string) {
	cl := l.Client
	if cl == nil {
		cl = &http.Client{}
	}
	ctx, annuler := context.WithTimeout(ctx, c.Delai())
	defer annuler()
	debut := l.maintenant()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.URL, nil)
	if err != nil {
		return 0, 0, "adresse invalide"
	}
	req.Header.Set("User-Agent", "kantama-agent/"+l.Version+" (tests de fumée)")
	rep, err := cl.Do(req)
	duree := l.maintenant().Sub(debut).Milliseconds()
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return 0, duree, fmt.Sprintf("pas de réponse en %s", c.Delai())
		}
		return 0, duree, court("injoignable : " + raisonReseau(err))
	}
	defer rep.Body.Close()
	if rep.StatusCode != c.Expect {
		_, _ = io.Copy(io.Discard, io.LimitReader(rep.Body, lectureMax))
		return rep.StatusCode, duree, fmt.Sprintf("code %d au lieu de %d", rep.StatusCode, c.Expect)
	}
	if c.Contains != "" {
		corps, _ := io.ReadAll(io.LimitReader(rep.Body, lectureMax))
		if !bytes.Contains(corps, []byte(c.Contains)) {
			return rep.StatusCode, duree, court(fmt.Sprintf("texte attendu absent : %q", c.Contains))
		}
	}
	return rep.StatusCode, duree, ""
}

// raisonReseau : la cause, sans l'adresse complète (déjà dans le rapport) ni détails inutiles.
func raisonReseau(err error) string {
	msg := err.Error()
	if i := strings.LastIndex(msg, ": "); i >= 0 {
		msg = msg[i+2:]
	}
	return msg
}

func court(s string) string {
	r := []rune(s)
	if len(r) <= raisonMax {
		return s
	}
	return string(r[:raisonMax]) + "…"
}
