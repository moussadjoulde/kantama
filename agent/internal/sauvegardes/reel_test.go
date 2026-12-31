package sauvegardes

// Essai RÉEL (Docker requis) : KANTAMA_DOCKER=1 go test ./internal/sauvegardes/ -run Reel -v
//
// Crée sa propre base PostgreSQL (projet compose « kantama-essai-<KANTAMA_ESSAI>-sauv », image
// postgres:16.14-alpine) et son propre volume, les remplit de données d'essai, puis : sauvegarde réelle
// (pg_dump dans le conteneur, chiffrée au fil de l'eau), restauration d'essai réussie dans un conteneur
// jetable sans réseau, puis une sauvegarde corrompue → essai en échec, et le volume. Tout est retiré à la fin.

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

	"kantama/agent/internal/manifeste"
)

func dockerReel(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("docker", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("docker %s : %v\n%s", strings.Join(args, " "), err, out)
	}
	return string(out)
}

func restesJetables(t *testing.T, agent string) []string {
	t.Helper()
	return strings.Fields(dockerReel(t, "ps", "-aq", "--filter", "label=kantama.restauration="+agent))
}

func TestSauvegardesReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai réel : KANTAMA_DOCKER=1")
	}
	suffixe := os.Getenv("KANTAMA_ESSAI")
	if suffixe == "" {
		suffixe = "go"
	}
	projet := "kantama-essai-" + suffixe + "-sauv"
	volume := "kantama-essai-" + suffixe + "-medias"
	dir := t.TempDir()
	compose := filepath.Join(dir, "compose.yml")
	contenu := fmt.Sprintf(`name: %s
services:
  base:
    image: postgres:16.14-alpine
    environment: {POSTGRES_USER: app, POSTGRES_PASSWORD: mot-de-passe-essai, POSTGRES_DB: app}
`, projet)
	if err := os.WriteFile(compose, []byte(contenu), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = exec.Command("docker", "compose", "-f", compose, "down", "-v", "-t", "0", "--remove-orphans").Run()
		_ = exec.Command("docker", "volume", "rm", "-f", volume).Run()
	})
	dockerReel(t, "compose", "-f", compose, "up", "-d", "--quiet-pull")
	// Prêt quand le serveur définitif écoute en TCP (le serveur d'initialisation n'écoute que le socket).
	fin := time.Now().Add(90 * time.Second)
	for exec.Command("docker", "compose", "-f", compose, "exec", "-T", "base", "pg_isready", "-h", "127.0.0.1", "-U", "app", "-q").Run() != nil {
		if time.Now().After(fin) {
			t.Fatal("la base d'essai n'a pas démarré")
		}
		time.Sleep(500 * time.Millisecond)
	}
	const marque = "MARQUE-CLAIR-B5"
	sql := `create table commandes (id serial primary key, client text not null, montant bigint);
insert into commandes (client, montant) select 'client-' || g || '@exemple.com ` + marque + `', g * 1000 from generate_series(1, 5000) g;
create table produits (id serial primary key, nom text);
insert into produits (nom) select 'produit ' || g from generate_series(1, 250) g;
create table journal_vide (id int);
-- Comme la production KALOUM-SHOP : un rôle cité par une politique RLS (sans lui, pg_restore échoue).
create role cloison nologin;
alter table commandes enable row level security;
create policy cloison_client on commandes to cloison using (client like 'client-%');`
	dockerReel(t, "compose", "-f", compose, "exec", "-T", "base", "psql", "-U", "app", "-d", "app", "-v", "ON_ERROR_STOP=1", "-q", "-c", sql)
	// Volume d'essai : quelques fichiers (dont un contenant la marque).
	dockerReel(t, "volume", "create", volume)
	dockerReel(t, "run", "--rm", "-v", volume+":/d", ImageOutilDef, "sh", "-c",
		"mkdir -p /d/photos && echo "+marque+" > /d/photos/a.txt && head -c 300000 /dev/urandom > /d/photos/b.bin && echo bonjour > /d/c.txt")

	yaml := fmt.Sprintf(`version: 1
project: {name: essai}
environments: [production]
services:
  - {name: base, kind: compose, compose: %q}
backups:
  - name: base
    kind: postgres
    service: base
    database: app
    user: app
    every: 24h
    keep: 3
    check: "select count(*) from commandes"
  - {name: medias, kind: files, volume: %s, every: 24h}
`, filepath.ToSlash(compose), volume)
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	etat := filepath.Join(dir, "agent")
	g := &Gestionnaire{Dossier: etat, Manifeste: m, Base: dir, Cle: cleEssai(t), Agent: "essai" + suffixe, Cmd: Systeme{}}
	ctx := context.Background()
	var deroule []string
	rapport := func(e, l string) {
		deroule = append(deroule, e+" · "+l)
		t.Logf("%-12s %s", e, l)
	}

	// 1. Sauvegarde réelle.
	_ = g.Reserver("base")
	b, err := g.Sauvegarder(ctx, "base", ParOrdre, "ord-reel", rapport)
	g.Liberer("base")
	if err != nil {
		t.Fatal(err)
	}
	c := b.Copy
	if c.PGVersion != "16" || c.Tables == nil || *c.Tables != 3 || c.Size < 1000 {
		t.Fatalf("copie : %+v", c)
	}
	sansClair(t, etat, []byte(marque))
	sansClair(t, etat, []byte("@exemple.com"))
	sansClair(t, etat, []byte("PGDMP")) // en-tête d'un dump au format custom : jamais en clair sur le disque

	// 2. Restauration d'essai réussie : 3 tables, 5 250 lignes exactes, requête témoin.
	_ = g.Reserver("base")
	b, err = g.Essayer(ctx, "base", "", ParOrdre, "ord-essai", rapport)
	g.Liberer("base")
	if err != nil {
		t.Fatalf("essai : %v\n%s", err, strings.Join(deroule, "\n"))
	}
	e := b.Test
	if e.Status != "succeeded" || *e.Tables != 3 || *e.ExpectedTables != 3 || *e.Rows != 5250 || e.CheckValue != "5000" || e.Image != "postgres:16.14-alpine" {
		t.Fatalf("essai : %+v", e)
	}
	if r := restesJetables(t, g.Agent); len(r) != 0 {
		t.Fatalf("conteneur jetable resté : %v", r)
	}

	// 3. Sauvegarde corrompue (un octet au milieu) : l'essai échoue, le conteneur ne reste pas.
	chemin := filepath.Join(g.DossierDe("base"), c.ID+extension)
	brut, _ := os.ReadFile(chemin)
	brut[len(brut)/2] ^= 0x20
	if err := os.WriteFile(chemin, brut, 0o600); err != nil {
		t.Fatal(err)
	}
	_ = g.Reserver("base")
	b, err = g.Essayer(ctx, "base", "", ParOrdre, "ord-corrompue", rapport)
	g.Liberer("base")
	if err == nil || !strings.Contains(err.Error(), "empreinte du fichier différente") || b.Test.Status != "failed" {
		t.Fatalf("sauvegarde corrompue : %v", err)
	}
	// Même avec une empreinte « recalée » (état falsifié), le déchiffrement refuse le bloc altéré :
	// la restauration s'arrête avant d'avoir reçu les données altérées.
	nouvelle, _ := fichierEmpreinte(chemin)
	g.mu.Lock()
	cs := g.etat["base"].Copies
	cs[len(cs)-1].SHA256 = nouvelle
	g.mu.Unlock()
	_ = g.Reserver("base")
	b, err = g.Essayer(ctx, "base", "", ParOrdre, "ord-corrompue-2", rapport)
	g.Liberer("base")
	if !errors.Is(err, ErrIllisible) || b.Test.Status != "failed" {
		t.Fatalf("bloc altéré : %v", err)
	}
	t.Logf("essai de la sauvegarde corrompue : %v", err)
	if r := restesJetables(t, g.Agent); len(r) != 0 {
		t.Fatalf("conteneur jetable resté après l'échec : %v", r)
	}

	// 4. Volume Docker : archive lue en lecture seule, chiffrée, relue en entier à l'essai.
	_ = g.Reserver("medias")
	b, err = g.Sauvegarder(ctx, "medias", ParPlanning, "", rapport)
	if err != nil {
		t.Fatal(err)
	}
	if *b.Copy.Files != 3 || *b.Copy.Bytes != int64(300000+len(marque)+1+len("bonjour")+1) {
		t.Fatalf("volume : %d fichiers, %d octets", *b.Copy.Files, *b.Copy.Bytes)
	}
	b, err = g.Essayer(ctx, "medias", "", ParPlanning, "", rapport)
	g.Liberer("medias")
	if err != nil || *b.Test.Files != 3 {
		t.Fatalf("essai du volume : %v", err)
	}
	sansClair(t, etat, []byte(marque))
	if bytes.Contains([]byte(strings.Join(deroule, "\n")), []byte(marque)) {
		t.Fatal("la marque est passée dans le déroulé")
	}
}
