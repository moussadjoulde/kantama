package central

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/sauvegardes"
	"kantama/agent/internal/secrets"
	"kantama/agent/internal/webauthn"
)

// dockerSauv : faux docker des sauvegardes (pg_dump écrit un dump, psql compte 3 tables).
type dockerSauv struct{}

func (dockerSauv) Lancer(_ context.Context, entree io.Reader, sortie io.Writer, _ string, args ...string) (string, error) {
	l := strings.Join(args, " ")
	if sortie == nil {
		sortie = io.Discard
	}
	switch {
	case strings.Contains(l, " ps -q "):
		fmt.Fprintln(sortie, "c0ffee")
	case strings.HasSuffix(l, "pg_dump --version"):
		fmt.Fprintln(sortie, "pg_dump (PostgreSQL) 16.14")
	case strings.Contains(l, "pg_dump -U"):
		fmt.Fprint(sortie, "DUMP-EN-CLAIR")
	case strings.Contains(l, "pg_restore"):
		_, _ = io.Copy(io.Discard, entree)
	case strings.Contains(l, "query_to_xml"):
		fmt.Fprintln(sortie, "12")
	case strings.Contains(l, "pg_tables"):
		fmt.Fprintln(sortie, "3")
	}
	return "", nil
}

const manifesteSauvExec = `version: 1
project: {name: essai}
environments: [production, preproduction]
services:
  - {name: base, kind: compose, compose: compose.yml}
backups:
  - {name: base, kind: postgres, service: base, database: app, every: 24h}
`

func resultatSigne(t *testing.T, id *identite.Identite, msgs []map[string]any) Resultat {
	t.Helper()
	for _, msg := range msgs {
		if msg["type"] != "result" {
			continue
		}
		octets, _ := webauthn.Decoder64(msg["result"].(string))
		sig, _ := webauthn.Decoder64(msg["signature"].(string))
		if !identite.VerifierDomaine(id.Public, sig, identite.DomaineResultat, octets) {
			t.Fatal("signature du résultat invalide")
		}
		var r Resultat
		if err := json.Unmarshal(octets, &r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	t.Fatal("aucun résultat")
	return Resultat{}
}

func TestExecuteurSauvegardes(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "compose.yml"), []byte("services: {}\n"), 0o600)
	m, err := manifeste.Analyser([]byte(manifesteSauvExec))
	if err != nil {
		t.Fatal(err)
	}
	id, _ := identite.Creer(filepath.Join(dir, "id.pem"))
	cle, _, _ := secrets.ChargerOuCreer(filepath.Join(dir, "chiffrement.pem"))
	g := &sauvegardes.Gestionnaire{Dossier: filepath.Join(dir, "agent"), Manifeste: m, Base: dir, Cle: cle, Agent: id.Empreinte(), Cmd: dockerSauv{}}
	boite := NouvelleBoite()
	fins := 0
	ex := &Executeur{Identite: id, Boite: boite, Sauvegardes: g, Fin: func() { fins++ }}
	accepte := func(oid, env, action string, v map[string]string) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: oid, Env: env, Action: action}, Action: m.Catalogue()[action], Valeurs: v, SHA256: "ab"}
	}
	if !ex.Prend("core.backup.run") || !ex.Prend("core.backup.test") {
		t.Fatal("Prend")
	}
	// La sauvegarde se signe dans son environnement.
	if err := ex.Reserver(accepte("o0", "preproduction", "core.backup.run", map[string]string{"backup": "base"})); err == nil || !strings.Contains(err.Error(), "se signe en production") {
		t.Fatalf("autre environnement : %v", err)
	}
	a := accepte("o1", "production", "core.backup.run", map[string]string{"backup": "base"})
	if err := ex.Reserver(a); err != nil {
		t.Fatal(err)
	}
	// Une seule opération à la fois par sauvegarde, que l'autre vienne d'un ordre ou du planning.
	if err := ex.Reserver(accepte("o2", "production", "core.backup.test", map[string]string{"backup": "base"})); err == nil || !strings.Contains(err.Error(), "déjà en cours") {
		t.Fatalf("seconde opération : %v", err)
	}
	ex.Lancer(a)
	ex.Attendre()
	r := resultatSigne(t, id, boite.prendre())
	if r.Status != "succeeded" || r.Backup == nil || r.Backup.Copy == nil || r.Backup.Copy.OrderID != "o1" || r.Backup.Trigger != "order" || len(r.Backup.Copy.SHA256) != 64 {
		t.Fatalf("résultat : %+v", r)
	}
	b := accepte("o3", "production", "core.backup.test", map[string]string{"backup": "base"})
	if err := ex.Reserver(b); err != nil {
		t.Fatalf("la place devait être rendue : %v", err)
	}
	ex.Lancer(b)
	ex.Attendre()
	msgs := boite.prendre()
	r = resultatSigne(t, id, msgs)
	if r.Status != "succeeded" || r.Backup.Test == nil || *r.Backup.Test.Tables != 3 || *r.Backup.Test.Rows != 12 || r.Backup.Test.Image != "postgres:16.14-alpine" {
		t.Fatalf("essai : %+v", r.Backup.Test)
	}
	brut, _ := json.Marshal(msgs)
	if strings.Contains(string(brut), "DUMP-EN-CLAIR") {
		t.Fatal("le contenu de la sauvegarde est parti au central")
	}

	// Planning : l'opération faite sans ordre part dans un avis signé, suivi d'un inventaire.
	ex.AvisSauvegardes("backup.run", sauvegardes.Bilan{Name: "base", Kind: "postgres", Trigger: "schedule"}, fmt.Errorf("pg_dump : password=hunter2"))
	msgs = boite.prendre()
	if len(msgs) != 1 || msgs[0]["type"] != "notice" || fins != 3 {
		t.Fatalf("avis : %v (fins %d)", msgs, fins)
	}
	octets, _ := webauthn.Decoder64(msgs[0]["notice"].(string))
	sig, _ := webauthn.Decoder64(msgs[0]["signature"].(string))
	if !identite.VerifierDomaine(id.Public, sig, identite.DomaineAvis, octets) {
		t.Fatal("signature de l'avis invalide")
	}
	var av AvisSauvegarde
	_ = json.Unmarshal(octets, &av)
	if av.Kind != "backup.run" || av.Status != "failed" || av.Env != "production" || av.Project != "essai" || av.Backup.Trigger != "schedule" || strings.Contains(av.Reason, "hunter2") {
		t.Fatalf("avis : %+v", av)
	}
}
