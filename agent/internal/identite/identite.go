// Package identite gère l'identité de l'agent : une paire Ed25519 générée sur
// la machine. Seule la clé publique en sort ; le serveur central ne connaît
// jamais la clé privée.
package identite

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// Identite de l'agent.
type Identite struct {
	prive  ed25519.PrivateKey
	Public ed25519.PublicKey
}

// ErrExiste : on n'écrase jamais une identité existante.
var ErrExiste = errors.New("identité déjà présente")

// Creer génère une identité et l'écrit dans `chemin` (droits 0600).
func Creer(chemin string) (*Identite, error) {
	if _, err := os.Stat(chemin); err == nil {
		return nil, fmt.Errorf("%w : %s", ErrExiste, chemin)
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(chemin), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(chemin, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if err := pem.Encode(f, &pem.Block{Type: "PRIVATE KEY", Bytes: der}); err != nil {
		return nil, err
	}
	return &Identite{prive: priv, Public: pub}, f.Sync()
}

// Charger lit une identité existante.
func Charger(chemin string) (*Identite, error) {
	data, err := os.ReadFile(chemin)
	if err != nil {
		return nil, err
	}
	bloc, _ := pem.Decode(data)
	if bloc == nil || bloc.Type != "PRIVATE KEY" {
		return nil, errors.New("identité : PEM PRIVATE KEY attendu")
	}
	k, err := x509.ParsePKCS8PrivateKey(bloc.Bytes)
	if err != nil {
		return nil, err
	}
	priv, ok := k.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("identité : clé Ed25519 attendue")
	}
	return &Identite{prive: priv, Public: priv.Public().(ed25519.PublicKey)}, nil
}

// Empreinte : 16 caractères hexadécimaux, affichés des deux côtés à l'enrôlement.
func (i *Identite) Empreinte() string {
	h := sha256.Sum256(i.Public)
	return hex.EncodeToString(h[:8])
}

// Signer signe un message avec la clé de l'agent (preuve d'identité envers le central).
func (i *Identite) Signer(msg []byte) []byte { return ed25519.Sign(i.prive, msg) }

// DepuisGraine reconstruit une identité à partir de sa graine Ed25519 (32 octets) : vecteurs de test
// partagés seulement (une vraie identité est créée par Creer et ne quitte jamais son fichier).
func DepuisGraine(graine []byte) (*Identite, error) {
	if len(graine) != ed25519.SeedSize {
		return nil, errors.New("identité : graine de 32 octets attendue")
	}
	priv := ed25519.NewKeyFromSeed(graine)
	return &Identite{prive: priv, Public: priv.Public().(ed25519.PublicKey)}, nil
}
