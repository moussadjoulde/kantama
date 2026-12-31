// Package webauthn vérifie des assertions WebAuthn (passkeys) côté agent.
//
// L'agent ne fait pas confiance au serveur central : il vérifie lui-même que
// l'assertion a été produite par une passkey de sa liste de confiance, pour le
// défi exact qu'il a recalculé, sur l'origine et le rpId qu'il a épinglés.
package webauthn

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
)

// Algorithmes COSE pris en charge.
const (
	AlgES256 = -7   // ECDSA P-256 + SHA-256 (Apple, Android, la plupart des clés)
	AlgRS256 = -257 // RSASSA-PKCS1-v1_5 + SHA-256 (certains Windows Hello)
)

const (
	drapeauUP = 0x01 // présence de l'utilisateur
	drapeauUV = 0x04 // utilisateur vérifié (biométrie / code)
)

// Cle est une passkey de confiance, telle qu'épinglée par l'agent.
type Cle struct {
	ID        string `json:"id"`         // credential id, base64url
	Alg       int    `json:"alg"`        // AlgES256 ou AlgRS256
	PublicKey string `json:"public_key"` // SPKI DER, base64url
	Label     string `json:"label"`      // ex. « PC HP du super admin »
	AddedAt   int64  `json:"added_at"`   // secondes Unix
	// Member (équipe, lot B) : membre de l'espace à qui appartient la passkey. Vide : le propriétaire
	// de l'espace (toutes les passkeys d'une liste antérieure au lot B sont les siennes).
	Member string `json:"member,omitempty"`
	// RPID (domaine personnalisé, lot E) : relying party de la passkey quand elle a été créée sur le domaine
	// d'un client (ops.client.com). Vide : le RP ID principal, épinglé à l'enrôlement. Une passkey n'est
	// vérifiée que contre la politique de SON relying party, ajoutée par l'ordre signé core.rp.add.
	RPID string `json:"rp_id,omitempty"`
}

// Assertion est la réponse du navigateur à navigator.credentials.get().
type Assertion struct {
	CredentialID      string `json:"credential_id"`
	AuthenticatorData string `json:"authenticator_data"`
	ClientDataJSON    string `json:"client_data_json"`
	Signature         string `json:"signature"`
}

// Politique : ce que l'agent exige, indépendamment de ce que dit le central.
type Politique struct {
	RPID     string   // ex. « console.exemple.com »
	Origines []string // ex. « https://console.exemple.com »
	ExigerUV bool     // biométrie / code obligatoire
}

// Erreurs repérables par les appelants et les tests.
var (
	ErrEncodage   = errors.New("webauthn: encodage invalide")
	ErrType       = errors.New("webauthn: type de clientData inattendu")
	ErrDefi       = errors.New("webauthn: défi différent")
	ErrOrigine    = errors.New("webauthn: origine non autorisée")
	ErrRPID       = errors.New("webauthn: rpId différent")
	ErrPresence   = errors.New("webauthn: présence de l'utilisateur absente")
	ErrVerifie    = errors.New("webauthn: utilisateur non vérifié")
	ErrSignature  = errors.New("webauthn: signature invalide")
	ErrAlgorithme = errors.New("webauthn: algorithme non pris en charge")
	ErrCle        = errors.New("webauthn: clé publique invalide")
)

// PrefixeAndroid : origine d'une assertion faite par une application Android NATIVE
// (Credential Manager) : « android:apk-key-hash: » suivi du SHA-256 du certificat de
// signature de l'APK, en base64url sans remplissage. Un navigateur, lui, donne « https://… ».
const PrefixeAndroid = "android:apk-key-hash:"

// ErrOrigineMalformee : une origine de la politique n'a aucune des formes admises.
var ErrOrigineMalformee = errors.New("webauthn: origine malformée")

// ControlerOrigine vérifie la FORME d'une origine de la politique (pas qu'elle est permise :
// seule la liste épinglée le dit). Formes admises :
//   - « https://hôte[:port] », sans chemin, requête, fragment ni identifiants (console, app iOS
//     native : l'origine y est https://<rp_id>) ;
//   - « http://localhost[:port] » ou « http://127.0.0.1[:port] » (essais : un navigateur ne fait
//     de WebAuthn en http que sur la boucle locale) ;
//   - « android:apk-key-hash:<43 caractères base64url> » = SHA-256 (32 octets) du certificat de
//     l'application Android.
//
// Une origine mal formée ne serait jamais présentée par un vrai client : on la refuse pour
// qu'une faute de frappe ou une politique fabriquée se voie à l'enrôlement.
func ControlerOrigine(o string) error {
	if reste, ok := strings.CutPrefix(o, PrefixeAndroid); ok {
		if strings.ContainsAny(reste, "=+/") {
			return fmt.Errorf("%w: %q (base64url sans remplissage attendu)", ErrOrigineMalformee, o)
		}
		h, err := base64.RawURLEncoding.DecodeString(reste)
		if err != nil || len(h) != sha256.Size {
			return fmt.Errorf("%w: %q (SHA-256 du certificat attendu, 32 octets)", ErrOrigineMalformee, o)
		}
		return nil
	}
	schema, hote, ok := strings.Cut(o, "://")
	if !ok || hote == "" || strings.ContainsAny(hote, "/?#@ \\") || strings.HasSuffix(hote, ":") {
		return fmt.Errorf("%w: %q", ErrOrigineMalformee, o)
	}
	nom := hote
	if i := strings.LastIndex(hote, ":"); i > 0 && !strings.HasSuffix(hote, "]") {
		nom = hote[:i]
		for _, c := range hote[i+1:] {
			if c < '0' || c > '9' {
				return fmt.Errorf("%w: %q (port)", ErrOrigineMalformee, o)
			}
		}
	}
	switch schema {
	case "https":
		return nil
	case "http":
		// Boucle locale seulement (RFC 6761 : « localhost » et ses sous-domaines, que les navigateurs
		// traitent comme un contexte sûr). Sert aux essais du domaine personnalisé (ops.localhost).
		if nom == "localhost" || nom == "127.0.0.1" || strings.HasSuffix(nom, ".localhost") {
			return nil
		}
		return fmt.Errorf("%w: %q (http seulement sur la boucle locale)", ErrOrigineMalformee, o)
	default:
		return fmt.Errorf("%w: %q", ErrOrigineMalformee, o)
	}
}

// ErrRPMalforme : un relying party (domaine personnalisé) dont le nom ou les origines ne vont pas ensemble.
var ErrRPMalforme = errors.New("webauthn: relying party malformé")

// ControlerRP vérifie un relying party supplémentaire (domaine personnalisé, lot E) : un nom d'hôte en
// minuscules (au moins deux labels, pas d'adresse IP), et des origines web de la forme admise dont l'hôte est
// ce nom ou l'un de ses sous-domaines (règle WebAuthn : le RP ID est un suffixe de l'origine). Aucune origine
// Android : l'app mobile garde le RP ID principal.
func ControlerRP(rpid string, origines []string) error {
	if !reRP.MatchString(rpid) || len(rpid) > 253 {
		return fmt.Errorf("%w: nom %q", ErrRPMalforme, rpid)
	}
	if len(origines) == 0 || len(origines) > 4 {
		return fmt.Errorf("%w: 1 à 4 origines attendues", ErrRPMalforme)
	}
	for _, o := range origines {
		if err := ControlerOrigine(o); err != nil {
			return err
		}
		if strings.HasPrefix(o, PrefixeAndroid) {
			return fmt.Errorf("%w: %q (pas d'origine Android pour un domaine personnalisé)", ErrRPMalforme, o)
		}
		_, hote, _ := strings.Cut(o, "://")
		if i := strings.LastIndex(hote, ":"); i > 0 {
			hote = hote[:i]
		}
		if hote != rpid && !strings.HasSuffix(hote, "."+rpid) {
			return fmt.Errorf("%w: l'origine %q n'est pas sur %q", ErrRPMalforme, o, rpid)
		}
	}
	return nil
}

// MotifRP : nom d'hôte d'un relying party (labels DNS en minuscules, au moins deux, le dernier commence par une
// lettre : jamais une adresse IP).
const MotifRP = `[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?`

var reRP = regexp.MustCompile(`^` + MotifRP + `$`)

// Decoder64 décode du base64url, avec ou sans remplissage.
func Decoder64(s string) ([]byte, error) {
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(s, "="))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrEncodage, err)
	}
	return b, nil
}

// Encoder64 encode en base64url sans remplissage.
func Encoder64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

type clientData struct {
	Type        string `json:"type"`
	Challenge   string `json:"challenge"`
	Origin      string `json:"origin"`
	CrossOrigin bool   `json:"crossOrigin"`
}

// ClePublique décode et contrôle la clé publique d'une passkey.
func (c Cle) ClePublique() (crypto.PublicKey, error) {
	der, err := Decoder64(c.PublicKey)
	if err != nil {
		return nil, err
	}
	pub, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrCle, err)
	}
	switch c.Alg {
	case AlgES256:
		ec, ok := pub.(*ecdsa.PublicKey)
		if !ok || ec.Curve.Params().Name != "P-256" {
			return nil, fmt.Errorf("%w: ES256 attend une clé P-256", ErrCle)
		}
		return ec, nil
	case AlgRS256:
		r, ok := pub.(*rsa.PublicKey)
		if !ok || r.N.BitLen() < 2048 {
			return nil, fmt.Errorf("%w: RS256 attend une clé RSA ≥ 2048 bits", ErrCle)
		}
		return r, nil
	default:
		return nil, fmt.Errorf("%w: %d", ErrAlgorithme, c.Alg)
	}
}

// Verifier contrôle qu'une assertion a été produite par la passkey `cle`
// pour le défi `defi`, dans le respect de la politique `p`.
func Verifier(a Assertion, cle Cle, defi []byte, p Politique) error {
	cdBrut, err := Decoder64(a.ClientDataJSON)
	if err != nil {
		return err
	}
	authData, err := Decoder64(a.AuthenticatorData)
	if err != nil {
		return err
	}
	sig, err := Decoder64(a.Signature)
	if err != nil {
		return err
	}

	var cd clientData
	if err := json.Unmarshal(cdBrut, &cd); err != nil {
		return fmt.Errorf("%w: clientDataJSON: %v", ErrEncodage, err)
	}
	if cd.Type != "webauthn.get" {
		return ErrType
	}
	recu, err := Decoder64(cd.Challenge)
	if err != nil {
		return err
	}
	if subtle.ConstantTimeCompare(recu, defi) != 1 {
		return ErrDefi
	}
	if cd.CrossOrigin || !slices.Contains(p.Origines, cd.Origin) {
		return fmt.Errorf("%w: %q", ErrOrigine, cd.Origin)
	}

	// authenticatorData : rpIdHash (32) | drapeaux (1) | compteur (4) | …
	if len(authData) < 37 {
		return fmt.Errorf("%w: authenticatorData trop court", ErrEncodage)
	}
	attendu := sha256.Sum256([]byte(p.RPID))
	if subtle.ConstantTimeCompare(authData[:32], attendu[:]) != 1 {
		return ErrRPID
	}
	drapeaux := authData[32]
	if drapeaux&drapeauUP == 0 {
		return ErrPresence
	}
	if p.ExigerUV && drapeaux&drapeauUV == 0 {
		return ErrVerifie
	}
	// Le compteur (octets 33-36) est volontairement ignoré : les passkeys
	// synchronisées renvoient toujours 0.

	hCD := sha256.Sum256(cdBrut)
	signe := make([]byte, 0, len(authData)+len(hCD))
	signe = append(signe, authData...)
	signe = append(signe, hCD[:]...)
	condense := sha256.Sum256(signe)

	pub, err := cle.ClePublique()
	if err != nil {
		return err
	}
	switch k := pub.(type) {
	case *ecdsa.PublicKey:
		if !ecdsa.VerifyASN1(k, condense[:], sig) {
			return ErrSignature
		}
	case *rsa.PublicKey:
		if rsa.VerifyPKCS1v15(k, crypto.SHA256, condense[:], sig) != nil {
			return ErrSignature
		}
	default:
		return ErrAlgorithme
	}
	return nil
}
