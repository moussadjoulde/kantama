package lecturesql

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v3"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/manifeste"
)

func manifesteEssai(t *testing.T, dir, service string) *manifeste.Manifeste {
	t.Helper()
	y := `version: 1
project: {name: kaloum-shop}
environments: [production]
services:
  - {name: ` + service + `, kind: compose, compose: compose.yml}
databases:
  - name: base
    service: ` + service + `
    database: boutique
    user: lecture
    mask: [telephone]
    free: true
    timeout: 2s
    queries:
      - {id: clients, label: Clients, sql: "select id, nom, telephone, password_hash, note from clients order by id"}
`
	m, err := manifeste.Analyser([]byte(y))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestControleLecture(t *testing.T) {
	for _, ok := range []string{"select 1", "  WITH x AS (select 1) select * from x", "explain select * from t", "select 'a;b' as c", "select 1; ", "values (1)", "table clients",
		"select 1 -- ; drop table t"} {
		if err := manifeste.ControlerLecture(ok); err != nil {
			t.Fatalf("%q refusé : %v", ok, err)
		}
	}
	for _, ko := range []string{"insert into t values (1)", "update t set a=1", "delete from t", "drop table t", "select 1; drop table t", `\! rm -rf /`,
		"select 1 \\g", "explain analyze delete from t", "select pg_terminate_backend(42)", "select * into t2 from t", "copy t to program 'x'",
		"do $$ begin end $$", "set transaction read write", "select set_config('x','y',false)", "select lo_export(1, '/tmp/x')", ""} {
		if err := manifeste.ControlerLecture(ko); err == nil {
			t.Fatalf("%q accepté", ko)
		}
	}
}

// La commande : psql reçoit chaque instruction par -c, dans une transaction READ ONLY, annulée à la fin.
func TestCommande(t *testing.T) {
	m := manifesteEssai(t, t.TempDir(), "postgres")
	b := m.Databases[0]
	c := strings.Join(Commande(b, "select 1;", 500), " | ")
	for _, attendu := range []string{"-c | BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY", "SET LOCAL statement_timeout = '2s'",
		"SELECT * FROM (select 1\n) AS kantama_lecture LIMIT 501", "-c | ROLLBACK", "-v | ON_ERROR_STOP=1", "-U | lecture | -d | boutique"} {
		if !strings.Contains(c, attendu) {
			t.Fatalf("commande sans %q : %s", attendu, c)
		}
	}
}

// Lanceur factice : rend une sortie CSV fixe et note l'argv.
func TestLectureMasqueeEtBornee(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "compose.yml"), []byte("services: {postgres: {image: x}}\n"), 0o644)
	m := manifesteEssai(t, dir, "postgres")
	var vu []string
	csvSortie := "id,nom,telephone,password_hash,note\n1,Awa,+224620000000,$2b$12$abc,token=sk_live_abcdef123456\n2,Ibrahima,,x,ok\n3,Mariama,+224621111111,y,ok\n"
	l := &Lecteur{Manifeste: m, Base: dir, Masquer: func(s string) string { return actions.Masquer(s) },
		Docker: func(_ context.Context, args ...string) ([]byte, []byte, error) {
			vu = args
			return []byte(csvSortie), nil, nil
		}}
	r := l.Lire(context.Background(), Demande{ID: "sql_1", Database: "base", Query: "clients", Limit: 2})
	if r["error"] != nil {
		t.Fatal(r["error"])
	}
	lignes := r["rows"].([][]string)
	if len(lignes) != 2 || r["truncated"] != true || lignes[0][2] != Masque || lignes[0][3] != Masque || lignes[1][2] != "" || strings.Contains(lignes[0][4], "sk_live") {
		t.Fatalf("lignes : %v", lignes)
	}
	if strings.Join(r["masked_columns"].([]string), ",") != "telephone,password_hash" {
		t.Fatalf("colonnes masquées : %v", r["masked_columns"])
	}
	if vu[0] != "compose" || vu[len(vu)-1] != "ROLLBACK" || !strings.Contains(strings.Join(vu, " "), "exec -T postgres psql") {
		t.Fatalf("argv : %v", vu)
	}
	// Refus avant tout lancement.
	vu = nil
	for _, d := range []Demande{{Database: "inconnue", Query: "clients"}, {Database: "base", Query: "inconnue"}, {Database: "base", SQL: "delete from clients"},
		{Database: "base", Query: "clients", SQL: "select 1"}} {
		if l.Lire(context.Background(), d)["error"] == nil || vu != nil {
			t.Fatalf("demande refusée attendue : %+v", d)
		}
	}
}

func TestManifesteBases(t *testing.T) {
	base := "version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nservices:\n  - {name: postgres, kind: compose, compose: c.yml}\n  - {name: web, kind: app, deploy: {repo: x, branch: main, port: 80}}\ndatabases:\n"
	for nom, c := range map[string]string{
		"service inconnu":     "  - {name: b, service: autre, database: d, user: u, free: true}\n",
		"service app":         "  - {name: b, service: web, database: d, user: u, free: true}\n",
		"utilisateur douteux": "  - {name: b, service: postgres, database: d, user: \"u; drop\", free: true}\n",
		"requête d'écriture":  "  - {name: b, service: postgres, database: d, user: u, queries: [{id: q, label: Q, sql: \"delete from t\"}]}\n",
		"ni requête ni libre": "  - {name: b, service: postgres, database: d, user: u}\n",
		"délai":               "  - {name: b, service: postgres, database: d, user: u, free: true, timeout: 5m}\n",
	} {
		if _, err := manifeste.Analyser([]byte(base + c)); !errors.Is(err, manifeste.ErrManifeste) {
			t.Fatalf("%s accepté : %v", nom, err)
		}
	}
	// Un agent d'avant ce lot refuse le bloc databases (décodage strict).
	type avant struct {
		Version      int                 `yaml:"version"`
		Project      manifeste.Projet    `yaml:"project"`
		Environments []string            `yaml:"environments"`
		Services     []manifeste.Service `yaml:"services"`
	}
	dec := yaml.NewDecoder(bytes.NewReader([]byte(base + "  - {name: b, service: postgres, database: d, user: u, free: true}\n")))
	dec.KnownFields(true)
	var a avant
	if err := dec.Decode(&a); err == nil || !strings.Contains(err.Error(), "field databases not found") {
		t.Fatalf("agent ancien : %v", err)
	}
}

// Essai RÉEL (Docker) : vrai PostgreSQL dans un projet compose jetable.
//
//	KANTAMA_DOCKER=1 go test ./internal/lecturesql/ -run Reel -v
func TestLectureSeuleReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai Docker réel : KANTAMA_DOCKER=1")
	}
	suffixe := os.Getenv("KANTAMA_ESSAI")
	if suffixe == "" {
		suffixe = "go"
	}
	projet := "kantama-sql-" + suffixe
	dir := t.TempDir()
	compose := fmt.Sprintf("name: %s\nservices:\n  postgres:\n    image: postgres:16-alpine\n    environment: {POSTGRES_PASSWORD: essai, POSTGRES_DB: boutique}\n", projet)
	if err := os.WriteFile(filepath.Join(dir, "compose.yml"), []byte(compose), 0o644); err != nil {
		t.Fatal(err)
	}
	dc := func(args ...string) (string, error) {
		out, err := exec.Command("docker", append([]string{"compose", "-f", filepath.Join(dir, "compose.yml")}, args...)...).CombinedOutput()
		return string(out), err
	}
	if out, err := dc("up", "-d", "--quiet-pull"); err != nil {
		t.Fatalf("up : %v %s", err, out)
	}
	t.Cleanup(func() { _, _ = dc("down", "-t", "0", "-v") })
	init := `create table clients (id int primary key, nom text, telephone text, password_hash text, note text);
insert into clients values (1,'Awa','+224620000000','$2b$x','token=sk_live_abcdef123456'),(2,'Ibrahima',null,'y','ok');
create sequence compteur; create role lecture login; grant select on clients to lecture; grant usage on sequence compteur to lecture;`
	limite := time.Now().Add(60 * time.Second)
	for {
		out, err := dc("exec", "-T", "postgres", "psql", "-U", "postgres", "-d", "boutique", "-v", "ON_ERROR_STOP=1", "-c", init)
		if err == nil {
			break
		}
		if time.Now().After(limite) {
			t.Fatalf("init : %v %s", err, out)
		}
		time.Sleep(time.Second)
	}
	m := manifesteEssai(t, dir, "postgres")
	l := &Lecteur{Manifeste: m, Base: dir, Masquer: actions.Masquer}
	r := l.Lire(context.Background(), Demande{ID: "1", Database: "base", Query: "clients"})
	if r["error"] != nil {
		t.Fatal(r["error"])
	}
	lignes := r["rows"].([][]string)
	if len(lignes) != 2 || lignes[0][1] != "Awa" || lignes[0][2] != Masque || lignes[0][3] != Masque || strings.Contains(lignes[0][4], "sk_live") {
		t.Fatalf("lecture : %v %v", r["columns"], lignes)
	}
	// Écritures cachées, refusées PAR POSTGRESQL (le contrôle préalable les laisse passer : elles commencent par WITH ou SELECT).
	for _, sql := range []string{
		"with x as (delete from clients returning *) select * from x",
		"select * from clients for update",
		"select nextval('compteur')", // le rôle en a le droit : seule la transaction READ ONLY l'arrête
	} {
		r := l.Lire(context.Background(), Demande{ID: "2", Database: "base", SQL: sql})
		if r["error"] == nil {
			t.Fatalf("%q exécuté", sql)
		}
		t.Logf("refusé par PostgreSQL : %s → %s", sql, r["error"])
	}
	// Rien n'a été effacé.
	if r := l.Lire(context.Background(), Demande{ID: "3", Database: "base", SQL: "select count(*) as n from clients"}); r["rows"].([][]string)[0][0] != "2" {
		t.Fatalf("table modifiée : %v", r)
	}
	// Délai : la requête est annulée par PostgreSQL.
	if r := l.Lire(context.Background(), Demande{ID: "4", Database: "base", SQL: "select pg_sleep(5)"}); r["error"] == nil || !strings.Contains(r["error"].(string), "délai de 2 s") {
		t.Fatalf("délai : %v", r)
	}
	// Le rôle de lecture ne peut rien d'autre : une table non accordée est refusée.
	if r := l.Lire(context.Background(), Demande{ID: "5", Database: "base", SQL: "select * from pg_authid"}); r["error"] == nil {
		t.Fatalf("pg_authid lu : %v", r)
	}
}
