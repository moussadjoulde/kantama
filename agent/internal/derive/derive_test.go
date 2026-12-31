package derive

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/webauthn"
)

// ── Docker factice ────────────────────────────────────────────────────────────

type conteneurFaux struct {
	ID, Nom, ImageRef, ImageID, Debut, Politique string
	Etiquettes                                   map[string]string
	Env                                          []string
	Redemarrages                                 int
	Marche                                       bool
}

type dockerFaux struct {
	mu         sync.Mutex
	conteneurs []*conteneurFaux
	appels     []string
}

func (d *dockerFaux) Lancer(_ context.Context, args ...string) ([]byte, []byte, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.appels = append(d.appels, strings.Join(args, " "))
	switch {
	case args[0] == "ps":
		var b bytes.Buffer
		for _, c := range d.conteneurs {
			var et []string
			for k, v := range c.Etiquettes {
				et = append(et, k+"="+v)
			}
			sort.Strings(et)
			l, _ := json.Marshal(map[string]string{"ID": c.ID, "Names": c.Nom, "Labels": strings.Join(et, ",")})
			b.Write(append(l, '\n'))
		}
		return b.Bytes(), nil, nil
	case args[0] == "inspect":
		var l []map[string]any
		for _, id := range args[1:] {
			for _, c := range d.conteneurs {
				if c.ID == id {
					etat := "exited"
					if c.Marche {
						etat = "running"
					}
					l = append(l, map[string]any{"Id": c.ID, "Name": "/" + c.Nom, "Image": c.ImageID, "RestartCount": c.Redemarrages,
						"State":      map[string]any{"Status": etat, "Running": c.Marche, "StartedAt": c.Debut},
						"Config":     map[string]any{"Image": c.ImageRef, "Env": c.Env, "Labels": c.Etiquettes},
						"HostConfig": map[string]any{"RestartPolicy": map[string]any{"Name": c.Politique}}})
				}
			}
		}
		data, _ := json.Marshal(l)
		return data, nil, nil
	case args[0] == "image" && args[1] == "inspect":
		var l []map[string]any
		for _, id := range args[2:] {
			l = append(l, map[string]any{"Id": id, "RepoDigests": []string{"busybox@sha256:" + strings.Repeat("ab", 32)}, "Created": "2026-10-01T10:00:00Z", "Os": "linux", "Architecture": "amd64"})
		}
		data, _ := json.Marshal(l)
		return data, nil, nil
	case args[0] == "cp":
		var b bytes.Buffer
		tw := tar.NewWriter(&b)
		contenu := "PRETTY_NAME=\"Alpine Linux v3.20\"\nID=alpine\nVERSION_ID=3.20.3\n"
		_ = tw.WriteHeader(&tar.Header{Name: "os-release", Mode: 0o644, Size: int64(len(contenu)), Typeflag: tar.TypeReg})
		_, _ = tw.Write([]byte(contenu))
		_ = tw.Close()
		return b.Bytes(), nil, nil
	}
	return nil, []byte("commande inconnue"), fmt.Errorf("commande factice inconnue : %v", args)
}

func (d *dockerFaux) trouver(nom string) *conteneurFaux {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, c := range d.conteneurs {
		if c.Nom == nom {
			return c
		}
	}
	return nil
}

func (d *dockerFaux) modifier(nom string, f func(c *conteneurFaux)) {
	c := d.trouver(nom)
	d.mu.Lock()
	defer d.mu.Unlock()
	f(c)
}

// ── Banc ─────────────────────────────────────────────────────────────────────

const manifesteDerive = `version: 1
project: {name: boutique}
environments: [production]
services:
  - {name: api, kind: compose, compose: compose.yml}
  - name: web
    kind: app
    deploy: {repo: /tmp/depot, branch: main, port: 3000}
`

type banc struct {
	t       *testing.T
	dossier string
	base    string
	docker  *dockerFaux
	s       *Surveillant
	avis    []map[string]any
	mu      sync.Mutex
	horloge time.Time
	id      *identite.Identite
}

func nouveauBanc(t *testing.T) *banc {
	t.Helper()
	dossier, base := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(base, "kantama.yaml"), []byte(manifesteDerive), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "compose.yml"), []byte("services:\n  api:\n    image: busybox:1.37.0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dossier, "confiance.json"), []byte(`{"version":1,"keys":[{"id":"cle-du-proprietaire-0001","alg":-7,"public_key":"x","label":"PC"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Charger(filepath.Join(base, "kantama.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	id, err := identite.Creer(filepath.Join(dossier, "identite.pem"))
	if err != nil {
		t.Fatal(err)
	}
	compose := filepath.Join(base, "compose.yml")
	d := &dockerFaux{conteneurs: []*conteneurFaux{{
		ID: strings.Repeat("a", 64), Nom: "boutique-api-1", ImageRef: "busybox:1.37.0", ImageID: "sha256:" + strings.Repeat("1", 64),
		Debut: "2026-11-17T08:00:00.000000000Z", Politique: "unless-stopped", Marche: true,
		Env:        []string{"PATH=/bin", "DATABASE_URL=postgres://u:mot-de-passe-tres-secret@db/x", "MODE=prod"},
		Etiquettes: map[string]string{"com.docker.compose.service": "api", "com.docker.compose.project.config_files": compose, "com.docker.compose.container-number": "1"},
	}}}
	b := &banc{t: t, dossier: dossier, base: base, docker: d, horloge: time.Unix(1_800_000_000, 0), id: id}
	b.s = &Surveillant{Dossier: dossier, Manifeste: m, CheminManifeste: filepath.Join(base, "kantama.yaml"), Base: base, EnService: "en-service", Docker: d,
		Identite: id, Confirmation: -1, Maintenant: func() time.Time { return b.horloge },
		Envoyer: func(msg map[string]any) {
			b.mu.Lock()
			defer b.mu.Unlock()
			b.avis = append(b.avis, msg)
		}}
	return b
}

// avisSignes : les avis reçus depuis le dernier appel, signature vérifiée (domaine kantama/avis/v1).
func (b *banc) avisSignes() []Avis {
	b.t.Helper()
	b.mu.Lock()
	defer b.mu.Unlock()
	var l []Avis
	for _, msg := range b.avis {
		octets, _ := webauthn.Decoder64(msg["notice"].(string))
		sig, _ := webauthn.Decoder64(msg["signature"].(string))
		if !ed25519.Verify(b.id.Public, append(append([]byte(identite.DomaineAvis), 0), octets...), sig) {
			b.t.Fatalf("avis mal signé : %s", octets)
		}
		if strings.Contains(string(octets), "mot-de-passe-tres-secret") || strings.Contains(string(octets), "postgres://") {
			b.t.Fatalf("une valeur de variable est sortie dans un avis : %s", octets)
		}
		var a Avis
		if err := json.Unmarshal(octets, &a); err != nil {
			b.t.Fatal(err)
		}
		l = append(l, a)
	}
	b.avis = nil
	return l
}

func (b *banc) passer() []Ecart {
	b.horloge = b.horloge.Add(time.Minute)
	return b.s.Passer(context.Background())
}

func controles(l []Ecart) string {
	var x []string
	for _, e := range l {
		x = append(x, e.Subject+":"+e.Check)
	}
	return strings.Join(x, " ")
}

// ── Essais ───────────────────────────────────────────────────────────────────

func TestReferenceInitialePuisAucuneDerive(t *testing.T) {
	b := nouveauBanc(t)
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("premier passage : %s", controles(l))
	}
	if l := b.passer(); len(l) != 0 || len(b.avisSignes()) != 0 {
		t.Fatalf("second passage : %s", controles(l))
	}
	inv := b.s.Inventaire()
	if inv["last_check"] == nil || inv["state"] == nil || inv["reference"].(RefEtat).Origin != "initial" {
		t.Fatalf("inventaire : %v", inv)
	}
	// Attestation signée du passage.
	octets, _ := webauthn.Decoder64(inv["state"].(string))
	sig, _ := webauthn.Decoder64(inv["signature"].(string))
	if !ed25519.Verify(b.id.Public, append(append([]byte(identite.DomaineAvis), 0), octets...), sig) || !strings.Contains(string(octets), `"kind":"drift.state"`) {
		t.Fatalf("attestation : %s", octets)
	}
	// Images : système de base lu sans réseau, empreintes de registre.
	im := b.s.Images()
	if len(im) != 1 || im[0].OS == nil || im[0].OS.ID != "alpine" || im[0].Created == "" || len(im[0].Digests) != 1 {
		t.Fatalf("images : %+v", im)
	}
	sel, _ := os.ReadFile(filepath.Join(b.dossier, FichierSel))
	ref, _ := os.ReadFile(filepath.Join(b.dossier, Fichier))
	if strings.Contains(string(ref), "mot-de-passe") || strings.Contains(string(ref), string(sel)) {
		t.Fatal("la référence garde une valeur ou le sel")
	}
}

func TestImageChangeeAvisSigne(t *testing.T) {
	b := nouveauBanc(t)
	b.passer()
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
		c.ID, c.ImageID, c.ImageRef, c.Debut = strings.Repeat("b", 64), "sha256:"+strings.Repeat("2", 64), "busybox:1.36", "2026-11-17T09:00:00Z"
	})
	l := b.passer()
	if controles(l) != "compose/api:container compose/api:image" {
		t.Fatalf("écarts : %s", controles(l))
	}
	avis := b.avisSignes()
	if len(avis) != 2 || avis[0].Status != "open" || avis[0].Kind != "drift" || avis[1].Expected["image_id"] != "sha256:"+strings.Repeat("1", 64) ||
		avis[1].Actual["image_id"] != "sha256:"+strings.Repeat("2", 64) || avis[1].Severity != GraviteAlerte {
		t.Fatalf("avis : %+v", avis)
	}
	// Pas d'avis répété tant que l'état ne change pas.
	if b.passer(); len(b.avisSignes()) != 0 {
		t.Fatal("avis répété")
	}
	// Retour à l'image signée (conteneur d'origine) : fin de dérive signée.
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
		c.ID, c.ImageID, c.ImageRef, c.Debut = strings.Repeat("a", 64), "sha256:"+strings.Repeat("1", 64), "busybox:1.37.0", "2026-11-17T08:00:00.000000000Z"
	})
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("après retour : %s", controles(l))
	}
	fin := b.avisSignes()
	if len(fin) != 2 || fin[0].Status != "resolved" || fin[0].Resolution != "observed" {
		t.Fatalf("fin : %+v", fin)
	}
}

// core.service.recreate : nouveau conteneur sur une nouvelle image, par ordre signé → la référence suit (conteneur et
// image), aucune dérive « remplacé hors de Kantama » ni « image changée ».
func TestRecreationSigneePasUneDerive(t *testing.T) {
	b := nouveauBanc(t)
	b.passer()
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
		c.ID, c.ImageID, c.ImageRef, c.Debut = strings.Repeat("c", 64), "sha256:"+strings.Repeat("3", 64), "busybox:1.37.1", "2026-11-17T10:00:00Z"
	})
	b.s.Apres(context.Background(), manifeste.ActionRecreer, "production", map[string]string{"service": "api"}, "ord_recreation_000001")
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("dérive après une recréation signée : %s", controles(l))
	}
	// Témoin : le même remplacement SANS ordre est bien une dérive.
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
		c.ID, c.ImageID, c.ImageRef, c.Debut = strings.Repeat("d", 64), "sha256:"+strings.Repeat("4", 64), "busybox:1.38", "2026-11-17T11:00:00Z"
	})
	if l := b.passer(); controles(l) != "compose/api:container compose/api:image" {
		t.Fatalf("témoin : %s", controles(l))
	}
}

func TestRedemarrageManuelMaisPasParLaPolitique(t *testing.T) {
	b := nouveauBanc(t)
	b.passer()
	// Docker relance le conteneur (politique « restart ») : le compteur augmente, pas de dérive.
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) { c.Debut, c.Redemarrages = "2026-11-17T08:30:00Z", 1 })
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("redémarrage par la politique : %s", controles(l))
	}
	// `docker restart` à la main : heure de démarrage changée, compteur inchangé.
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) { c.Debut = "2026-11-17T09:15:00Z" })
	l := b.passer()
	if controles(l) != "compose/api:restart" {
		t.Fatalf("redémarrage à la main : %s", controles(l))
	}
	// Redémarrage par un ordre signé (core.service.restart) : la référence suit, la dérive est close par l'ordre.
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) { c.Debut = "2026-11-17T09:20:00Z" })
	b.s.Apres(context.Background(), "core.service.restart", "production", map[string]string{"service": "api"}, "ord_redemarrage_00001")
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("après l'ordre : %s", controles(l))
	}
	avis := b.avisSignes()
	if len(avis) != 2 || avis[1].Status != "resolved" || avis[1].Resolution != "order" || avis[1].OrderID != "ord_redemarrage_00001" {
		t.Fatalf("avis : %+v", avis)
	}
}

func TestDemarrageDuServeurPasUneDerive(t *testing.T) {
	b := nouveauBanc(t)
	boot := int64(0)
	b.s.DemarrageMachine = func() int64 { return boot }
	b.passer()
	d, _ := time.Parse(time.RFC3339, "2026-11-17T10:00:00Z")
	boot = d.Unix() - 30
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) { c.Debut = "2026-11-17T10:00:00Z" })
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("redémarrage du serveur : %s", controles(l))
	}
}

func TestVariablesChangeesSansValeur(t *testing.T) {
	b := nouveauBanc(t)
	b.passer()
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
		c.Env = []string{"PATH=/bin", "DATABASE_URL=postgres://u:autre-mot-de-passe-tres-secret@db/x", "DEBUG=1"}
	})
	l := b.passer()
	if controles(l) != "compose/api:env" {
		t.Fatalf("écarts : %s", controles(l))
	}
	a := l[0].Actual
	if fmt.Sprint(a["changed"]) != "[DATABASE_URL]" || fmt.Sprint(a["added"]) != "[DEBUG]" || fmt.Sprint(a["removed"]) != "[MODE]" {
		t.Fatalf("noms : %v", a)
	}
	inv, _ := json.Marshal(b.s.Inventaire())
	if strings.Contains(string(inv), "mot-de-passe") {
		t.Fatal("valeur dans l'inventaire")
	}
	b.avisSignes() // vérifie l'absence de valeur dans chaque avis signé
}

func TestFichiersDeConfianceEtDePolitique(t *testing.T) {
	b := nouveauBanc(t)
	b.passer()
	_ = os.WriteFile(filepath.Join(b.dossier, "confiance.json"), []byte(`{"version":1,"keys":[{"id":"cle-du-proprietaire-0001","alg":-7,"public_key":"x","label":"PC"},{"id":"cle-glissee-a-la-main","alg":-7,"public_key":"y","label":"?"}]}`), 0o600)
	_ = os.WriteFile(filepath.Join(b.dossier, "politique.json"), []byte(`{"version":1}`), 0o600)
	_ = os.WriteFile(filepath.Join(b.base, "compose.yml"), []byte("services:\n  api:\n    image: busybox:latest\n"), 0o600)
	l := b.passer()
	if controles(l) != "compose-file/compose.yml:content policy:content trust:content" {
		t.Fatalf("écarts : %s", controles(l))
	}
	for _, e := range l {
		want := GraviteAlerte
		if e.Subject != "compose-file/compose.yml" {
			want = GravitePanne
		}
		if e.Severity != want {
			t.Fatalf("%s : gravité %s", e.Subject, e.Severity)
		}
	}
	if fmt.Sprint(l[2].Actual["added_keys"]) != "[cle-glissee-a-la]" {
		t.Fatalf("passkey ajoutée : %v", l[2].Actual)
	}
	// Un ordre de politique signé reprend la référence de la politique (pas celle de la confiance).
	b.s.Apres(context.Background(), "core.policy.set", "production", nil, "ord_politique_0000001")
	if l := b.passer(); controles(l) != "compose-file/compose.yml:content trust:content" {
		t.Fatalf("après l'ordre de politique : %s", controles(l))
	}
}

func TestManifesteModifie(t *testing.T) {
	b := nouveauBanc(t)
	b.passer()
	_ = os.WriteFile(filepath.Join(b.base, "kantama.yaml"), []byte(manifesteDerive+"actions: []\n"), 0o600)
	l := b.passer()
	if controles(l) != "manifest:content" || l[0].Actual["running"] != "en-service" {
		t.Fatalf("écarts : %s %v", controles(l), l)
	}
}

func deploiements(t *testing.T, dossier, conteneur, imageID, ordre string) {
	t.Helper()
	data, _ := json.Marshal(map[string]any{"production/web": map[string]any{"current": map[string]any{
		"commit": strings.Repeat("c", 40), "image": "kantama/boutique-web:cccccccccccc", "image_id": imageID, "conteneur": conteneur, "at": 1, "order_id": ordre}, "previous": nil}})
	if err := os.WriteFile(filepath.Join(dossier, "deploiements.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestServiceAppEtConteneurInconnu(t *testing.T) {
	b := nouveauBanc(t)
	app := &conteneurFaux{ID: strings.Repeat("d", 64), Nom: "kantama-boutique-production-web-cccc", ImageRef: "kantama/boutique-web:cccccccccccc", ImageID: "sha256:" + strings.Repeat("3", 64),
		Debut: "2026-11-17T08:00:00Z", Politique: "unless-stopped", Marche: true, Env: []string{"PATH=/bin"},
		Etiquettes: map[string]string{"kantama.projet": "boutique", "kantama.env": "production", "kantama.service": "web"}}
	b.docker.conteneurs = append(b.docker.conteneurs, app,
		&conteneurFaux{ID: strings.Repeat("e", 64), Nom: "previsu", ImageID: "sha256:" + strings.Repeat("4", 64), Marche: true,
			Etiquettes: map[string]string{"kantama.projet": "boutique", "kantama.service": "web", "kantama.preview": "feature-x"}})
	deploiements(t, b.dossier, app.Nom, app.ImageID, "ord_deploiement_00001")
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("après un déploiement signé : %s", controles(l))
	}
	// Quelqu'un relance le conteneur avec une autre image, sous le même nom.
	b.docker.modifier(app.Nom, func(c *conteneurFaux) {
		c.ID, c.ImageID, c.Debut = strings.Repeat("f", 64), "sha256:"+strings.Repeat("5", 64), "2026-11-17T09:00:00Z"
	})
	l := b.passer()
	if controles(l) != "app/production/web:container app/production/web:image" || l[1].Expected["commit"] != strings.Repeat("c", 40) {
		t.Fatalf("écarts : %s %v", controles(l), l)
	}
	// Un conteneur étiqueté au nom du projet, que l'agent n'a pas mis en ligne.
	b.docker.conteneurs = append(b.docker.conteneurs, &conteneurFaux{ID: strings.Repeat("9", 64), Nom: "pirate", ImageID: "sha256:" + strings.Repeat("6", 64), Marche: true,
		Etiquettes: map[string]string{"kantama.projet": "boutique", "kantama.service": "web"}})
	if l := b.passer(); controles(l) != "app/production/web:container app/production/web:image container/pirate:unknown" {
		t.Fatalf("conteneur inconnu : %s", controles(l))
	}
	// Un nouveau déploiement signé (ici, écrit par un autre processus de l'agent) remet tout en ordre pour web.
	app2 := &conteneurFaux{ID: strings.Repeat("7", 64), Nom: "kantama-boutique-production-web-dddd", ImageID: "sha256:" + strings.Repeat("8", 64), Debut: "2026-11-17T10:00:00Z",
		Politique: "unless-stopped", Marche: true, Etiquettes: map[string]string{"kantama.projet": "boutique", "kantama.env": "production", "kantama.service": "web"}}
	b.docker.conteneurs = append(b.docker.conteneurs, app2)
	data, _ := json.Marshal(map[string]any{"production/web": map[string]any{
		"current":  map[string]any{"commit": strings.Repeat("d", 40), "image": "x", "image_id": app2.ImageID, "conteneur": app2.Nom, "order_id": "ord_deploiement_00002"},
		"previous": map[string]any{"commit": strings.Repeat("c", 40), "image": "x", "image_id": app.ImageID, "conteneur": app.Nom}}})
	_ = os.WriteFile(filepath.Join(b.dossier, "deploiements.json"), data, 0o600)
	b.avisSignes()
	if l := b.passer(); controles(l) != "container/pirate:unknown" {
		t.Fatalf("après le nouveau déploiement : %s", controles(l))
	}
	fin := b.avisSignes()
	if len(fin) != 2 || fin[0].Resolution != "order" || fin[1].OrderID != "ord_deploiement_00002" {
		t.Fatalf("fin : %+v", fin)
	}
}

func TestAccepterExigeLEtatRelu(t *testing.T) {
	b := nouveauBanc(t)
	b.passer()
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) { c.ImageID = "sha256:" + strings.Repeat("2", 64) })
	l := b.passer()
	if len(l) != 1 {
		t.Fatalf("écarts : %s", controles(l))
	}
	b.avisSignes()
	ctx := context.Background()
	if err := b.s.Accepter(ctx, []string{l[0].ID}, []string{"0000000000000000"}, "ord_accepte_00000001"); err == nil || !strings.Contains(err.Error(), "a changé depuis la relecture") {
		t.Fatalf("empreinte différente : %v", err)
	}
	if err := b.s.Accepter(ctx, []string{"1111111111111111"}, []string{l[0].Observed}, "ord_accepte_00000001"); err == nil || !strings.Contains(err.Error(), "plus constatée") {
		t.Fatalf("dérive inconnue : %v", err)
	}
	if err := b.s.Accepter(ctx, []string{l[0].ID}, []string{l[0].Observed}, "ord_accepte_00000002"); err != nil {
		t.Fatal(err)
	}
	if len(b.avisSignes()) != 0 {
		t.Fatal("avis envoyé avant l'exécution de l'ordre")
	}
	fin := b.s.Publier("ord_accepte_00000002")
	if len(fin) != 1 || fin[0].Resolution != "accepted" {
		t.Fatalf("fin : %+v", fin)
	}
	avis := b.avisSignes()
	if len(avis) != 1 || avis[0].OrderID != "ord_accepte_00000002" {
		t.Fatalf("avis : %+v", avis)
	}
	time.Sleep(50 * time.Millisecond)
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("après acceptation : %s", controles(l))
	}
}

func TestEcartTransitoireNonSigne(t *testing.T) {
	b := nouveauBanc(t)
	b.passer()
	b.s.Confirmation = 20 * time.Millisecond
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) { c.Marche = false })
	go func() {
		time.Sleep(5 * time.Millisecond)
		b.docker.modifier("boutique-api-1", func(c *conteneurFaux) { c.Marche = true })
	}()
	if l := b.passer(); len(l) != 0 || len(b.avisSignes()) != 0 {
		t.Fatalf("écart transitoire signé : %s", controles(l))
	}
	occupe := true
	b.s.Occupe = func() bool { return occupe }
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) { c.Marche = false })
	if l := b.passer(); len(l) != 0 {
		t.Fatal("passage pendant une exécution")
	}
	occupe = false
	if l := b.passer(); controles(l) != "compose/api:container" {
		t.Fatalf("arrêt : %s", controles(l))
	}
}

func TestRepriseApresRedemarrageDeLAgent(t *testing.T) {
	b := nouveauBanc(t)
	b.passer()
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) { c.ImageID = "sha256:" + strings.Repeat("2", 64) })
	b.passer()
	if len(b.avisSignes()) != 1 {
		t.Fatal("avis attendu")
	}
	// Un nouvel agent (redémarré) relit la référence et ses dérives ouvertes : pas de second avis.
	ancien := b.s
	b.s = &Surveillant{Dossier: ancien.Dossier, Manifeste: ancien.Manifeste, CheminManifeste: ancien.CheminManifeste, Base: ancien.Base, EnService: ancien.EnService,
		Docker: ancien.Docker, Identite: ancien.Identite, Confirmation: -1, Maintenant: ancien.Maintenant, Envoyer: ancien.Envoyer}
	if l := b.passer(); len(l) != 1 || len(b.avisSignes()) != 0 {
		t.Fatalf("après redémarrage : %s", controles(l))
	}
}

func TestBlocDriftDuManifeste(t *testing.T) {
	ok := manifesteDerive + "drift:\n  scanner: {tool: trivy, path: /usr/local/bin/trivy, every: 12h}\n"
	m, err := manifeste.Analyser([]byte(ok))
	if err != nil || m.Drift.Scanner.Frequence() != 12*time.Hour {
		t.Fatalf("%v", err)
	}
	for _, mauvais := range []string{"drift:\n  scanner: {tool: clair}\n", "drift:\n  scanner: {tool: grype, every: 5m}\n", "drift:\n  scanner: {tool: grype, path: relatif/grype}\n",
		"drift:\n  autre: 1\n"} {
		if _, err := manifeste.Analyser([]byte(manifesteDerive + mauvais)); err == nil {
			t.Fatalf("accepté : %s", mauvais)
		}
	}
	c := m.Catalogue()[manifeste.ActionAccepterDerive]
	if c == nil || c.Level != manifeste.Double || !manifeste.Gouvernance(c.ID) || manifeste.Differable(c) == nil {
		t.Fatal("core.drift.accept : gouvernance, deux appareils, jamais en différé")
	}
	if _, err := c.ValiderParams(map[string]any{"drifts": "0123456789abcdef,0123456789abcdef", "observed": "0123456789abcdef,0123456789abcdef"}); err == nil {
		t.Fatal("dérive en double acceptée")
	}
	if _, err := c.ValiderParams(map[string]any{"drifts": "0123456789abcdef", "observed": "0123456789abcdef,0123456789abcdee"}); err == nil {
		t.Fatal("nombre différent accepté")
	}
}
