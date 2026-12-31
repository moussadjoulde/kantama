package identite

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"strings"
)

// Domaines de signature de l'agent (docs/protocole-central-agent.md, §1). Chaque
// usage a son préfixe : une signature ne peut jamais servir à autre chose.
const (
	DomaineEnrolement     = "kantama/enrolement/v1"
	DomaineEnrolementEtat = "kantama/enrolement-etat/v1"
	DomaineConnexion      = "kantama/connexion/v1"
	DomaineRecu           = "kantama/recu/v1"
	DomaineResultat       = "kantama/resultat/v1" // fin d'exécution d'un ordre (lot 3)
	DomaineAvis           = "kantama/avis/v1"     // fait constaté par l'agent sans ordre : prévisualisation échue (lot 3b)
	// Annonce de la clé publique de chiffrement de l'agent (lot 5) : la console ne chiffre un secret
	// que pour une clé signée par l'identité de l'agent dont elle connaît l'empreinte.
	DomaineCleChiffrement = "kantama/cle-chiffrement/v1"
)

// MessageDomaine construit `domaine ‖ 0x00 ‖ morceau1 ‖ 0x00 ‖ morceau2 …`.
func MessageDomaine(domaine string, morceaux ...[]byte) []byte {
	var b bytes.Buffer
	b.WriteString(domaine)
	for _, m := range morceaux {
		b.WriteByte(0)
		b.Write(m)
	}
	return b.Bytes()
}

// SignerDomaine signe un message préfixé par son domaine.
func (i *Identite) SignerDomaine(domaine string, morceaux ...[]byte) []byte {
	return i.Signer(MessageDomaine(domaine, morceaux...))
}

// VerifierDomaine vérifie une signature produite par SignerDomaine.
func VerifierDomaine(pub ed25519.PublicKey, sig []byte, domaine string, morceaux ...[]byte) bool {
	return len(pub) == ed25519.PublicKeySize && ed25519.Verify(pub, MessageDomaine(domaine, morceaux...), sig)
}

// EmpreinteDe calcule l'empreinte (16 hex) d'une clé publique Ed25519.
func EmpreinteDe(pub ed25519.PublicKey) string {
	h := sha256.Sum256(pub)
	return hex.EncodeToString(h[:8])
}

// Groupee présente une empreinte par groupes de 4 : « c41e 9a07 5d2f 7be0 ».
func Groupee(empreinte string) string {
	var parts []string
	for i := 0; i < len(empreinte); i += 4 {
		j := i + 4
		if j > len(empreinte) {
			j = len(empreinte)
		}
		parts = append(parts, empreinte[i:j])
	}
	return strings.Join(parts, " ")
}
