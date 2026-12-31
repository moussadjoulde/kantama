package derive

import (
	"context"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"
)

// Le binaire d'essai joue lui-même l'outil d'analyse (KANTAMA_FAUX_OUTIL) : aucun vrai trivy ni grype, aucune base
// téléchargée. Il refuse de répondre si l'agent ne l'appelle pas en mode hors ligne, contre le démon Docker local.
func TestMain(m *testing.M) {
	if outil := os.Getenv("KANTAMA_FAUX_OUTIL"); outil != "" {
		os.Exit(fauxOutil(outil, os.Args[1:]))
	}
	os.Exit(m.Run())
}

func fauxOutil(outil string, args []string) int {
	if os.Getenv("KANTAMA_FAUX_BASE") == "absente" && len(args) > 0 && args[0] != "version" {
		fmt.Fprintln(os.Stderr, "FATAL: vulnerability database not found (--skip-db-update)")
		return 1
	}
	switch {
	case outil == "trivy" && args[0] == "version":
		fmt.Print(`{"Version":"0.57.1","VulnerabilityDB":{"UpdatedAt":"2026-11-16T06:12:00Z"}}`)
	case outil == "trivy" && args[0] == "image":
		for _, f := range []string{"--skip-db-update", "--offline-scan", "--skip-java-db-update"} {
			if !slices.Contains(args, f) {
				fmt.Fprintln(os.Stderr, "téléchargement non autorisé : "+f+" manquant")
				return 3
			}
		}
		if i := slices.Index(args, "--image-src"); i < 0 || args[i+1] != "docker" {
			fmt.Fprintln(os.Stderr, "registre non autorisé")
			return 3
		}
		fmt.Print(`{"Results":[{"Vulnerabilities":[{"Severity":"HIGH"},{"Severity":"CRITICAL"},{"Severity":"HIGH"}]},{"Vulnerabilities":[{"Severity":"LOW"}]}]}`)
	case outil == "grype" && args[0] == "version":
		fmt.Print(`{"version":"0.84.0"}`)
	case outil == "grype" && args[0] == "db":
		fmt.Print(`{"built":"2026-11-15T00:00:00Z"}`)
	case outil == "grype":
		if os.Getenv("GRYPE_DB_AUTO_UPDATE") != "false" {
			return 3
		}
		fmt.Print(`{"matches":[{"vulnerability":{"severity":"Medium"}}]}`)
	default:
		return 2
	}
	return 0
}

func TestAnalyseHorsLigneParUnOutilLocal(t *testing.T) {
	a := &Analyses{Outil: "trivy", Chemin: os.Args[0], Env: []string{"KANTAMA_FAUX_OUTIL=trivy"}, Frequence: time.Hour}
	r := a.Analyser(context.Background(), "sha256:"+fmt.Sprintf("%064d", 1))
	if r.Error != "" || r.Total != 4 || r.Counts["high"] != 2 || r.Counts["critical"] != 1 || r.Version != "0.57.1" || r.DB != "2026-11-16T06:12:00Z" {
		t.Fatalf("trivy : %+v", r)
	}
	g := &Analyses{Outil: "grype", Chemin: os.Args[0], Env: []string{"KANTAMA_FAUX_OUTIL=grype"}, Frequence: time.Hour}
	if r := g.Analyser(context.Background(), "sha256:x"); r.Error != "" || r.Total != 1 || r.Counts["medium"] != 1 || r.DB == "" {
		t.Fatalf("grype : %+v", r)
	}
	// Sans base : une erreur dite telle quelle, aucun compte inventé.
	sans := &Analyses{Outil: "trivy", Chemin: os.Args[0], Env: []string{"KANTAMA_FAUX_OUTIL=trivy", "KANTAMA_FAUX_BASE=absente"}, Frequence: time.Hour}
	if r := sans.Analyser(context.Background(), "sha256:x"); r.Error == "" || r.Counts != nil || r.Total != 0 {
		t.Fatalf("sans base : %+v", r)
	}
	// Outil absent du serveur : rien n'est analysé, l'inventaire le dit.
	absent := &Analyses{Outil: "grype", Chemin: "/nulle/part/grype", Frequence: time.Hour}
	if r := absent.Analyser(context.Background(), "sha256:x"); r.Error == "" || absent.Resume()["error"] == nil {
		t.Fatalf("outil absent : %+v", r)
	}
}

func TestAnalysesEnAttenteUneFois(t *testing.T) {
	a := &Analyses{Outil: "trivy", Chemin: os.Args[0], Env: []string{"KANTAMA_FAUX_OUTIL=trivy"}, Frequence: time.Hour}
	ctx, annuler := context.WithCancel(context.Background())
	defer annuler()
	go a.Tourner(ctx)
	a.Images([]Image{{ImageID: "sha256:a"}, {ImageID: "sha256:a"}})
	deadline := time.Now().Add(20 * time.Second)
	for a.Resultat("sha256:a") == nil {
		if time.Now().After(deadline) {
			t.Fatal("analyse jamais faite")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if r := a.Resultat("sha256:a"); r.Total != 4 {
		t.Fatalf("%+v", r)
	}
}
