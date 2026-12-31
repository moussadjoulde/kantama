package manifeste_test

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"testing"

	"kantama/agent/internal/manifeste"
)

func cleSecoursEssai(t *testing.T) string {
	t.Helper()
	p, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return base64.RawURLEncoding.EncodeToString(p.PublicKey().Bytes())
}

const baseHorsSite = `version: 1
project: {name: essai}
environments: [production]
services:
  - {name: db, kind: compose, compose: compose.yml}
offsite:
  - name: r2
    endpoint: %s
    bucket: %s
    access_key_id: %s
    secret: %s
    recovery_key: %s
backups:
  - {name: base, kind: postgres, service: db, database: app, every: 24h, offsite: %s}
`

func TestHorsSite(t *testing.T) {
	pub := cleSecoursEssai(t)
	m, err := manifeste.Analyser([]byte(fmt.Sprintf(baseHorsSite, "https://abc.r2.cloudflarestorage.com/", "kantama-sauv", "3f1c0a9d", "R2_SECRET", pub, "r2")))
	if err != nil {
		t.Fatal(err)
	}
	h := m.HorsSiteNomme("r2")
	if h == nil || h.Endpoint != "https://abc.r2.cloudflarestorage.com" || h.Env != "production" || h.Garder() != 30 || h.RegionOuDefaut() != "auto" || len(h.CleSecours()) != 65 {
		t.Fatalf("destination : %+v", h)
	}
	for nom, c := range map[string][5]string{
		"http public":     {"http://s3.exemple.com", "kantama-sauv", "3f1c0a9d", "R2_SECRET", "r2"},
		"chemin":          {"https://s3.exemple.com/bucket", "kantama-sauv", "3f1c0a9d", "R2_SECRET", "r2"},
		"identifiants":    {"https://moi:pass@s3.exemple.com", "kantama-sauv", "3f1c0a9d", "R2_SECRET", "r2"},
		"bucket":          {"https://s3.exemple.com", "Kantama_Sauv", "3f1c0a9d", "R2_SECRET", "r2"},
		"secret en clair": {"https://s3.exemple.com", "kantama-sauv", "3f1c0a9d", "wJalr/XUtnFEMI+K7MDENG", "r2"},
		"cible kantama":   {"https://s3.exemple.com", "kantama-sauv", "3f1c0a9d", "KANTAMA_X", "r2"},
		"inconnue":        {"https://s3.exemple.com", "kantama-sauv", "3f1c0a9d", "R2_SECRET", "b2"},
	} {
		if _, err := manifeste.Analyser([]byte(fmt.Sprintf(baseHorsSite, c[0], c[1], c[2], c[3], pub, c[4]))); err == nil {
			t.Errorf("%s : accepté", nom)
		}
	}
	if _, err := manifeste.Analyser([]byte(fmt.Sprintf(baseHorsSite, "https://s3.exemple.com", "kantama-sauv", "3f1c0a9d", "R2_SECRET", "BAAA", "r2"))); err == nil {
		t.Error("clé de secours invalide acceptée")
	}
	if _, err := manifeste.Analyser([]byte(fmt.Sprintf(baseHorsSite, "http://127.0.0.1:9000", "kantama-sauv", "3f1c0a9d", "R2_SECRET", pub, "r2"))); err != nil {
		t.Errorf("MinIO local refusé : %v", err)
	}
}
