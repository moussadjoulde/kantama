package manifeste

import (
	"strings"
	"testing"
	"time"
)

const baseSauv = `version: 1
project: {name: essai}
environments: [production, preproduction]
services:
  - {name: base, kind: compose, compose: compose.yml}
`

func TestSauvegardesEtTachesValides(t *testing.T) {
	m, err := Analyser([]byte(baseSauv + `backups:
  - {name: base, kind: postgres, service: base, database: app, every: 24h, at: "04:00", test_every: 168h, check: "select 1"}
  - {name: medias, kind: files, volume: app_medias, every: 6h, env: preproduction, keep: 3}
jobs:
  - {name: rapprochement, cron: "*/15 2-5 * * 1-5", grace: 10m}
  - {name: export, every: 1h}
`))
	if err != nil {
		t.Fatal(err)
	}
	b := m.SauvegardeNommee("base")
	if b.User != "postgres" || b.Env != "production" || b.Keep != 7 || b.Frequence() != 24*time.Hour || b.Heure() != 240 || b.FrequenceEssai() != 168*time.Hour {
		t.Fatalf("défauts : %+v", b)
	}
	if f := m.SauvegardeNommee("medias"); f.Env != "preproduction" || f.Keep != 3 || f.Heure() != -1 {
		t.Fatalf("medias : %+v", f)
	}
	if m.Jobs[0].Env != "production" || m.Jobs[1].Grace != "5m0s" {
		t.Fatalf("tâches : %+v %+v", m.Jobs[0], m.Jobs[1])
	}
	c := m.Catalogue()
	run, test := c["core.backup.run"], c["core.backup.test"]
	if run == nil || test == nil || run.Level != Single || test.Level != Single {
		t.Fatal("actions core.backup.* absentes")
	}
	if _, err := test.ValiderParams(map[string]any{"backup": "base", "id": "20261113T040000Z-0a1b2c3d"}); err != nil {
		t.Fatal(err)
	}
	if _, err := test.ValiderParams(map[string]any{"backup": "base"}); err != nil {
		t.Fatal("id facultatif :", err)
	}
	for _, mauvais := range []map[string]any{{"backup": "autre"}, {"backup": "base", "id": "../../etc/passwd"}, {"backup": "base", "id": "20261113T040000Z-0a1b2c3d; rm"}} {
		if _, err := test.ValiderParams(mauvais); err == nil {
			t.Fatalf("paramètres acceptés : %v", mauvais)
		}
	}
}

func TestSauvegardesInvalides(t *testing.T) {
	cas := map[string]string{
		"kind inconnu":           `backups: [{name: a, kind: mysql, service: base, database: app, every: 1h}]`,
		"service inconnu":        `backups: [{name: a, kind: postgres, service: autre, database: app, every: 1h}]`,
		"base invalide":          `backups: [{name: a, kind: postgres, service: base, database: "app; drop", every: 1h}]`,
		"every manquant":         `backups: [{name: a, kind: postgres, service: base, database: app}]`,
		"every trop court":       `backups: [{name: a, kind: postgres, service: base, database: app, every: 10s}]`,
		"at sans jour":           `backups: [{name: a, kind: postgres, service: base, database: app, every: 6h, at: "04:00"}]`,
		"at invalide":            `backups: [{name: a, kind: postgres, service: base, database: app, every: 24h, at: "4h"}]`,
		"files sans source":      `backups: [{name: a, kind: files, every: 1h}]`,
		"files deux sources":     `backups: [{name: a, kind: files, path: /srv, volume: v, every: 1h}]`,
		"path relatif":           `backups: [{name: a, kind: files, path: srv/x, every: 1h}]`,
		"check sur files":        `backups: [{name: a, kind: files, path: /srv, every: 1h, check: "select 1"}]`,
		"keep trop grand":        `backups: [{name: a, kind: files, path: /srv, every: 1h, keep: 500}]`,
		"env inconnu":            `backups: [{name: a, kind: files, path: /srv, every: 1h, env: staging}]`,
		"doublon":                `backups: [{name: a, kind: files, path: /srv, every: 1h}, {name: a, kind: files, path: /x, every: 1h}]`,
		"clé inconnue":           `backups: [{name: a, kind: files, path: /srv, every: 1h, destination: s3}]`,
		"image invalide":         `backups: [{name: a, kind: postgres, service: base, database: app, every: 1h, restore_image: "Postgres 16"}]`,
		"tâche sans période":     `jobs: [{name: a}]`,
		"tâche deux périodes":    `jobs: [{name: a, every: 1h, cron: "* * * * *"}]`,
		"cron à 6 champs":        `jobs: [{name: a, cron: "0 0 4 * * *"}]`,
		"cron hors bornes":       `jobs: [{name: a, cron: "61 * * * *"}]`,
		"cron plage inversée":    `jobs: [{name: a, cron: "0 5-2 * * *"}]`,
		"cron texte":             `jobs: [{name: a, cron: "@daily"}]`,
		"grace trop longue":      `jobs: [{name: a, every: 1h, grace: 400h}]`,
		"tâche en double":        `jobs: [{name: a, every: 1h}, {name: a, every: 2h}]`,
		"tâche env inconnu":      `jobs: [{name: a, every: 1h, env: staging}]`,
		"tâche nom avec espaces": `jobs: [{name: "a b", every: 1h}]`,
	}
	for nom, bloc := range cas {
		if _, err := Analyser([]byte(baseSauv + bloc + "\n")); err == nil {
			t.Errorf("%s : accepté", nom)
		} else if !strings.Contains(err.Error(), "invalide") {
			t.Errorf("%s : %v", nom, err)
		}
	}
	for _, ok := range []string{"* * * * *", "0 4 * * *", "*/5 * * * 0,6", "0 0 1 1 7", "0-30/10 1,2,3 1-31 1-12 0-6"} {
		if !CronValide(ok) {
			t.Errorf("cron refusé : %q", ok)
		}
	}
}
