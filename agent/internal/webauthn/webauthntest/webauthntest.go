// Package webauthntest simule un authentificateur WebAuthn pour les tests :
// il produit des assertions au format exact d'un navigateur.
package webauthntest

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"

	"kantama/agent/internal/webauthn"
)

// Authentificateur détient une passkey de test.
type Authentificateur struct {
	Cle  webauthn.Cle
	priv crypto.Signer
}

// Options d'une signature ; les valeurs nulles donnent une assertion valide.
type Options struct {
	RPID        string
	Origine     string
	Drapeaux    byte // 0 → UP|UV
	Type        string
	CrossOrigin bool
}

func nouveau(label string, alg int, priv crypto.Signer) *Authentificateur {
	der, err := x509.MarshalPKIXPublicKey(priv.Public())
	if err != nil {
		panic(err)
	}
	id := make([]byte, 16)
	_, _ = rand.Read(id)
	return &Authentificateur{
		Cle: webauthn.Cle{
			ID:        webauthn.Encoder64(id),
			Alg:       alg,
			PublicKey: webauthn.Encoder64(der),
			Label:     label,
		},
		priv: priv,
	}
}

// NouveauES256 crée une passkey P-256.
func NouveauES256(label string) *Authentificateur {
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	return nouveau(label, webauthn.AlgES256, k)
}

// NouveauRS256 crée une passkey RSA 2048.
func NouveauRS256(label string) *Authentificateur {
	k, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		panic(err)
	}
	return nouveau(label, webauthn.AlgRS256, k)
}

// Signer produit l'assertion du navigateur pour `defi`.
func (a *Authentificateur) Signer(defi []byte, o Options) webauthn.Assertion {
	if o.Type == "" {
		o.Type = "webauthn.get"
	}
	if o.Drapeaux == 0 {
		o.Drapeaux = 0x01 | 0x04
	}
	cd, _ := json.Marshal(map[string]any{
		"type":        o.Type,
		"challenge":   webauthn.Encoder64(defi),
		"origin":      o.Origine,
		"crossOrigin": o.CrossOrigin,
	})
	rp := sha256.Sum256([]byte(o.RPID))
	auth := append(rp[:], o.Drapeaux, 0, 0, 0, 0)

	hCD := sha256.Sum256(cd)
	condense := sha256.Sum256(append(append([]byte{}, auth...), hCD[:]...))
	sig, err := a.priv.Sign(rand.Reader, condense[:], crypto.SHA256)
	if err != nil {
		panic(err)
	}
	return webauthn.Assertion{
		CredentialID:      a.Cle.ID,
		AuthenticatorData: webauthn.Encoder64(auth),
		ClientDataJSON:    webauthn.Encoder64(cd),
		Signature:         webauthn.Encoder64(sig),
	}
}
