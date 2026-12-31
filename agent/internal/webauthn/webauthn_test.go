package webauthn_test

import (
	"errors"
	"testing"

	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

var pol = webauthn.Politique{
	RPID:     "console.exemple.com",
	Origines: []string{"https://console.exemple.com"},
	ExigerUV: true,
}

var bon = webauthntest.Options{RPID: "console.exemple.com", Origine: "https://console.exemple.com"}

func TestAssertionsValides(t *testing.T) {
	defi := []byte("0123456789abcdef0123456789abcdef")
	for _, a := range []*webauthntest.Authentificateur{
		webauthntest.NouveauES256("es256"),
		webauthntest.NouveauRS256("rs256"),
	} {
		if err := webauthn.Verifier(a.Signer(defi, bon), a.Cle, defi, pol); err != nil {
			t.Fatalf("%s : assertion valide refusée : %v", a.Cle.Label, err)
		}
	}
}

func TestRefus(t *testing.T) {
	defi := []byte("0123456789abcdef0123456789abcdef")
	a := webauthntest.NouveauES256("pc")
	autre := webauthntest.NouveauES256("autre")

	cas := []struct {
		nom     string
		assert  webauthn.Assertion
		cle     webauthn.Cle
		defi    []byte
		attendu error
	}{
		{"autre défi", a.Signer([]byte("autre"), bon), a.Cle, defi, webauthn.ErrDefi},
		{"autre origine", a.Signer(defi, webauthntest.Options{RPID: bon.RPID, Origine: "https://pirate.exemple"}), a.Cle, defi, webauthn.ErrOrigine},
		{"cross-origin", a.Signer(defi, webauthntest.Options{RPID: bon.RPID, Origine: bon.Origine, CrossOrigin: true}), a.Cle, defi, webauthn.ErrOrigine},
		{"autre rpId", a.Signer(defi, webauthntest.Options{RPID: "pirate.exemple", Origine: bon.Origine}), a.Cle, defi, webauthn.ErrRPID},
		{"création au lieu d'obtention", a.Signer(defi, webauthntest.Options{RPID: bon.RPID, Origine: bon.Origine, Type: "webauthn.create"}), a.Cle, defi, webauthn.ErrType},
		{"sans présence", a.Signer(defi, webauthntest.Options{RPID: bon.RPID, Origine: bon.Origine, Drapeaux: 0x04}), a.Cle, defi, webauthn.ErrPresence},
		{"sans vérification", a.Signer(defi, webauthntest.Options{RPID: bon.RPID, Origine: bon.Origine, Drapeaux: 0x01}), a.Cle, defi, webauthn.ErrVerifie},
		{"signée par une autre passkey", autre.Signer(defi, bon), a.Cle, defi, webauthn.ErrSignature},
	}
	for _, c := range cas {
		t.Run(c.nom, func(t *testing.T) {
			if err := webauthn.Verifier(c.assert, c.cle, c.defi, pol); !errors.Is(err, c.attendu) {
				t.Fatalf("attendu %v, obtenu %v", c.attendu, err)
			}
		})
	}
}

func TestDonneesFalsifiees(t *testing.T) {
	defi := []byte("0123456789abcdef0123456789abcdef")
	a := webauthntest.NouveauES256("pc")
	as := a.Signer(defi, bon)

	// Le central change un octet de authenticatorData (ex. pour forcer UV) :
	auth, _ := webauthn.Decoder64(as.AuthenticatorData)
	auth[36] ^= 0xff
	as.AuthenticatorData = webauthn.Encoder64(auth)
	if err := webauthn.Verifier(as, a.Cle, defi, pol); !errors.Is(err, webauthn.ErrSignature) {
		t.Fatalf("authenticatorData falsifié accepté : %v", err)
	}
}

func TestCleIncoherente(t *testing.T) {
	a := webauthntest.NouveauRS256("rsa")
	cle := a.Cle
	cle.Alg = webauthn.AlgES256 // clé RSA déclarée P-256
	defi := []byte("x")
	if err := webauthn.Verifier(a.Signer(defi, bon), cle, defi, pol); !errors.Is(err, webauthn.ErrCle) {
		t.Fatalf("attendu ErrCle, obtenu %v", err)
	}
}

// App mobile native : sur Android, l'origine de l'assertion est « android:apk-key-hash:<SHA-256 du
// certificat> ». Elle n'est acceptée que si la politique épinglée la déclare, comme toute origine.
func TestOrigineAndroidNative(t *testing.T) {
	defi := []byte("0123456789abcdef0123456789abcdef")
	a := webauthntest.NouveauES256("téléphone")
	cert := make([]byte, 32)
	cert[0] = 0x4b
	notre := webauthn.PrefixeAndroid + webauthn.Encoder64(cert)
	cert[0] = 0x00
	autreApp := webauthn.PrefixeAndroid + webauthn.Encoder64(cert)
	avec := webauthn.Politique{RPID: pol.RPID, Origines: []string{"https://console.exemple.com", notre}, ExigerUV: true}

	if err := webauthn.Verifier(a.Signer(defi, webauthntest.Options{RPID: pol.RPID, Origine: notre}), a.Cle, defi, avec); err != nil {
		t.Fatalf("assertion de l'app déclarée refusée : %v", err)
	}
	if err := webauthn.Verifier(a.Signer(defi, webauthntest.Options{RPID: pol.RPID, Origine: notre}), a.Cle, defi, pol); !errors.Is(err, webauthn.ErrOrigine) {
		t.Fatalf("origine de l'app NON déclarée acceptée : %v", err)
	}
	if err := webauthn.Verifier(a.Signer(defi, webauthntest.Options{RPID: pol.RPID, Origine: autreApp}), a.Cle, defi, avec); !errors.Is(err, webauthn.ErrOrigine) {
		t.Fatalf("une autre application (autre certificat) acceptée : %v", err)
	}
}

func TestControlerOrigine(t *testing.T) {
	cle := webauthn.Encoder64(make([]byte, 32))
	bonnes := []string{
		"https://console.exemple.com", "https://kantama.kaloumshop.example:8443", "http://localhost:3100", "http://127.0.0.1:3000",
		"http://localhost", webauthn.PrefixeAndroid + cle,
	}
	for _, o := range bonnes {
		if err := webauthn.ControlerOrigine(o); err != nil {
			t.Errorf("%q refusée : %v", o, err)
		}
	}
	mauvaises := []string{
		"", "*", "console.exemple.com", "https://", "https://exemple.com/", "https://exemple.com/a", "https://exemple.com?x", "https://u@exemple.com",
		"https://exemple.com:", "https://exemple.com:44x", "http://exemple.com", "http://192.168.1.10:3000", "ftp://exemple.com", "ios:bundle-id:app",
		webauthn.PrefixeAndroid, webauthn.PrefixeAndroid + "AAAA", webauthn.PrefixeAndroid + cle + "=", webauthn.PrefixeAndroid + webauthn.Encoder64(make([]byte, 20)),
		webauthn.PrefixeAndroid + "Kw+/" + cle[4:],
	}
	for _, o := range mauvaises {
		if err := webauthn.ControlerOrigine(o); !errors.Is(err, webauthn.ErrOrigineMalformee) {
			t.Errorf("%q acceptée (%v)", o, err)
		}
	}
}
