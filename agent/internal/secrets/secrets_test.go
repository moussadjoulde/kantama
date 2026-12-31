package secrets

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/webauthn"
)

// Vecteurs PARTAGÉS avec la console (spec/vecteurs/secrets-v1.json, produits par lib/secrets.ts avec
// WebCrypto) : l'agent doit ouvrir ce que le navigateur scelle, et annoncer sa clé avec exactement les
// octets et la signature que la console vérifie.
type vecteurs struct {
	IdentiteGraine   string `json:"identite_graine"`
	IdentitePublique string `json:"identite_publique"`
	Empreinte        string `json:"empreinte"`
	CleScalaire      string `json:"cle_scalaire"`
	ClePublique      string `json:"cle_publique"`
	KeyID            string `json:"key_id"`
	Annonce          struct {
		Octets    string `json:"octets"`
		Signature string `json:"signature"`
	} `json:"annonce"`
	Valeurs []struct {
		Contexte contexteJSON `json:"contexte"`
		Clair    string       `json:"clair"`
		Scelle   string       `json:"scelle"`
	} `json:"valeurs"`
	Invalides []struct {
		Raison   string       `json:"raison"`
		Contexte contexteJSON `json:"contexte"`
		Scelle   string       `json:"scelle"`
	} `json:"invalides"`
	Lot struct {
		Octets    string `json:"octets"`
		Empreinte string `json:"empreinte"`
	} `json:"lot"`
}

type contexteJSON struct {
	Agent, Projet, Env, Service, Nom string
}

func (c contexteJSON) ctx() Contexte {
	return Contexte{Agent: c.Agent, Projet: c.Projet, Env: c.Env, Service: c.Service, Nom: c.Nom}
}

func chargerVecteurs(t *testing.T) (*vecteurs, *identite.Identite, *Cle) {
	t.Helper()
	_, ici, _, _ := runtime.Caller(0)
	data, err := os.ReadFile(filepath.Join(filepath.Dir(ici), "..", "..", "..", "spec", "vecteurs", "secrets-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v vecteurs
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	graine, _ := hex.DecodeString(v.IdentiteGraine)
	id, err := identite.DepuisGraine(graine)
	if err != nil {
		t.Fatal(err)
	}
	d, _ := hex.DecodeString(v.CleScalaire)
	cle, err := DepuisScalaire(d)
	if err != nil {
		t.Fatal(err)
	}
	return &v, id, cle
}

func de64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := webauthn.Decoder64(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestVecteursAnnonce(t *testing.T) {
	v, id, cle := chargerVecteurs(t)
	if id.Empreinte() != v.Empreinte || webauthn.Encoder64(id.Public) != v.IdentitePublique {
		t.Fatalf("identité : %s", id.Empreinte())
	}
	if webauthn.Encoder64(cle.Publique()) != v.ClePublique || cle.ID() != v.KeyID {
		t.Fatalf("clé : %s", cle.ID())
	}
	octets, sig := cle.Annoncer(id)
	if webauthn.Encoder64(octets) != v.Annonce.Octets || webauthn.Encoder64(sig) != v.Annonce.Signature {
		t.Fatalf("annonce différente de celle que vérifie la console :\n%s", octets)
	}
	if _, err := VerifierAnnonce(id.Public, octets, sig); err != nil {
		t.Fatal(err)
	}
}

func TestAnnonceSignatureInvalideRefusee(t *testing.T) {
	v, id, cle := chargerVecteurs(t)
	octets, sig := cle.Annoncer(id)
	// Signature modifiée, octets modifiés (autre clé publique), autre identité : tout est refusé.
	mauvaise := append([]byte{}, sig...)
	mauvaise[0] ^= 1
	if _, err := VerifierAnnonce(id.Public, octets, mauvaise); err == nil {
		t.Fatal("signature modifiée acceptée")
	}
	autreCle, _, _ := ChargerOuCreer(filepath.Join(t.TempDir(), "c.pem"))
	substituee := bytes.Replace(octets, []byte(webauthn.Encoder64(cle.Publique())), []byte(webauthn.Encoder64(autreCle.Publique())), 1)
	if _, err := VerifierAnnonce(id.Public, substituee, sig); err == nil {
		t.Fatal("clé publique substituée acceptée")
	}
	autreId, _ := identite.Creer(filepath.Join(t.TempDir(), "i.pem"))
	if _, err := VerifierAnnonce(autreId.Public, octets, sig); err == nil {
		t.Fatal("annonce acceptée pour une autre identité")
	}
	// Une identité qui signe une annonce au nom d'un AUTRE agent (empreinte) est refusée.
	o2, s2 := cle.Annoncer(autreId)
	o2 = bytes.Replace(o2, []byte(autreId.Empreinte()), []byte(v.Empreinte), 1)
	if _, err := VerifierAnnonce(autreId.Public, o2, s2); err == nil {
		t.Fatal("annonce au nom d'un autre agent acceptée")
	}
}

func TestVecteursOuverture(t *testing.T) {
	v, _, cle := chargerVecteurs(t)
	for _, x := range v.Valeurs {
		clair, err := cle.Ouvrir(x.Contexte.ctx(), de64(t, x.Scelle))
		if err != nil || string(clair) != x.Clair {
			t.Fatalf("%s : %q %v", x.Contexte.Nom, clair, err)
		}
	}
	for _, x := range v.Invalides {
		if _, err := cle.Ouvrir(x.Contexte.ctx(), de64(t, x.Scelle)); !errors.Is(err, ErrScelle) {
			t.Fatalf("%s : ouvert (%v)", x.Raison, err)
		}
	}
	// Une autre clé d'agent ne l'ouvre pas.
	autre, _, _ := ChargerOuCreer(filepath.Join(t.TempDir(), "c.pem"))
	if _, err := autre.Ouvrir(v.Valeurs[0].Contexte.ctx(), de64(t, v.Valeurs[0].Scelle)); err == nil {
		t.Fatal("ouvert par une autre clé")
	}
}

func manifesteEssai(t *testing.T) *manifeste.Manifeste {
	t.Helper()
	m, err := manifeste.Analyser([]byte(`version: 1
project: {name: kaloum-shop}
environments: [production, preproduction]
services:
  - {name: api_payment, kind: compose, compose: compose.yml}
`))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestLotVecteurAppliqueEtRefus(t *testing.T) {
	v, _, cle := chargerVecteurs(t)
	dossier := t.TempDir()
	mag := &Magasin{Dossier: dossier, Manifeste: manifesteEssai(t), Base: dossier}
	c := &Coffre{Cle: cle, Magasin: mag, Agent: v.Empreinte}
	lot := de64(t, v.Lot.Octets)
	if EmpreinteLot(lot) != v.Lot.Empreinte {
		t.Fatal("empreinte du lot différente de celle de la console")
	}

	// Un lot dont les octets diffèrent de ceux que l'ordre signe est refusé (substitution par le central).
	modifie := bytes.Replace(lot, []byte(`"base":0`), []byte(`"base":1`), 1)
	if _, err := c.Preparer(modifie, v.Lot.Empreinte, "kaloum-shop", "production", "api_payment"); err == nil || !strings.Contains(err.Error(), "empreinte diffère") {
		t.Fatalf("lot substitué : %v", err)
	}
	if _, err := c.Preparer(nil, v.Lot.Empreinte, "kaloum-shop", "production", "api_payment"); err == nil {
		t.Fatal("ordre sans lot accepté")
	}
	// Bon lot, mais ordre pour un autre service ou environnement : refusé.
	if _, err := c.Preparer(lot, v.Lot.Empreinte, "kaloum-shop", "preproduction", "api_payment"); err == nil {
		t.Fatal("lot appliqué dans un autre environnement")
	}

	p, err := c.Preparer(lot, v.Lot.Empreinte, "kaloum-shop", "production", "api_payment")
	if err != nil {
		t.Fatal(err)
	}
	b, err := mag.Appliquer(p, "ord_essai_lot_1")
	if err != nil || b.Revision != 1 || strings.Join(b.Ecrites, ",") != "DATABASE_URL,DJOMY_CLIENT_SECRET,MESSAGE" || strings.Join(b.Retirees, ",") != "ANCIENNE" {
		t.Fatalf("application : %+v %v", b, err)
	}
	contenu, _ := os.ReadFile(b.Fichier)
	for _, x := range v.Valeurs[:3] {
		if !strings.Contains(string(contenu), x.Contexte.Nom+"="+x.Clair+"\n") {
			t.Fatalf("fichier : %q absent\n%s", x.Contexte.Nom, contenu)
		}
	}
	if runtime.GOOS != "windows" {
		if st, _ := os.Stat(b.Fichier); st.Mode().Perm() != 0o600 {
			t.Fatalf("droits du fichier : %v", st.Mode().Perm())
		}
	}
	// Le même lot ne s'applique pas deux fois : la révision a changé (base 0 → 1).
	if _, err := c.Preparer(lot, v.Lot.Empreinte, "kaloum-shop", "production", "api_payment"); err == nil || !strings.Contains(err.Error(), "ont changé") {
		t.Fatalf("lot rejoué : %v", err)
	}
	// État : versions et révision, sans aucune valeur.
	etat, _ := os.ReadFile(filepath.Join(dossier, FichierEtat))
	for _, x := range v.Valeurs[:3] { // la 4e (une espace) n'est pas dans le lot
		if strings.Contains(string(etat), x.Clair) {
			t.Fatalf("valeur en clair dans %s", FichierEtat)
		}
	}
	inv := mag.Inventorier()
	trouve := false
	for _, i := range inv {
		if i.Env == "production" && i.Service == "api_payment" {
			trouve = i.Revision == 1 && len(i.Variables) == 3 && i.Referenced != nil && !*i.Referenced
		}
	}
	if !trouve {
		t.Fatalf("inventaire : %+v", inv)
	}
	// Masquage : les valeurs de 6 caractères ou plus, les plus longues d'abord.
	vals := mag.Valeurs()
	if len(vals) != 3 || len(vals[0]) < len(vals[1]) {
		t.Fatalf("valeurs à masquer : %d", len(vals))
	}
}

func TestLotFormesRefusees(t *testing.T) {
	_, _, cle := chargerVecteurs(t)
	base := func(changes string) []byte {
		return []byte(`{"v":1,"agent":"a","project":"p","env":"e","service":"s","key_id":"` + cle.ID() + `","base":0,"changes":` + changes + `}`)
	}
	attendu := func(o []byte) Attendu {
		return Attendu{Empreinte: EmpreinteLot(o), Agent: "a", Projet: "p", Env: "e", Service: "s", KeyID: cle.ID()}
	}
	cas := map[string][]byte{
		"aucun changement":   base(`[]`),
		"nom invalide":       base(`[{"name":"1A","op":"unset"}]`),
		"nom réservé":        base(`[{"name":"KANTAMA_ORDRE","op":"unset"}]`),
		"nom en double":      base(`[{"name":"A","op":"unset"},{"name":"A","op":"unset"}]`),
		"opération inconnue": base(`[{"name":"A","op":"drop"}]`),
		"set sans valeur":    base(`[{"name":"A","op":"set"}]`),
		"unset avec valeur":  base(`[{"name":"A","op":"unset","value":"AQ"}]`),
		"champ inconnu":      []byte(`{"v":1,"x":1}`),
		"clé en double":      []byte(`{"v":1,"v":1,"agent":"a","project":"p","env":"e","service":"s","key_id":"` + cle.ID() + `","base":0,"changes":[{"name":"A","op":"unset"}]}`),
		"autre clé":          []byte(`{"v":1,"agent":"a","project":"p","env":"e","service":"s","key_id":"0000000000000000","base":0,"changes":[{"name":"A","op":"unset"}]}`),
	}
	for nom, o := range cas {
		if _, err := AnalyserLot(o, attendu(o)); !errors.Is(err, ErrLot) {
			t.Errorf("%s : %v", nom, err)
		}
	}
	if _, err := AnalyserLot(base(`[{"name":"A","op":"unset"}]`), attendu(base(`[{"name":"A","op":"unset"}]`))); err != nil {
		t.Fatalf("lot valide refusé : %v", err)
	}
}

func TestValeursRefusees(t *testing.T) {
	for _, v := range []string{"a\nb", "a\rb", "a\x00b", "\x7f", string([]byte{0xff}), strings.Repeat("x", ValeurMax+1)} {
		if ValiderValeur([]byte(v)) == nil {
			t.Errorf("valeur acceptée : %q", v)
		}
	}
	if ValiderValeur([]byte("a\tb é 🌍")) != nil {
		t.Error("tabulation et UTF-8 refusés")
	}
}

func TestCleCreeeUneSeuleFois(t *testing.T) {
	chemin := filepath.Join(t.TempDir(), "agent", FichierCle)
	c1, creee, err := ChargerOuCreer(chemin)
	if err != nil || !creee {
		t.Fatal(err)
	}
	c2, creee, err := ChargerOuCreer(chemin)
	if err != nil || creee || c1.ID() != c2.ID() {
		t.Fatalf("clé relue différente : %v", err)
	}
	if runtime.GOOS != "windows" {
		if st, _ := os.Stat(chemin); st.Mode().Perm() != 0o600 {
			t.Fatalf("droits : %v", st.Mode().Perm())
		}
	}
}
