package confiance_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/webauthn/webauthntest"
)

func TestCycleDeVie(t *testing.T) {
	chemin := filepath.Join(t.TempDir(), "confiance.json")
	l, err := confiance.Charger(chemin)
	if err != nil || l.Taille() != 0 {
		t.Fatalf("liste vide attendue : %v", err)
	}
	pc, mac := webauthntest.NouveauES256("PC"), webauthntest.NouveauRS256("Windows Hello")
	if err := l.Ajouter(pc.Cle); err != nil {
		t.Fatal(err)
	}
	if err := l.Ajouter(pc.Cle); !errors.Is(err, confiance.ErrDouble) {
		t.Fatalf("doublon accepté : %v", err)
	}
	if err := l.Ajouter(mac.Cle); err != nil {
		t.Fatal(err)
	}

	relue, err := confiance.Charger(chemin)
	if err != nil || relue.Taille() != 2 {
		t.Fatalf("persistance : %v, taille %d", err, relue.Taille())
	}
	if _, ok := relue.Trouver(mac.Cle.ID); !ok {
		t.Fatal("passkey relue introuvable")
	}

	if err := relue.Retirer(pc.Cle.ID, nil); err != nil {
		t.Fatal(err)
	}
	if err := relue.Retirer(mac.Cle.ID, nil); !errors.Is(err, confiance.ErrDerniere) {
		t.Fatalf("dernière passkey retirée : %v", err)
	}
	if err := relue.Retirer("inconnue", nil); !errors.Is(err, confiance.ErrInconnue) {
		t.Fatalf("attendu ErrInconnue : %v", err)
	}
}

func TestFichierFalsifie(t *testing.T) {
	chemin := filepath.Join(t.TempDir(), "confiance.json")
	_ = os.WriteFile(chemin, []byte(`{"version":1,"keys":[{"id":"x","alg":-7,"public_key":"AAAA","label":"faux"}]}`), 0o600)
	if _, err := confiance.Charger(chemin); err == nil {
		t.Fatal("clé publique invalide acceptée")
	}
}
