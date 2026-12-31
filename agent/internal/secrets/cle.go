// Package secrets : variables et secrets des projets, chiffrés de bout en bout (lot 5).
//
// Le serveur central ne voit jamais une valeur en clair :
//
//   - l'agent garde une paire de clés d'échange ECDH P-256 (chiffrement.pem, droits 0600) et annonce
//     sa clé publique au central, SIGNÉE par son identité Ed25519 (domaine kantama/cle-chiffrement/v1) ;
//   - la console vérifie cette signature (et que la clé d'identité correspond à l'empreinte de l'agent),
//     puis chiffre chaque valeur dans le navigateur pour cette clé seulement (ECDH éphémère, HKDF-SHA256,
//     AES-256-GCM, contexte agent/projet/environnement/service/nom en données associées) ;
//   - l'ordre signé core.secrets.apply n'engage que l'empreinte SHA-256 du lot chiffré : l'agent refuse
//     un lot dont les octets diffèrent, le déchiffre, écrit le fichier de variables du service (0600),
//     puis redémarre ce qu'il faut. Le résultat signé ne contient aucune valeur.
//
// Format : docs/protocole-central-agent.md §10.
package secrets

import (
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"kantama/agent/internal/identite"
	"kantama/agent/internal/webauthn"
)

// Algorithme annoncé : échange P-256, dérivation HKDF-SHA256, chiffrement AES-256-GCM.
const Algorithme = "P256-HKDF-SHA256-A256GCM"

// FichierCle : clé privée de chiffrement de l'agent, à côté de identite.pem.
const FichierCle = "chiffrement.pem"

// Cle : la paire de clés d'échange de l'agent. La clé privée ne quitte jamais la machine.
type Cle struct {
	prive *ecdh.PrivateKey
}

// ChargerOuCreer lit la clé de `chemin`, ou la crée (droits 0600) si elle n'existe pas encore :
// un agent enrôlé avant le lot 5 la génère ainsi à sa première connexion.
func ChargerOuCreer(chemin string) (*Cle, bool, error) {
	data, err := os.ReadFile(chemin)
	if err == nil {
		c, err := lire(data)
		return c, false, err
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, false, err
	}
	prive, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, false, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(prive)
	if err != nil {
		return nil, false, err
	}
	if err := os.MkdirAll(filepath.Dir(chemin), 0o700); err != nil {
		return nil, false, err
	}
	f, err := os.OpenFile(chemin, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, false, err
	}
	defer f.Close()
	if err := pem.Encode(f, &pem.Block{Type: "PRIVATE KEY", Bytes: der}); err != nil {
		return nil, false, err
	}
	return &Cle{prive: prive}, true, f.Sync()
}

func lire(data []byte) (*Cle, error) {
	bloc, _ := pem.Decode(data)
	if bloc == nil || bloc.Type != "PRIVATE KEY" {
		return nil, errors.New("clé de chiffrement : PEM PRIVATE KEY attendu")
	}
	k, err := x509.ParsePKCS8PrivateKey(bloc.Bytes)
	if err != nil {
		return nil, err
	}
	switch p := k.(type) {
	case *ecdh.PrivateKey:
		if p.Curve() == ecdh.P256() {
			return &Cle{prive: p}, nil
		}
	case interface {
		ECDH() (*ecdh.PrivateKey, error)
	}: // *ecdsa.PrivateKey (P-256 lu en ECDSA)
		if e, err := p.ECDH(); err == nil && e.Curve() == ecdh.P256() {
			return &Cle{prive: e}, nil
		}
	}
	return nil, errors.New("clé de chiffrement : P-256 attendue")
}

// DepuisScalaire construit une clé à partir de son scalaire (32 octets) : vecteurs de test seulement.
func DepuisScalaire(d []byte) (*Cle, error) {
	p, err := ecdh.P256().NewPrivateKey(d)
	if err != nil {
		return nil, err
	}
	return &Cle{prive: p}, nil
}

// Publique : point non compressé (65 octets, 0x04 ‖ X ‖ Y), tel que WebCrypto l'importe en « raw ».
func (c *Cle) Publique() []byte { return c.prive.PublicKey().Bytes() }

// Partage : secret ECDH (coordonnée X, 32 octets) entre la clé privée de l'agent et une clé publique
// P-256 non compressée. Sert aussi aux sauvegardes (lot 5), sous un autre domaine de dérivation.
func (c *Cle) Partage(publique []byte) ([]byte, error) {
	pub, err := ecdh.P256().NewPublicKey(publique)
	if err != nil {
		return nil, err
	}
	return c.prive.ECDH(pub)
}

// ID : 16 caractères hexadécimaux, les 8 premiers octets de SHA-256(clé publique). Chaque lot le
// rappelle : un lot chiffré pour une autre clé (agent réinstallé) est refusé avec un message clair.
func (c *Cle) ID() string { return IDDe(c.Publique()) }

// IDDe : identifiant d'une clé publique (65 octets).
func IDDe(pub []byte) string {
	h := sha256.Sum256(pub)
	return hex.EncodeToString(h[:8])
}

// Annonce : les octets signés par l'identité de l'agent (domaine kantama/cle-chiffrement/v1).
type Annonce struct {
	V         int    `json:"v"`
	Agent     string `json:"agent"` // empreinte de l'identité Ed25519 qui signe
	Alg       string `json:"alg"`
	KeyID     string `json:"key_id"`
	PublicKey string `json:"public_key"` // base64url du point non compressé
}

// Annoncer renvoie les octets de l'annonce et leur signature Ed25519. Les octets ne dépendent que
// des deux clés : la même annonce part à chaque connexion.
func (c *Cle) Annoncer(id *identite.Identite) (octets, signature []byte) {
	octets, _ = json.Marshal(Annonce{V: 1, Agent: id.Empreinte(), Alg: Algorithme, KeyID: c.ID(), PublicKey: webauthn.Encoder64(c.Publique())})
	return octets, id.SignerDomaine(identite.DomaineCleChiffrement, octets)
}

// VerifierAnnonce : ce que fait la console (et le central) avant d'accepter une clé publique :
// signature de l'identité, empreinte de cette identité, cohérence de la clé et de son identifiant.
func VerifierAnnonce(pubIdentite []byte, octets, signature []byte) (*Annonce, error) {
	if !identite.VerifierDomaine(pubIdentite, signature, identite.DomaineCleChiffrement, octets) {
		return nil, errors.New("annonce de clé : signature invalide")
	}
	var a Annonce
	if err := json.Unmarshal(octets, &a); err != nil {
		return nil, fmt.Errorf("annonce de clé illisible : %w", err)
	}
	pub, err := webauthn.Decoder64(a.PublicKey)
	if err != nil {
		return nil, errors.New("annonce de clé : clé publique illisible")
	}
	if _, err := ecdh.P256().NewPublicKey(pub); err != nil {
		return nil, errors.New("annonce de clé : point P-256 invalide")
	}
	switch {
	case a.V != 1 || a.Alg != Algorithme:
		return nil, errors.New("annonce de clé : version ou algorithme inconnus")
	case a.Agent != identite.EmpreinteDe(pubIdentite):
		return nil, errors.New("annonce de clé : empreinte de l'agent différente")
	case a.KeyID != IDDe(pub):
		return nil, errors.New("annonce de clé : identifiant de clé incohérent")
	}
	return &a, nil
}
