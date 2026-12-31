package sauvegardes

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"testing"
)

// Essai d'interopérabilité contre un vrai stockage S3 (MinIO jetable) : KANTAMA_ESSAI_S3=http://127.0.0.1:PORT,
// KANTAMA_ESSAI_S3_CLE et KANTAMA_ESSAI_S3_SECRET. Sans elles, le test est sauté.
func TestS3Reel(t *testing.T) {
	ep := os.Getenv("KANTAMA_ESSAI_S3")
	if ep == "" {
		t.Skip("KANTAMA_ESSAI_S3 absent")
	}
	s := &S3{Endpoint: ep, Region: "us-east-1", Bucket: "kantama-essai", AccessKey: os.Getenv("KANTAMA_ESSAI_S3_CLE"), Secret: os.Getenv("KANTAMA_ESSAI_S3_SECRET")}
	ctx := context.Background()
	r, err := s.requete(ctx, http.MethodPut, "", nil, nil, 0) // création du bucket
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, r.Body)
	r.Body.Close()
	if r.StatusCode/100 != 2 && r.StatusCode != http.StatusConflict {
		t.Fatalf("bucket : %d", r.StatusCode)
	}
	donnees := bytes.Repeat([]byte("kantama hors site é/ü "), 300000) // ~7 Mio
	cle := "serveur 1/essai/base/20261212T100000Z-0a1b2c3d.ksv"
	if err := s.Deposer(ctx, cle, bytes.NewReader(donnees), int64(len(donnees))); err != nil {
		t.Fatal(err)
	}
	if n, err := s.TailleObjet(ctx, cle); err != nil || n != int64(len(donnees)) {
		t.Fatalf("taille : %d %v", n, err)
	}
	if err := s.Retirer(ctx, cle); err != nil {
		t.Fatal(err)
	}
	if _, err := s.TailleObjet(ctx, cle); err == nil {
		t.Fatal("objet encore là après le retrait")
	}
	faux := *s
	faux.Secret = "mauvais-secret"
	if err := faux.Deposer(ctx, cle, bytes.NewReader(donnees[:10]), 10); err == nil || !bytes.Contains([]byte(err.Error()), []byte("refusé")) {
		t.Fatalf("mauvais secret : %v", err)
	}
}
