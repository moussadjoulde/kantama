// Package lecturesql : console de base de données en LECTURE SEULE (lot N6, docs/protocole-central-agent.md §58).
//
// Garanties tenues ici, par l'agent :
//   - seulement une base déclarée, par son service compose, sa base et son utilisateur déclarés ; une requête libre seulement
//     si le manifeste le permet (`free: true`) ;
//   - contrôle préalable (une seule instruction de lecture, aucune barre oblique inverse : aucune méta-commande psql) ;
//   - exécution dans une transaction `BEGIN TRANSACTION READ ONLY` avec `statement_timeout`, la requête enveloppée dans
//     `SELECT * FROM (…) LIMIT 501` : PostgreSQL refuse toute écriture, même cachée dans une CTE ou un SELECT FOR UPDATE ;
//     la transaction est ANNULÉE (ROLLBACK) à la fin ;
//   - psql reçoit chaque instruction par `-c` (jamais par l'entrée standard) : rien n'est interprété par psql ;
//   - colonnes sensibles masquées par leur nom, chaque valeur masquée par les motifs des secrets, cellules et lignes bornées.
package lecturesql

import (
	"bytes"
	"context"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Bornes.
const (
	LignesMax  = 500
	CelluleMax = 500
	SortieMax  = 4 << 20
	Masque     = "••••"
)

// Lanceur : `docker <args>` ; remplacé dans les essais.
type Lanceur func(ctx context.Context, args ...string) (sortie, erreur []byte, err error)

// Systeme lance le vrai docker.
func Systeme(ctx context.Context, args ...string) ([]byte, []byte, error) {
	var so, se bytes.Buffer
	c := exec.CommandContext(ctx, "docker", args...)
	c.Stdout, c.Stderr = &limite{w: &so, n: SortieMax}, &limite{w: &se, n: 64 << 10}
	err := c.Run()
	return so.Bytes(), se.Bytes(), err
}

type limite struct {
	w io.Writer
	n int
}

func (l *limite) Write(p []byte) (int, error) {
	if l.n <= 0 {
		return len(p), nil
	}
	q := p
	if len(q) > l.n {
		q = q[:l.n]
	}
	l.n -= len(q)
	_, _ = l.w.Write(q)
	return len(p), nil
}

// Lecteur : un par agent.
type Lecteur struct {
	Manifeste *manifeste.Manifeste
	Base      string // dossier de kantama.yaml (chemins compose relatifs)
	Docker    Lanceur
	Masquer   func(string) string
}

// Demande : message « sql_request » du central.
type Demande struct {
	ID       string `json:"id"`
	Database string `json:"database"`
	Query    string `json:"query"` // id d'une requête déclarée
	SQL      string `json:"sql"`   // requête libre (si la base le permet)
	Limit    int    `json:"limit"`
}

// Declarations : ce que l'inventaire annonce des bases (noms, environnement, requêtes déclarées, masques ; jamais un
// mot de passe : l'agent n'en a pas, psql se connecte par le socket local du conteneur).
func Declarations(m *manifeste.Manifeste) []map[string]any {
	l := []map[string]any{}
	for _, b := range m.Databases {
		qs := []map[string]string{}
		for _, q := range b.Queries {
			qs = append(qs, map[string]string{"id": q.ID, "label": q.Label, "sql": q.SQL})
		}
		l = append(l, map[string]any{"name": b.Name, "label": b.Label, "service": b.Service, "database": b.Database, "user": b.User, "env": b.Env,
			"free": b.Free, "timeout_s": b.DelaiS(), "mask": b.Masques(), "queries": qs, "max_rows": LignesMax})
	}
	return l
}

// Commande : l'argv de psql dans le conteneur, chaque instruction par -c (jamais d'entrée standard).
func Commande(b *manifeste.Base, sql string, limite int) []string {
	q := strings.TrimRight(strings.TrimSpace(sql), "; \n\t")
	corps := "SELECT * FROM (" + q + "\n) AS kantama_lecture LIMIT " + strconv.Itoa(limite+1)
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(q)), "explain") {
		corps = q // un EXPLAIN (sans ANALYZE) ne s'enveloppe pas ; il n'exécute rien
	}
	return []string{"psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "--csv", "-U", b.User, "-d", b.Database,
		"-c", "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
		"-c", fmt.Sprintf("SET LOCAL statement_timeout = '%ds'", b.DelaiS()),
		"-c", "SET LOCAL idle_in_transaction_session_timeout = '30s'",
		"-c", corps,
		"-c", "ROLLBACK"}
}

func (l *Lecteur) compose(b *manifeste.Base) ([]string, error) {
	s := l.Manifeste.ServiceNomme(b.Service)
	if s == nil || len(s.Compose) == 0 {
		return nil, errors.New("service postgres non déclaré")
	}
	fichiers := s.Compose.Absolus(l.Base)
	args := []string{"compose", "--project-directory", filepath.Dir(fichiers[0])}
	for _, f := range fichiers {
		args = append(args, "-f", f)
	}
	for _, f := range s.EnvFile.Absolus(l.Base) {
		args = append(args, "--env-file", f)
	}
	return append(args, "exec", "-T", b.Service), nil
}

func (l *Lecteur) masquer(s string) string {
	if len(s) > CelluleMax {
		s = s[:CelluleMax] + "…"
	}
	if l.Masquer != nil {
		return l.Masquer(s)
	}
	return s
}

// Lire répond à une demande (message « sql »). Rien n'est envoyé qui n'ait été masqué.
func (l *Lecteur) Lire(ctx context.Context, d Demande) map[string]any {
	r := map[string]any{"type": "sql", "id": d.ID, "columns": []string{}, "rows": [][]string{}}
	echec := func(e string) map[string]any { r["error"] = e; return r }
	b := l.Manifeste.BaseNommee(d.Database)
	if b == nil {
		return echec("base non déclarée dans kantama.yaml")
	}
	sql := ""
	switch {
	case d.Query != "" && d.SQL == "":
		q := b.RequeteNommee(d.Query)
		if q == nil {
			return echec("requête non déclarée")
		}
		sql, r["query"] = q.SQL, q.ID
	case d.SQL != "" && d.Query == "":
		if !b.Free {
			return echec("requêtes libres non permises pour cette base (free: true dans kantama.yaml)")
		}
		sql = d.SQL
	default:
		return echec("une requête déclarée OU une requête libre")
	}
	if err := manifeste.ControlerLecture(sql); err != nil {
		return echec(err.Error())
	}
	if d.Limit <= 0 || d.Limit > LignesMax {
		d.Limit = LignesMax
	}
	prefixe, err := l.compose(b)
	if err != nil {
		return echec(err.Error())
	}
	docker := l.Docker
	if docker == nil {
		docker = Systeme
	}
	cs, annuler := context.WithTimeout(ctx, time.Duration(b.DelaiS()+15)*time.Second)
	defer annuler()
	debut := time.Now()
	so, se, err := docker(cs, append(prefixe, Commande(b, sql, d.Limit)...)...)
	r["duration_ms"] = time.Since(debut).Milliseconds()
	if err != nil {
		msg := strings.TrimSpace(string(se))
		if i := strings.LastIndex(msg, "ERROR:"); i >= 0 {
			msg = msg[i:]
		}
		if msg == "" {
			msg = err.Error()
		}
		if strings.Contains(msg, "statement timeout") {
			msg = fmt.Sprintf("délai de %d s dépassé (requête annulée par PostgreSQL)", b.DelaiS())
		}
		return echec(l.masquer(strings.SplitN(msg, "\n", 2)[0]))
	}
	rd := csv.NewReader(bytes.NewReader(so))
	rd.FieldsPerRecord = -1
	enregs, err := rd.ReadAll()
	if err != nil || len(enregs) == 0 {
		return echec("sortie de psql illisible")
	}
	colonnes := enregs[0]
	masquees := map[int]bool{}
	for i, c := range colonnes {
		n := strings.ToLower(c)
		for _, m := range b.Masques() {
			if strings.Contains(n, m) {
				masquees[i] = true
			}
		}
	}
	lignes := [][]string{}
	for _, e := range enregs[1:] {
		if len(lignes) >= d.Limit {
			r["truncated"] = true
			break
		}
		ligne := make([]string, len(e))
		for i, v := range e {
			if masquees[i] && v != "" {
				ligne[i] = Masque
			} else {
				ligne[i] = l.masquer(v)
			}
		}
		lignes = append(lignes, ligne)
	}
	noms := make([]string, len(colonnes))
	for i, c := range colonnes {
		noms[i] = l.masquer(c)
	}
	mq := []string{}
	for i := range colonnes {
		if masquees[i] {
			mq = append(mq, noms[i])
		}
	}
	r["columns"], r["rows"], r["masked_columns"], r["read_only"] = noms, lignes, mq, true
	if _, ok := r["truncated"]; !ok {
		r["truncated"] = false
	}
	return r
}
