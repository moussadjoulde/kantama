package identite_test

import (
	"bytes"
	"path/filepath"
	"testing"

	"kantama/agent/internal/identite"
)

func TestDomainesDistincts(t *testing.T) {
	id, err := identite.Creer(filepath.Join(t.TempDir(), "identite.pem"))
	if err != nil {
		t.Fatal(err)
	}
	doms := []string{identite.DomaineEnrolement, identite.DomaineEnrolementEtat, identite.DomaineConnexion, identite.DomaineRecu,
		identite.DomaineResultat, identite.DomaineAvis, identite.DomaineCleChiffrement}
	msg := []byte("même contenu")
	for i, d := range doms {
		sig := id.SignerDomaine(d, msg)
		if !identite.VerifierDomaine(id.Public, sig, d, msg) {
			t.Fatalf("%s : signature non vérifiée", d)
		}
		for j, autre := range doms {
			if i != j && identite.VerifierDomaine(id.Public, sig, autre, msg) {
				t.Fatalf("signature %s acceptée dans le domaine %s", d, autre)
			}
		}
	}
	// Le séparateur 0x00 empêche de déplacer la frontière entre deux morceaux.
	if bytes.Equal(identite.MessageDomaine("d", []byte("ab"), []byte("c")), identite.MessageDomaine("d", []byte("a"), []byte("bc"))) {
		t.Fatal("frontière des morceaux ambiguë")
	}
}

func TestEmpreinte(t *testing.T) {
	id, err := identite.Creer(filepath.Join(t.TempDir(), "identite.pem"))
	if err != nil {
		t.Fatal(err)
	}
	if identite.EmpreinteDe(id.Public) != id.Empreinte() {
		t.Fatal("EmpreinteDe ≠ Empreinte")
	}
	if g := identite.Groupee("c41e9a075d2f7be0"); g != "c41e 9a07 5d2f 7be0" {
		t.Fatalf("groupée : %q", g)
	}
}
