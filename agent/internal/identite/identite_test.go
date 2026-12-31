package identite_test

import (
	"crypto/ed25519"
	"errors"
	"path/filepath"
	"testing"

	"kantama/agent/internal/identite"
)

func TestIdentite(t *testing.T) {
	chemin := filepath.Join(t.TempDir(), "agent", "identite.pem")
	id, err := identite.Creer(chemin)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := identite.Creer(chemin); !errors.Is(err, identite.ErrExiste) {
		t.Fatalf("identité écrasée : %v", err)
	}
	relue, err := identite.Charger(chemin)
	if err != nil {
		t.Fatal(err)
	}
	if relue.Empreinte() != id.Empreinte() || len(id.Empreinte()) != 16 {
		t.Fatalf("empreinte instable : %s / %s", id.Empreinte(), relue.Empreinte())
	}
	msg := []byte("hello central")
	if !ed25519.Verify(id.Public, msg, relue.Signer(msg)) {
		t.Fatal("signature de l'agent invalide")
	}
}
