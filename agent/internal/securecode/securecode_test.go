package securecode

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

func fixture(t *testing.T) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "trivy-fs.json"))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// Sortie réelle de Trivy 0.76.2 (abrégée) : failles dédoublonnées et triées, configurations en échec seulement,
// secrets avec fichier, ligne et règle.
func TestNormaliserSortieReelle(t *testing.T) {
	c, err := Normaliser("code", "projet", "/srv/projet", fixture(t))
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Vulns) != 3 {
		t.Fatalf("failles (doublon retiré) : %d", len(c.Vulns))
	}
	if c.Vulns[0].Severity != "CRITICAL" || c.Vulns[0].Package != "django" || c.Vulns[0].Installed != "2.2.0" || c.Vulns[0].In != "requirements.txt" {
		t.Fatalf("première faille : %+v", c.Vulns[0])
	}
	if c.Misconfigs != 2 || len(c.ConfigList) != 2 || c.ConfigList[0].File != "Dockerfile" {
		t.Fatalf("configurations (PASS écartée) : %+v", c.ConfigList)
	}
	if c.Secrets != 2 || c.SecretList[0].File != "config.env" || c.SecretList[0].Line == 0 || c.SecretList[0].Rule == "" {
		t.Fatalf("secrets : %+v", c.SecretList)
	}
}

// Le cœur du principe : la valeur d'un secret (champs Match et Code de Trivy) ne passe JAMAIS dans le rapport.
func TestAucuneValeurDeSecretNePasse(t *testing.T) {
	brut := fixture(t)
	if !strings.Contains(string(brut), "VALEUR-SECRETE-KANTAMA-1") {
		t.Fatal("la fixture doit contenir la valeur en clair (sinon le test ne prouve rien)")
	}
	c, err := Normaliser("code", "projet", "/srv/projet", brut)
	if err != nil {
		t.Fatal(err)
	}
	r := &Rapport{Targets: []*Cible{c}}
	r.Resumer()
	r.Plafonner(MaxOctets)
	sortie, _ := json.Marshal(map[string]any{"type": "security_report", "report": r})
	for _, interdit := range []string{"VALEUR-SECRETE-KANTAMA", "Match", "Lines", "Content", "Description"} {
		if strings.Contains(string(sortie), interdit) {
			t.Fatalf("%q dans le rapport envoyé au central", interdit)
		}
	}
}

func TestResumeEtPlafond(t *testing.T) {
	c := &Cible{Kind: "image", Name: "web", Ref: "web:1", Counts: map[string]int{"CRITICAL": 1, "LOW": 3000}}
	c.Vulns = append(c.Vulns, Faille{ID: "CVE-CRIT", Severity: "CRITICAL", Package: "p", Installed: "1"})
	for i := 0; i < 3000; i++ {
		c.Vulns = append(c.Vulns, Faille{ID: fmt.Sprintf("CVE-2026-%05d", i), Severity: "LOW", Package: "paquet", Installed: "1.0", Title: strings.Repeat("t", 150)})
	}
	r := &Rapport{Targets: []*Cible{c}}
	r.Resumer()
	r.Plafonner(20 << 10)
	b, _ := json.Marshal(r)
	if len(b) > 20<<10 {
		t.Fatalf("rapport de %d octets", len(b))
	}
	if r.Summary["LOW"] != 3000 || r.Summary["CRITICAL"] != 1 {
		t.Fatalf("le résumé compte tout, même ce qui est tronqué : %v", r.Summary)
	}
	if r.Truncated == 0 || len(c.Vulns)+r.Truncated != 3001 {
		t.Fatalf("troncature comptée : gardées %d, retirées %d", len(c.Vulns), r.Truncated)
	}
	if c.Vulns[0].ID != "CVE-CRIT" {
		t.Fatal("la faille critique doit rester")
	}
}

// Les arguments du conteneur Trivy : jamais le socket Docker, lecture seule, aucune capacité, réseau coupé hors base.
func TestArgsConteneur(t *testing.T) {
	a := strings.Join(ArgsConteneur(false, "/srv/projet", "/scan", "fs", "/scan"), " ")
	for _, attendu := range []string{"--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--network none", "-v /srv/projet:/scan:ro", "--memory 2g", "--pids-limit 256", ImageTrivy} {
		if !strings.Contains(a, attendu) {
			t.Fatalf("%q absent : %s", attendu, a)
		}
	}
	if strings.Contains(a, "docker.sock") || strings.Contains(a, "--privileged") {
		t.Fatal("socket Docker ou mode privilégié dans le conteneur d'analyse")
	}
	base := strings.Join(ArgsConteneur(true, "", "", "image", "--download-db-only"), " ")
	if strings.Contains(base, "--network none") || strings.Contains(base, ":ro") {
		t.Fatalf("étape base : réseau permis, aucune source montée : %s", base)
	}
	if !strings.Contains(ImageTrivy, "@sha256:") {
		t.Fatal("Trivy doit être épinglé par empreinte")
	}
}

func manifesteEssai(t *testing.T, extra string) *manifeste.Manifeste {
	t.Helper()
	m, err := manifeste.Analyser([]byte("version: 1\nproject: {name: boutique}\nenvironments: [production]\nservices:\n  - {name: web, kind: compose, compose: [/srv/boutique/compose.yml], health: {docker: true}}\n" + extra))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestManifeste(t *testing.T) {
	if Nouveau(manifesteEssai(t, ""), "/srv/boutique", t.TempDir()) != nil {
		t.Fatal("sans security.scan : aucune analyse")
	}
	m := manifesteEssai(t, "security: {scan: true}\n")
	if m.Security.Schedule != "daily" || m.Security.Frequence() != 24*time.Hour {
		t.Fatalf("défaut : %+v", m.Security)
	}
	if manifesteEssai(t, "security: {scan: true, schedule: weekly}\n").Security.Frequence() != 7*24*time.Hour {
		t.Fatal("weekly")
	}
	if _, err := manifeste.Analyser([]byte("version: 1\nproject: {name: b}\nenvironments: [production]\nsecurity: {scan: true, schedule: hourly}\n")); err == nil {
		t.Fatal("schedule inconnu accepté")
	}
}

// conteneur : une entrée de `docker inspect` (faux docker des essais).
type conteneur struct {
	id, image, imageID, service, fichiers string
	enMarche, ponctuel                    bool
	labels                                map[string]string
}

// fauxDocker : répond à `ps -q` et `inspect` à partir de la liste COURANTE de conteneurs (lue à chaque appel).
func fauxDocker(t *testing.T, conteneurs func() []conteneur, autre func(args []string) ([]byte, string, error)) Executer {
	t.Helper()
	return func(_ context.Context, _ string, args ...string) ([]byte, string, error) {
		switch args[0] {
		case "ps":
			var ids []string
			for _, c := range conteneurs() {
				if c.enMarche {
					ids = append(ids, c.id)
				}
			}
			return []byte(strings.Join(ids, "\n") + "\n"), "", nil
		case "inspect":
			var l []map[string]any
			for _, c := range conteneurs() {
				for _, id := range args[1:] {
					if id != c.id {
						continue
					}
					lb := map[string]string{}
					if c.service != "" {
						lb["com.docker.compose.service"] = c.service
						lb["com.docker.compose.project.config_files"] = c.fichiers
						if c.ponctuel {
							lb["com.docker.compose.oneoff"] = "True"
						}
					}
					for k, v := range c.labels {
						lb[k] = v
					}
					l = append(l, map[string]any{"Id": c.id, "Image": c.imageID, "Config": map[string]any{"Image": c.image, "Labels": lb},
						"State": map[string]any{"Running": c.enMarche}})
				}
			}
			b, _ := json.Marshal(l)
			return b, "", nil
		}
		return autre(args)
	}
}

func manifesteDeux(t *testing.T) *manifeste.Manifeste {
	t.Helper()
	m, err := manifeste.Analyser([]byte("version: 1\nproject: {name: boutique}\nenvironments: [production]\nsecurity: {scan: true}\nservices:\n" +
		"  - {name: web, kind: compose, compose: [/srv/boutique/compose.yml, /srv/boutique/compose.prod.yml], health: {docker: true}}\n" +
		"  - {name: worker, kind: compose, compose: [/srv/boutique/compose.yml, /srv/boutique/compose.prod.yml], health: {docker: true}}\n" +
		"  - {name: postgres, kind: compose, compose: [/srv/boutique/compose.yml, /srv/boutique/compose.prod.yml], health: {docker: true}}\n"))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func trivyOK(t *testing.T) func(args []string) ([]byte, string, error) {
	return func(args []string) ([]byte, string, error) {
		j := strings.Join(args, " ")
		switch {
		case args[0] == "image" && args[1] == "save":
			return nil, "", os.WriteFile(args[3], []byte("tar"), 0o600)
		case strings.Contains(j, " version --format json"):
			return []byte(`{"VulnerabilityDB":{"UpdatedAt":"2026-11-26T07:00:00Z"}}`), "", nil
		case strings.Contains(j, "--download-db-only"):
			return nil, "", nil
		}
		return fixture(t), "", nil
	}
}

// Défaut constaté le 2026-11-26 : postgres recréé à 22:21, analyse à 22:26 → l'ancienne image (relevée par la dérive)
// avait été analysée. Les images viennent maintenant de docker AU MOMENT de l'analyse : un changement d'image entre
// deux analyses est suivi aussitôt, et la référence affichée est l'image réelle du conteneur.
func TestImagesLuesAuMomentDeLAnalyse(t *testing.T) {
	fichiers := "/srv/boutique/compose.yml,/srv/boutique/compose.prod.yml"
	var mu sync.Mutex
	pg := conteneur{id: "c3", image: "postgres:16.16-alpine", imageID: "sha256:ancienne", service: "postgres", fichiers: fichiers, enMarche: true}
	liste := func() []conteneur {
		mu.Lock()
		defer mu.Unlock()
		return []conteneur{
			{id: "c1", image: "boutique-web:2", imageID: "sha256:web", service: "web", fichiers: fichiers, enMarche: true},
			{id: "c2", image: "boutique-web:2", imageID: "sha256:web", service: "worker", fichiers: fichiers, enMarche: true},
			pg,
			// Ignorés : autre projet compose, commande ponctuelle, conteneur arrêté, service non déclaré.
			{id: "x1", image: "autre:1", imageID: "sha256:x1", service: "postgres", fichiers: "/srv/autre/compose.yml", enMarche: true},
			{id: "x2", image: "boutique-web:2", imageID: "sha256:x2", service: "web", fichiers: fichiers, enMarche: true, ponctuel: true},
			{id: "x3", image: "vieux:1", imageID: "sha256:x3", service: "web", fichiers: fichiers, enMarche: false},
			{id: "x4", image: "mailpit:1", imageID: "sha256:x4", service: "mailpit", fichiers: fichiers, enMarche: true},
		}
	}
	a := Nouveau(manifesteDeux(t), "/srv/boutique", t.TempDir())
	var saves []string
	a.Executer = fauxDocker(t, liste, func(args []string) ([]byte, string, error) {
		if args[0] == "image" && args[1] == "save" {
			saves = append(saves, args[4])
		}
		return trivyOK(t)(args)
	})
	refs := func(r *Rapport) map[string]string {
		m := map[string]string{}
		for _, c := range r.Targets {
			if c.Kind == "image" {
				m[c.Name] = c.Ref
			}
		}
		return m
	}
	r := a.Analyser(context.Background(), "request")
	if r == nil || r.Error != "" {
		t.Fatalf("rapport : %+v", r)
	}
	if got := refs(r); len(got) != 2 || got["postgres"] != "postgres:16.16-alpine" || got["web, worker"] != "boutique-web:2" {
		t.Fatalf("images analysées : %v", got)
	}
	if strings.Join(saves, " ") != "sha256:ancienne sha256:web" {
		t.Fatalf("une image partagée s'analyse une fois, les conteneurs étrangers jamais : %v", saves)
	}
	// postgres est recréé sur une nouvelle image : l'analyse suivante la voit, sans attendre aucune autre surveillance.
	mu.Lock()
	pg = conteneur{id: "c9", image: "kaloumshop/postgres:16.16", imageID: "sha256:nouvelle", service: "postgres", fichiers: fichiers, enMarche: true}
	mu.Unlock()
	saves = nil
	r = a.Analyser(context.Background(), "request")
	if got := refs(r); got["postgres"] != "kaloumshop/postgres:16.16" || !strings.Contains(strings.Join(saves, " "), "sha256:nouvelle") {
		t.Fatalf("nouvelle image non suivie : %v %v", got, saves)
	}
}

// Un service déclaré sans conteneur en marche : dit dans sa cible, jamais remplacé par une image relevée plus tôt.
func TestServiceSansConteneur(t *testing.T) {
	fichiers := "/srv/boutique/compose.yml,/srv/boutique/compose.prod.yml"
	a := Nouveau(manifesteDeux(t), "/srv/boutique", t.TempDir())
	a.Executer = fauxDocker(t, func() []conteneur {
		return []conteneur{{id: "c1", image: "boutique-web:2", imageID: "sha256:web", service: "web", fichiers: fichiers, enMarche: true}}
	}, trivyOK(t))
	r := a.Analyser(context.Background(), "schedule")
	sans := map[string]string{}
	for _, c := range r.Targets {
		if c.Error != "" {
			sans[c.Name] = c.Error
		}
	}
	if len(sans) != 2 || !strings.Contains(sans["worker"], "aucun conteneur en marche") || !strings.Contains(sans["postgres"], "aucun conteneur en marche") {
		t.Fatalf("services sans conteneur : %v", sans)
	}
}

// Troncature équitable : à gravité égale, la plus longue liste perd d'abord ; aucune cible n'est vidée pendant
// que les autres gardent tout (défaut : api_core à 0 faille affichée sur 158).
func TestTroncatureRepartie(t *testing.T) {
	r := &Rapport{}
	for _, nom := range []string{"admin", "api_core", "api_payment", "celery"} {
		c := &Cible{Kind: "image", Name: nom, Ref: nom, Counts: map[string]int{"HIGH": 150}}
		for i := 0; i < 150; i++ {
			c.Vulns = append(c.Vulns, Faille{ID: fmt.Sprintf("CVE-2026-%05d", i), Severity: "HIGH", Package: "paquet", Installed: "1.0", Title: strings.Repeat("t", 150)})
		}
		r.Targets = append(r.Targets, c)
	}
	r.Resumer()
	r.Plafonner(60 << 10)
	min, max := 1<<30, 0
	for _, c := range r.Targets {
		if n := len(c.Vulns); n < min {
			min = n
		}
		if n := len(c.Vulns); n > max {
			max = n
		}
		if c.Counts["HIGH"] != 150 {
			t.Fatal("les totaux par cible restent exacts")
		}
	}
	if min == 0 || max-min > max/5+1 {
		t.Fatalf("coupe déséquilibrée : de %d à %d constats gardés par cible", min, max)
	}
}

// Déroulé complet avec un faux docker : base, sauvegarde de l'image, analyse, nettoyage de l'archive, une seule
// analyse à la fois.
func TestAnalyserDeroule(t *testing.T) {
	dossier := t.TempDir()
	var mu sync.Mutex
	var appels []string
	var archive string
	a := Nouveau(manifesteEssai(t, "security: {scan: true}\n"), "/srv/boutique", dossier)
	conteneurs := func() []conteneur {
		return []conteneur{{id: "c1", image: "boutique-web:1", imageID: "sha256:aaa", service: "web", fichiers: "/srv/boutique/compose.yml", enMarche: true}}
	}
	a.Executer = fauxDocker(t, conteneurs, func(args []string) ([]byte, string, error) {
		mu.Lock()
		appels = append(appels, strings.Join(args, " "))
		mu.Unlock()
		switch {
		case args[0] == "image" && args[1] == "save":
			archive = args[3]
			return nil, "", os.WriteFile(archive, []byte("tar"), 0o600)
		case strings.Contains(strings.Join(args, " "), " version --format json"):
			return []byte(`{"Version":"0.76.2","VulnerabilityDB":{"UpdatedAt":"2026-11-24T07:08:30Z"}}`), "", nil
		case strings.Contains(strings.Join(args, " "), "--download-db-only"):
			return nil, "", nil
		}
		return fixture(t), "", nil
	})
	r := a.Analyser(context.Background(), "request")
	if r == nil || r.Error != "" {
		t.Fatalf("rapport : %+v", r)
	}
	if len(r.Targets) != 2 || r.Targets[0].Kind != "image" || r.Targets[0].Name != "web" || r.Targets[0].Ref != "boutique-web:1" || r.Targets[1].Kind != "code" || r.Targets[1].Ref != filepath.Dir(filepath.Clean("/srv/boutique/compose.yml")) {
		t.Fatalf("cibles : %+v %+v", r.Targets[0], r.Targets[1])
	}
	if r.DB == "" || r.Summary["secrets"] != 4 || r.Trigger != "request" {
		t.Fatalf("résumé : %+v", r)
	}
	if _, err := os.Stat(archive); !os.IsNotExist(err) {
		t.Fatal("l'archive de l'image doit être supprimée")
	}
	saves := 0
	for _, c := range appels {
		if strings.HasPrefix(c, "image save") {
			saves++
		}
		if strings.Contains(c, "docker.sock") {
			t.Fatal("socket Docker monté")
		}
	}
	if saves != 1 {
		t.Fatalf("une seule image en marche, une seule sauvegarde : %d", saves)
	}
}

func TestDockerAbsent(t *testing.T) {
	a := Nouveau(manifesteEssai(t, "security: {scan: true}\n"), "/srv/boutique", t.TempDir())
	a.Docker = filepath.Join(t.TempDir(), "docker-introuvable")
	r := a.Analyser(context.Background(), "schedule")
	if r == nil || !strings.Contains(r.Error, "docker introuvable") {
		t.Fatalf("erreur lisible attendue : %+v", r)
	}
}
