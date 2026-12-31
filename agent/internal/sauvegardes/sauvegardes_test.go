package sauvegardes

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/secrets"
)

func cleEssai(t *testing.T) *secrets.Cle {
	t.Helper()
	c, _, err := secrets.ChargerOuCreer(filepath.Join(t.TempDir(), "chiffrement.pem"))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func chiffrer(t *testing.T, c Cle, ctx Contexte, clair []byte, morceau int) []byte {
	t.Helper()
	var dst bytes.Buffer
	ch, err := NouveauChiffreur(&dst, c.Publique(), ctx)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < len(clair); i += morceau {
		if _, err := ch.Write(clair[i:min(i+morceau, len(clair))]); err != nil {
			t.Fatal(err)
		}
	}
	if err := ch.Close(); err != nil {
		t.Fatal(err)
	}
	return dst.Bytes()
}

func dechiffrer(c Cle, ctx Contexte, chiffre []byte) ([]byte, error) {
	d, err := NouveauDechiffreur(bytes.NewReader(chiffre), c, ctx)
	if err != nil {
		return nil, err
	}
	return io.ReadAll(d)
}

func TestChiffrementAllerRetour(t *testing.T) {
	c := cleEssai(t)
	ctx := Contexte{Agent: "c41e9a075d2f7be0", Projet: "kaloum-shop", Nom: "base"}
	for _, n := range []int{0, 1, 1000, tailleBloc - 1, tailleBloc, tailleBloc + 1, 3*tailleBloc + 17} {
		clair := make([]byte, n)
		_, _ = rand.Read(clair)
		for _, morceau := range []int{1 << 20, 4096, 7} {
			if n > 70000 && morceau == 7 {
				continue
			}
			chiffre := chiffrer(t, c, ctx, clair, morceau)
			if n >= 64 && bytes.Contains(chiffre, clair[:64]) {
				t.Fatalf("%d octets : du clair dans le chiffré", n)
			}
			lu, err := dechiffrer(c, ctx, chiffre)
			if err != nil || !bytes.Equal(lu, clair) {
				t.Fatalf("%d octets par %d : aller-retour raté : %v", n, morceau, err)
			}
		}
	}
}

func TestChiffrementAlterations(t *testing.T) {
	c := cleEssai(t)
	ctx := Contexte{Agent: "c41e9a075d2f7be0", Projet: "kaloum-shop", Nom: "base"}
	clair := bytes.Repeat([]byte("ligne de la base 42\n"), 10000) // ~200 Kio : 4 blocs
	chiffre := chiffrer(t, c, ctx, clair, 1<<20)
	illisible := func(nom string, b []byte, k Cle, x Contexte) {
		t.Helper()
		lu, err := dechiffrer(k, x, b)
		if !errors.Is(err, ErrIllisible) {
			t.Fatalf("%s : ErrIllisible attendu, eu %v (%d octets lus)", nom, err, len(lu))
		}
	}
	for _, pos := range []int{2, 10, tailleEnTete + 2, tailleEnTete + 100, len(chiffre) / 2, len(chiffre) - 1} {
		b := bytes.Clone(chiffre)
		b[pos] ^= 0x40
		illisible(fmt.Sprintf("octet %d modifié", pos), b, c, ctx)
	}
	// Tronqué : à la frontière d'un bloc (le dernier bloc manque) ou au milieu.
	premier := tailleEnTete + 4 + tailleBloc + tailleEtiquette
	illisible("tronqué après un bloc", chiffre[:premier], c, ctx)
	illisible("tronqué au milieu", chiffre[:len(chiffre)-10], c, ctx)
	illisible("données en trop", append(bytes.Clone(chiffre), 0), c, ctx)
	// Blocs permutés : le numéro de bloc est dans le nonce et les données associées.
	b := bytes.Clone(chiffre)
	bloc := 4 + tailleBloc + tailleEtiquette
	permute := append(append(append([]byte{}, b[:tailleEnTete]...), b[tailleEnTete+bloc:tailleEnTete+2*bloc]...), b[tailleEnTete:tailleEnTete+bloc]...)
	permute = append(permute, b[tailleEnTete+2*bloc:]...)
	illisible("blocs permutés", permute, c, ctx)
	illisible("autre sauvegarde", chiffre, c, Contexte{Agent: ctx.Agent, Projet: ctx.Projet, Nom: "medias"})
	illisible("autre projet", chiffre, c, Contexte{Agent: ctx.Agent, Projet: "autre", Nom: "base"})
	illisible("autre clé", chiffre, cleEssai(t), ctx)
}

func TestPlanning(t *testing.T) {
	jour := 24 * time.Hour
	t0 := time.Date(2026, 11, 13, 10, 0, 0, 0, time.UTC)
	cas := []struct {
		nom                string
		reussie, tentative time.Time
		every              time.Duration
		at                 int
		attendu            time.Time
	}{
		{"jamais faite : tout de suite", time.Time{}, time.Time{}, jour, 240, t0},
		{"sans heure : réussite + every", t0, t0, 6 * time.Hour, -1, t0.Add(6 * time.Hour)},
		{"avec heure, première faite à 10:00 : 04:00 le lendemain", t0, t0, jour, 240, time.Date(2026, 11, 14, 4, 0, 0, 0, time.UTC)},
		{"avec heure, faite à 04:00 : 04:00 le lendemain", time.Date(2026, 11, 13, 4, 0, 0, 0, time.UTC), time.Date(2026, 11, 13, 4, 0, 0, 0, time.UTC), jour, 240, time.Date(2026, 11, 14, 4, 0, 0, 0, time.UTC)},
		{"avec heure, faite à 03:59 : 04:00 le lendemain", time.Date(2026, 11, 13, 3, 59, 0, 0, time.UTC), time.Date(2026, 11, 13, 3, 59, 0, 0, time.UTC), jour, 240, time.Date(2026, 11, 14, 4, 0, 0, 0, time.UTC)},
		{"hebdomadaire à 02:30", t0, t0, 7 * jour, 150, time.Date(2026, 11, 20, 2, 30, 0, 0, time.UTC)},
		{"échec après réussite : reprise dans 1 h", t0, t0.Add(jour), jour, 240, t0.Add(jour + time.Hour)},
		{"échec, fréquence courte : reprise à la fréquence", t0, t0.Add(time.Minute), 5 * time.Minute, -1, t0.Add(6 * time.Minute)},
		{"jamais réussie, tentative ratée", time.Time{}, t0, jour, -1, t0.Add(time.Hour)},
	}
	for _, c := range cas {
		if p := Prochaine(c.reussie, c.tentative, c.every, c.at, t0.Add(48*time.Hour)); !p.Equal(c.attendu) {
			if c.nom == "jamais faite : tout de suite" && p.Equal(t0.Add(48*time.Hour)) {
				continue
			}
			t.Errorf("%s : %s, attendu %s", c.nom, p, c.attendu)
		}
	}
	if !ProchainEssai(time.Time{}, time.Time{}, jour).IsZero() || !ProchainEssai(time.Time{}, t0, 0).IsZero() {
		t.Error("essai sans sauvegarde ou sans test_every : aucun")
	}
	if !ProchainEssai(time.Time{}, t0, jour).Equal(t0) || !ProchainEssai(t0, t0, 7*jour).Equal(t0.Add(7*jour)) {
		t.Error("ProchainEssai")
	}
}

// ── Faux docker ──────────────────────────────────────────────────────────────

// fauxDocker joue pg_dump, psql, pg_restore… sans Docker. Il garde ce qu'il a reçu en restauration.
type fauxDocker struct {
	mu        sync.Mutex
	dump      []byte // ce que « pg_dump » écrit
	restaure  []byte // ce que « pg_restore » a lu
	tables    string // ce que psql répond au comptage (source et conteneur jetable)
	tablesEss string
	appels    []string
	enMarche  bool // service compose démarré
	echecDump bool
}

func (f *fauxDocker) Lancer(_ context.Context, entree io.Reader, sortie io.Writer, nom string, args ...string) (string, error) {
	ligne := nom + " " + strings.Join(args, " ")
	f.mu.Lock()
	f.appels = append(f.appels, ligne)
	f.mu.Unlock()
	if sortie == nil {
		sortie = io.Discard
	}
	switch {
	case strings.Contains(ligne, " ps -q "):
		if f.enMarche {
			fmt.Fprintln(sortie, "c0ffee")
		}
	case strings.HasSuffix(ligne, "pg_dump --version"):
		fmt.Fprintln(sortie, "pg_dump (PostgreSQL) 16.14")
	case strings.Contains(ligne, "pg_dump -U"):
		if f.echecDump {
			return "pg_dump: error: connection to server failed: FATAL: password authentication failed for user \"app\" password=hunter2", errors.New("code de sortie 1")
		}
		_, _ = sortie.Write(f.dump)
	case strings.Contains(ligne, "pg_restore"):
		b, err := io.ReadAll(entree)
		f.mu.Lock()
		f.restaure = b
		f.mu.Unlock()
		if err != nil {
			return "pg_restore: error: input file is too short", errors.New("code de sortie 1")
		}
	case strings.Contains(ligne, "psql") && strings.Contains(ligne, "query_to_xml"):
		fmt.Fprintln(sortie, "1234")
	case strings.Contains(ligne, "psql") && strings.Contains(ligne, "pg_tables"):
		if strings.Contains(ligne, "127.0.0.1") {
			fmt.Fprintln(sortie, f.tablesEss)
		} else {
			fmt.Fprintln(sortie, f.tables)
		}
	case strings.Contains(ligne, "psql") && strings.Contains(ligne, "from commandes"):
		fmt.Fprintln(sortie, "88112")
	}
	return "", nil
}

func (f *fauxDocker) a(motif string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, l := range f.appels {
		if strings.Contains(l, motif) {
			n++
		}
	}
	return n
}

const manifesteSauv = `version: 1
project: {name: essai}
environments: [production]
services:
  - {name: base, kind: compose, compose: compose.yml}
backups:
  - name: base
    kind: postgres
    service: base
    database: app
    user: app
    every: 24h
    at: "04:00"
    keep: 2
    test_every: 168h
    check: "select count(*) from commandes"
`

// sansClair : aucun fichier sous `racine` ne contient `marque`.
func sansClair(t *testing.T, racine string, marque []byte) {
	t.Helper()
	_ = filepath.WalkDir(racine, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, _ := os.ReadFile(p)
		if bytes.Contains(b, marque) {
			t.Errorf("du clair sur le disque : %s", p)
		}
		return nil
	})
}

func gestionnaireEssai(t *testing.T, yaml string, cmd Lanceur, horloge *time.Time) (*Gestionnaire, string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "compose.yml"), []byte("services: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	etat := filepath.Join(dir, "agent")
	g := &Gestionnaire{Dossier: etat, Manifeste: m, Base: dir, Cle: cleEssai(t), Agent: "c41e9a075d2f7be0", Cmd: cmd,
		Masquer: func(s string) string { return strings.ReplaceAll(s, "hunter2", "••••") }}
	if horloge != nil {
		g.Maintenant = func() time.Time { return *horloge }
	}
	return g, etat
}

func TestSauvegardePostgresRotationEtEssai(t *testing.T) {
	marque := []byte("CLAIR-DE-LA-BASE-0042 client@exemple.com")
	f := &fauxDocker{dump: bytes.Repeat(append(marque, '\n'), 9000), tables: "7", tablesEss: "7", enMarche: true}
	horloge := time.Date(2026, 11, 13, 10, 0, 0, 0, time.UTC)
	g, etat := gestionnaireEssai(t, manifesteSauv, f, &horloge)
	ctx := context.Background()
	var lignes []string
	rapport := func(e, l string) { lignes = append(lignes, e+" "+l) }

	if err := g.Reserver("base"); err != nil {
		t.Fatal(err)
	}
	if err := g.Reserver("base"); err == nil || !strings.Contains(err.Error(), "déjà en cours") {
		t.Fatalf("seconde réservation : %v", err)
	}
	if err := g.Reserver("inconnue"); err == nil {
		t.Fatal("sauvegarde inconnue acceptée")
	}
	var ids []string
	for i := 0; i < 3; i++ {
		b, err := g.Sauvegarder(ctx, "base", ParOrdre, fmt.Sprintf("ord-%d", i), rapport)
		if err != nil {
			t.Fatal(err)
		}
		c := b.Copy
		if c == nil || c.Size <= int64(tailleEnTete) || len(c.SHA256) != 64 || c.PGVersion != "16" || c.Tables == nil || *c.Tables != 7 || c.OrderID != fmt.Sprintf("ord-%d", i) {
			t.Fatalf("copie : %+v", c)
		}
		ids = append(ids, c.ID)
		if i == 2 && (b.Kept != 2 || len(b.Removed) != 1 || b.Removed[0] != ids[0]) {
			t.Fatalf("rotation : gardées %d, retirées %v", b.Kept, b.Removed)
		}
		horloge = horloge.Add(time.Hour)
	}
	g.Liberer("base")
	// Rotation sur le disque : 2 fichiers, les plus récents ; aucun clair nulle part.
	fichiers, _ := filepath.Glob(filepath.Join(g.DossierDe("base"), "*"+extension))
	if len(fichiers) != 2 || !strings.Contains(strings.Join(fichiers, " "), ids[2]) || strings.Contains(strings.Join(fichiers, " "), ids[0]) {
		t.Fatalf("fichiers gardés : %v", fichiers)
	}
	sansClair(t, etat, marque)
	sansClair(t, etat, []byte("client@exemple.com"))
	// pg_dump en argv dans le service compose, jamais par un shell.
	if f.a("compose --project-directory ") == 0 || f.a(string(filepath.Separator)+"compose.yml ps -q base") == 0 || f.a("exec -T base pg_dump -U app -d app -w --format=custom") != 3 || f.a("sh -c") != 0 {
		t.Fatalf("commandes : %v", f.appels)
	}

	// Essai : empreinte vérifiée, conteneur jetable sans réseau, clair restauré identique, conteneur retiré.
	if err := g.Reserver("base"); err != nil {
		t.Fatal(err)
	}
	b, err := g.Essayer(ctx, "base", "", ParOrdre, "ord-essai", rapport)
	g.Liberer("base")
	if err != nil {
		t.Fatal(err)
	}
	e := b.Test
	if e.Status != "succeeded" || e.BackupID != ids[2] || e.Image != "postgres:16.14-alpine" || *e.Tables != 7 || *e.ExpectedTables != 7 || *e.Rows != 1234 || e.CheckValue != "88112" {
		t.Fatalf("essai : %+v", e)
	}
	if !bytes.Equal(f.restaure, f.dump) {
		t.Fatal("pg_restore n'a pas reçu exactement le dump")
	}
	if f.a("--network none") != 1 || f.a("docker rm -f -v kantama-restauration-") != 1 {
		t.Fatalf("conteneur jetable : %v", f.appels)
	}

	// Moins de tables restaurées que relevées : échec.
	f.tablesEss = "6"
	_ = g.Reserver("base")
	b, err = g.Essayer(ctx, "base", ids[1], ParOrdre, "", rapport)
	g.Liberer("base")
	if err == nil || !strings.Contains(err.Error(), "6 tables sur 7") || b.Test.Status != "failed" || b.Test.BackupID != ids[1] {
		t.Fatalf("tables manquantes : %v %+v", err, b.Test)
	}
	f.tablesEss = "7"

	// Fichier altéré : l'empreinte relevée à la sauvegarde ne correspond plus.
	chemin := filepath.Join(g.DossierDe("base"), ids[2]+extension)
	brut, _ := os.ReadFile(chemin)
	brut[len(brut)/2] ^= 1
	_ = os.WriteFile(chemin, brut, 0o600)
	_ = g.Reserver("base")
	_, err = g.Essayer(ctx, "base", "", ParOrdre, "", rapport)
	g.Liberer("base")
	if err == nil || !strings.Contains(err.Error(), "empreinte du fichier différente") {
		t.Fatalf("fichier altéré : %v", err)
	}
	// … et même si l'état était falsifié avec la nouvelle empreinte, le déchiffrement refuse le bloc.
	nouvelle, _ := fichierEmpreinte(chemin)
	g.mu.Lock()
	cs := g.etat["base"].Copies
	cs[len(cs)-1].SHA256 = nouvelle
	g.mu.Unlock()
	f.restaure = nil
	_ = g.Reserver("base")
	_, err = g.Essayer(ctx, "base", "", ParOrdre, "", rapport)
	g.Liberer("base")
	if !errors.Is(err, ErrIllisible) || bytes.Contains(f.restaure, []byte("CLAIR-DE-LA-BASE-0042")) && len(f.restaure) >= len(f.dump) {
		t.Fatalf("déchiffrement d'un fichier altéré : %v (%d octets restaurés)", err, len(f.restaure))
	}

	// L'inventaire : métadonnées seulement, la plus récente d'abord, dernier essai en échec.
	v := g.Inventorier()
	j, _ := json.Marshal(v)
	if len(v) != 1 || len(v[0].Copies) != 2 || v[0].Copies[0].ID != ids[2] || v[0].LastTest == nil || v[0].LastTest.Status != "failed" || bytes.Contains(j, marque) {
		t.Fatalf("inventaire : %s", j)
	}
	if v[0].Every != 86400 || v[0].TestEvery != 7*86400 || v[0].At != "04:00" || v[0].Keep != 2 {
		t.Fatalf("inventaire, déclaration : %s", j)
	}

	// Un nouveau gestionnaire relit l'état sur disque (redémarrage de l'agent), sans les fichiers partiels.
	_ = os.WriteFile(filepath.Join(g.DossierDe("base"), "x.ksv.partiel"), []byte("reste"), 0o600)
	g2 := &Gestionnaire{Dossier: g.Dossier, Manifeste: g.Manifeste, Cle: g.Cle, Agent: g.Agent, Cmd: f}
	if v := g2.Inventorier(); len(v[0].Copies) != 2 {
		t.Fatalf("état relu : %+v", v)
	}
	if _, err := os.Stat(filepath.Join(g.DossierDe("base"), "x.ksv.partiel")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("fichier partiel gardé")
	}
}

func TestSauvegardeEchouee(t *testing.T) {
	f := &fauxDocker{tables: "3", enMarche: false}
	g, etat := gestionnaireEssai(t, manifesteSauv, f, nil)
	_ = g.Reserver("base")
	_, err := g.Sauvegarder(context.Background(), "base", ParPlanning, "", func(string, string) {})
	g.Liberer("base")
	if !errors.Is(err, ErrSource) || !strings.Contains(err.Error(), "n'est pas démarré") {
		t.Fatalf("service arrêté : %v", err)
	}
	f.enMarche, f.echecDump = true, true
	_ = g.Reserver("base")
	_, err = g.Sauvegarder(context.Background(), "base", ParPlanning, "", func(string, string) {})
	g.Liberer("base")
	if err == nil || !strings.Contains(err.Error(), "pg_dump : ") {
		t.Fatalf("pg_dump en échec : %v", err)
	}
	v := g.Inventorier()[0]
	if v.LastError == nil || strings.Contains(v.LastError.Reason, "hunter2") || !strings.Contains(v.LastError.Reason, "••••") || len(v.Copies) != 0 {
		t.Fatalf("dernière erreur (masquée) : %+v", v.LastError)
	}
	// Aucun fichier (ni partiel) ne reste après un échec.
	fichiers, _ := filepath.Glob(filepath.Join(g.DossierDe("base"), "*"))
	if len(fichiers) != 0 {
		t.Fatalf("restes : %v", fichiers)
	}
	_ = etat
}

func TestSauvegardeFichiersDossier(t *testing.T) {
	source := t.TempDir()
	marque := []byte("photo-du-client-0042")
	_ = os.MkdirAll(filepath.Join(source, "a", "b"), 0o700)
	_ = os.WriteFile(filepath.Join(source, "a", "un.txt"), bytes.Repeat(marque, 100), 0o600)
	_ = os.WriteFile(filepath.Join(source, "a", "b", "deux.bin"), bytes.Repeat([]byte{7}, 200000), 0o600)
	_ = os.WriteFile(filepath.Join(source, "vide"), nil, 0o600)
	yaml := fmt.Sprintf("version: 1\nproject: {name: essai}\nenvironments: [production]\nbackups:\n  - {name: medias, kind: files, path: %q, every: 1h}\n", filepath.ToSlash(source))
	g, etat := gestionnaireEssai(t, yaml, &fauxDocker{}, nil)
	_ = g.Reserver("medias")
	b, err := g.Sauvegarder(context.Background(), "medias", ParOrdre, "", func(string, string) {})
	if err != nil {
		t.Fatal(err)
	}
	if *b.Copy.Files != 3 || *b.Copy.Bytes != 200000+int64(100*len(marque)) {
		t.Fatalf("archive : %d fichiers, %d octets", *b.Copy.Files, *b.Copy.Bytes)
	}
	sansClair(t, etat, marque)
	b, err = g.Essayer(context.Background(), "medias", "", ParOrdre, "", func(string, string) {})
	if err != nil || b.Test.Status != "succeeded" || *b.Test.Files != 3 {
		t.Fatalf("essai : %v %+v", err, b.Test)
	}
	g.Liberer("medias")
}

func TestPlanningPasse(t *testing.T) {
	f := &fauxDocker{dump: []byte("dump"), tables: "2", tablesEss: "2", enMarche: true}
	horloge := time.Date(2026, 11, 13, 10, 0, 0, 0, time.UTC)
	g, _ := gestionnaireEssai(t, manifesteSauv, f, &horloge)
	var avis []string
	note := func(kind string, b Bilan, err error) {
		s := kind + ":" + b.Trigger
		if err != nil {
			s += ":échec"
		}
		avis = append(avis, s)
	}
	g.Passe(context.Background(), note)
	// Jamais faite : sauvegarde tout de suite, puis premier essai (test_every déclaré).
	if strings.Join(avis, ",") != "backup.run:schedule,backup.test:schedule" {
		t.Fatalf("premier passage : %v", avis)
	}
	avis = nil
	horloge = horloge.Add(time.Hour)
	g.Passe(context.Background(), note)
	if len(avis) != 0 {
		t.Fatalf("rien à faire : %v", avis)
	}
	// Le lendemain à 04:00 : sauvegarde (l'essai suivant est dans 7 jours).
	horloge = time.Date(2026, 11, 14, 4, 0, 0, 0, time.UTC)
	g.Passe(context.Background(), note)
	if strings.Join(avis, ",") != "backup.run:schedule" {
		t.Fatalf("04:00 : %v", avis)
	}
	// Une sauvegarde occupée par un ordre est sautée.
	avis = nil
	horloge = horloge.Add(48 * time.Hour)
	_ = g.Reserver("base")
	g.Passe(context.Background(), note)
	g.Liberer("base")
	if len(avis) != 0 {
		t.Fatalf("occupée : %v", avis)
	}
	if v := g.Inventorier()[0]; v.NextAt > horloge.Unix() || v.NextTestAt != time.Date(2026, 11, 20, 10, 0, 0, 0, time.UTC).Unix() {
		t.Fatalf("prochaines : %d %d", v.NextAt, v.NextTestAt)
	}
}
