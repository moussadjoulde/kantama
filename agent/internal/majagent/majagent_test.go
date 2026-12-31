package majagent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func sha(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

type essai struct {
	t        *testing.T
	dir, bin string
	nouveau  []byte
	srv      *httptest.Server
	demandes int
	version  string // ce que le nouveau binaire annonce
	refus    string // refus du manifeste par le nouveau binaire
}

func nouvelEssai(t *testing.T) *essai {
	e := &essai{t: t, dir: t.TempDir(), nouveau: []byte("NOUVEAU-BINAIRE-1.8.0"), version: "1.8.0"}
	e.bin = filepath.Join(e.dir, "kantama")
	_ = os.WriteFile(e.bin, []byte("ANCIEN-BINAIRE-1.7.0"), 0o755)
	e.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		e.demandes++
		if r.URL.Path != "/telecharger/1.8.0/kantama-linux-amd64" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(e.nouveau)
	}))
	t.Cleanup(e.srv.Close)
	return e
}

func (e *essai) maj() *MiseAJour {
	return &MiseAJour{Central: e.srv.URL, Binaire: e.bin, Version: "1.7.0", Manifeste: "/srv/kantama.yaml", OS: "linux", Arch: "amd64",
		Essayer: func(_ context.Context, bin string, args ...string) ([]byte, error) {
			if !strings.HasPrefix(filepath.Base(bin), ".kantama-1.8.0-") {
				e.t.Errorf("binaire essayé : %s", bin)
			}
			if args[1] == "version" {
				return []byte(e.version + "\n"), nil
			}
			if e.refus != "" {
				return []byte("erreur : " + e.refus), errors.New("exit status 1")
			}
			return []byte("ok"), nil
		}}
}

func rien(string, string) {}

func (e *essai) contenu() string { b, _ := os.ReadFile(e.bin); return string(b) }

func (e *essai) restes() []string {
	m, _ := filepath.Glob(filepath.Join(e.dir, ".kantama-*"))
	return m
}

func TestMiseAJourReussie(t *testing.T) {
	e := nouvelEssai(t)
	var lignes []string
	b, err := e.maj().Appliquer(context.Background(), "1.8.0", sha(e.nouveau), func(_, l string) { lignes = append(lignes, l) })
	if err != nil {
		t.Fatal(err)
	}
	if e.contenu() != string(e.nouveau) || !b.Download || b.Previous != e.bin+".1.7.0" {
		t.Fatalf("binaire : %q, bilan %+v", e.contenu(), b)
	}
	if ancien, _ := os.ReadFile(e.bin + ".1.7.0"); string(ancien) != "ANCIEN-BINAIRE-1.7.0" {
		t.Fatal("ancien binaire non gardé")
	}
	if fi, _ := os.Stat(e.bin); runtime.GOOS != "windows" && fi.Mode().Perm()&0o100 == 0 {
		t.Fatal("nouveau binaire non exécutable")
	}
	if len(e.restes()) != 0 {
		t.Fatalf("fichiers temporaires : %v", e.restes())
	}
	if !strings.Contains(strings.Join(lignes, "\n"), "accepte le kantama.yaml") {
		t.Fatalf("déroulé : %v", lignes)
	}
	// Binaire partagé : un second agent trouve le binaire déjà à jour et ne télécharge rien.
	avant := e.demandes
	b, err = e.maj().Appliquer(context.Background(), "1.8.0", sha(e.nouveau), rien)
	if err != nil || b.Download || e.demandes != avant {
		t.Fatalf("binaire partagé : %v %+v", err, b)
	}
}

func TestMiseAJourRefusee(t *testing.T) {
	cas := map[string]func(e *essai) (string, string){
		"empreinte":    func(e *essai) (string, string) { return "1.8.0", sha([]byte("autre chose")) },
		"version":      func(e *essai) (string, string) { e.version = "1.7.9"; return "1.8.0", sha(e.nouveau) },
		"manifeste":    func(e *essai) (string, string) { e.refus = "bloc offsite inconnu"; return "1.8.0", sha(e.nouveau) },
		"non publiée":  func(e *essai) (string, string) { return "9.9.9", sha(e.nouveau) },
		"même version": func(e *essai) (string, string) { return "1.7.0", sha(e.nouveau) },
	}
	attendu := map[string]string{"empreinte": "différente de l'empreinte signée", "version": "annonce la version", "manifeste": "bloc offsite inconnu",
		"non publiée": "réponse 404", "même version": "déjà en version"}
	for nom, f := range cas {
		e := nouvelEssai(t)
		v, s := f(e)
		_, err := e.maj().Appliquer(context.Background(), v, s, rien)
		if err == nil || !strings.Contains(err.Error(), attendu[nom]) {
			t.Errorf("%s : %v", nom, err)
		}
		if e.contenu() != "ANCIEN-BINAIRE-1.7.0" {
			t.Errorf("%s : binaire remplacé malgré le refus", nom)
		}
		if len(e.restes()) != 0 {
			t.Errorf("%s : fichiers temporaires restés %v", nom, e.restes())
		}
	}
}

func TestNomFichier(t *testing.T) {
	if NomFichier("windows", "amd64") != "kantama-windows-amd64.exe" || NomFichier("linux", "arm64") != "kantama-linux-arm64" {
		t.Fatal("noms des fichiers publiés")
	}
}
