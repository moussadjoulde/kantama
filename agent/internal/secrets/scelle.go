package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/sha256"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

// Une valeur scellée (base64url dans le lot) :
//
//	0x01 ‖ clé publique éphémère (65 octets) ‖ nonce (12 octets) ‖ chiffré AES-256-GCM ‖ étiquette (16 octets)
//
//	secret partagé = ECDH(éphémère, clé de l'agent), coordonnée X (32 octets, comme WebCrypto deriveBits)
//	clé AES        = HKDF-SHA256(secret, sel = éphémère ‖ clé de l'agent, info = "kantama/secret/v1", 32 octets)
//	données assoc. = "kantama/secret/v1" ‖ 0 ‖ agent ‖ 0 ‖ projet ‖ 0 ‖ environnement ‖ 0 ‖ service ‖ 0 ‖ nom
//
// Les données associées attachent la valeur à SA variable : le central ne peut pas déplacer un chiffré
// d'une variable, d'un service, d'un environnement ou d'un projet à l'autre sans que l'agent le refuse.
const (
	DomaineSecret   = "kantama/secret/v1"
	versionScelle   = 0x01
	taillePublique  = 65
	tailleNonce     = 12
	tailleEtiquette = 16
	// ValeurMax : octets d'une valeur en clair (une ligne d'un fichier de variables).
	ValeurMax = 4096
	// ScelleMin et ScelleMax : bornes d'une valeur scellée (le central les vérifie aussi).
	ScelleMin = 1 + taillePublique + tailleNonce + tailleEtiquette
	ScelleMax = ScelleMin + ValeurMax
)

// Contexte : à quoi une valeur est attachée.
type Contexte struct {
	Agent, Projet, Env, Service, Nom string
}

// DonneesAssociees : les octets authentifiés (non chiffrés) d'une valeur.
func (c Contexte) DonneesAssociees() []byte {
	return []byte(strings.Join([]string{DomaineSecret, c.Agent, c.Projet, c.Env, c.Service, c.Nom}, "\x00"))
}

// ErrScelle : valeur indéchiffrable (autre clé, autre contexte, octets modifiés).
var ErrScelle = errors.New("valeur scellée indéchiffrable")

// Ouvrir déchiffre une valeur scellée pour cette clé et ce contexte.
func (c *Cle) Ouvrir(ctx Contexte, scelle []byte) ([]byte, error) {
	if len(scelle) < ScelleMin || len(scelle) > ScelleMax || scelle[0] != versionScelle {
		return nil, fmt.Errorf("%w : format", ErrScelle)
	}
	ephOctets := scelle[1 : 1+taillePublique]
	nonce := scelle[1+taillePublique : 1+taillePublique+tailleNonce]
	chiffre := scelle[1+taillePublique+tailleNonce:]
	eph, err := ecdh.P256().NewPublicKey(ephOctets)
	if err != nil {
		return nil, fmt.Errorf("%w : clé éphémère", ErrScelle)
	}
	partage, err := c.prive.ECDH(eph)
	if err != nil {
		return nil, fmt.Errorf("%w : échange", ErrScelle)
	}
	cleAES, err := hkdf.Key(sha256.New, partage, append(append([]byte{}, ephOctets...), c.Publique()...), DomaineSecret, 32)
	if err != nil {
		return nil, err
	}
	bloc, err := aes.NewCipher(cleAES)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(bloc)
	if err != nil {
		return nil, err
	}
	clair, err := gcm.Open(nil, nonce, chiffre, ctx.DonneesAssociees())
	if err != nil {
		return nil, ErrScelle
	}
	return clair, nil
}

// ValiderValeur : une valeur doit tenir sur une ligne d'un fichier de variables (docker --env-file,
// compose env_file en format raw) : UTF-8, 4 096 octets au plus, ni retour à la ligne ni caractère
// de contrôle (la tabulation est admise). La console applique la même règle avant de chiffrer.
func ValiderValeur(v []byte) error {
	if len(v) > ValeurMax {
		return fmt.Errorf("plus de %d octets", ValeurMax)
	}
	if !utf8.Valid(v) {
		return errors.New("UTF-8 invalide")
	}
	for _, r := range string(v) {
		if (r < 0x20 && r != '\t') || r == 0x7f {
			return errors.New("retour à la ligne ou caractère de contrôle interdit")
		}
	}
	return nil
}
