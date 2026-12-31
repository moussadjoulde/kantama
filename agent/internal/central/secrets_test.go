package central

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/secrets"
	"kantama/agent/internal/webauthn"
)

// commandeurNote : note chaque commande ; « afficher » écrit dans la sortie la valeur d'une variable
// telle que l'action la lirait (ici : passée en dernier argument).
type commandeurNote struct {
	mu        sync.Mutex
	commandes []string
}

func (c *commandeurNote) Executer(_ context.Context, ligne func(string, string), nom string, args ...string) (int, error) {
	c.mu.Lock()
	c.commandes = append(c.commandes, nom+" "+strings.Join(args, " "))
	c.mu.Unlock()
	if len(args) > 0 {
		ligne(actions.FluxSortie, "valeur lue : "+args[len(args)-1])
	}
	return 0, nil
}

func (c *commandeurNote) Sortie(context.Context, string, ...string) ([]byte, error) {
	return []byte("c0ffee\n"), nil
}

type vecteursLot struct {
	IdentiteGraine string `json:"identite_graine"`
	CleScalaire    string `json:"cle_scalaire"`
	Valeurs        []struct {
		Clair string `json:"clair"`
	} `json:"valeurs"`
	Lot struct {
		Octets    string `json:"octets"`
		Empreinte string `json:"empreinte"`
	} `json:"lot"`
}

// Le lot des vecteurs partagés (scellé par lib/secrets.ts) appliqué de bout en bout par l'exécuteur :
// vérification avant le reçu, écriture du fichier, recréation du service compose qui le cite, résultat
// signé sans aucune valeur, puis masquage de ces valeurs dans la sortie d'une action métier.
func TestExecuteurSecrets(t *testing.T) {
	_, ici, _, _ := runtime.Caller(0)
	data, err := os.ReadFile(filepath.Join(filepath.Dir(ici), "..", "..", "..", "spec", "vecteurs", "secrets-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v vecteursLot
	if err := json.Unmarshal(data, &v); err != nil {
		t.Fatal(err)
	}
	graine, _ := hex.DecodeString(v.IdentiteGraine)
	id, _ := identite.DepuisGraine(graine)
	d, _ := hex.DecodeString(v.CleScalaire)
	cle, _ := secrets.DepuisScalaire(d)
	lot, _ := webauthn.Decoder64(v.Lot.Octets)

	dir := t.TempDir()
	m, err := manifeste.Analyser([]byte(`version: 1
project: {name: kaloum-shop}
environments: [production, preproduction]
services:
  - {name: api_payment, kind: compose, compose: compose.yml}
  - {name: api_core, kind: compose, compose: autre.yml}
actions:
  - id: payments.afficher
    label: Afficher
    level: single
    params: [{name: texte, type: string, required: true}]
    run: {service: api_payment, command: [echo, "{texte}"]}
`))
	if err != nil {
		t.Fatal(err)
	}
	mag := &secrets.Magasin{Dossier: filepath.Join(dir, "etat"), Manifeste: m, Base: dir}
	// Le fichier compose de api_payment cite le fichier de variables ; celui de api_core, non.
	compose := "services:\n  api_payment:\n    image: x\n    env_file:\n      - path: " + filepath.ToSlash(mag.Fichier("production", "api_payment")) + "\n        format: raw\n"
	_ = os.WriteFile(filepath.Join(dir, "compose.yml"), []byte(compose), 0o600)
	_ = os.WriteFile(filepath.Join(dir, "autre.yml"), []byte("services: {}\n"), 0o600)
	cmd := &commandeurNote{}
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Coffre: &secrets.Coffre{Cle: cle, Magasin: mag, Agent: id.Empreinte()},
		Actions: &actions.Executant{Manifeste: m, Base: dir, Cmd: cmd, Secrets: mag.Valeurs, FichierVariables: mag.Fichier, Surcouche: mag.SurcoucheExistante}}
	cat := m.Catalogue()
	accepte := func(oid, env, service, empreinte string, piece []byte) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: oid, Project: "kaloum-shop", Env: env, Action: "core.secrets.apply"}, Action: cat["core.secrets.apply"],
			Valeurs: map[string]string{"service": service, "batch": empreinte}, SHA256: "ab", PieceJointe: piece}
	}

	// Refus AVANT le reçu : lot absent, lot substitué (octets différents de l'empreinte signée).
	if err := ex.Reserver(accepte("ord-1", "production", "api_payment", v.Lot.Empreinte, nil)); err == nil {
		t.Fatal("ordre sans lot accepté")
	}
	autre := append([]byte{}, lot...)
	autre[len(autre)-3] = ' '
	if err := ex.Reserver(accepte("ord-2", "production", "api_payment", v.Lot.Empreinte, autre)); err == nil || !strings.Contains(err.Error(), "empreinte diffère") {
		t.Fatalf("lot substitué : %v", err)
	}
	// Bon lot présenté pour un autre service : refusé (le lot nomme son service).
	if err := ex.Reserver(accepte("ord-3", "production", "api_core", v.Lot.Empreinte, lot)); err == nil {
		t.Fatal("lot appliqué à un autre service")
	}
	if _, err := os.Stat(mag.Fichier("production", "api_payment")); !os.IsNotExist(err) {
		t.Fatal("un lot refusé a écrit quelque chose")
	}

	a := accepte("ord-4", "production", "api_payment", v.Lot.Empreinte, lot)
	if err := ex.Reserver(a); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(a)
	ex.Attendre()

	var res Resultat
	var brut []byte
	var deroule []string
	for _, msg := range boite.prendre() {
		switch msg["type"] {
		case "execution":
			deroule = append(deroule, msg["step"].(string)+":"+msg["line"].(string))
		case "result":
			brut, _ = webauthn.Decoder64(msg["result"].(string))
			sig, _ := webauthn.Decoder64(msg["signature"].(string))
			if !identite.VerifierDomaine(id.Public, sig, identite.DomaineResultat, brut) {
				t.Fatal("signature du résultat invalide")
			}
			_ = json.Unmarshal(brut, &res)
		}
	}
	if res.Status != "succeeded" || res.Effect != "recreated" || res.Revision == nil || *res.Revision != 1 || res.Service != "api_payment" ||
		strings.Join(res.Set, ",") != "DATABASE_URL,DJOMY_CLIENT_SECRET,MESSAGE" || strings.Join(res.Unset, ",") != "ANCIENNE" {
		t.Fatalf("résultat : %s", brut)
	}
	if len(cmd.commandes) != 1 || !strings.Contains(cmd.commandes[0], "up --detach --no-deps --no-build --force-recreate api_payment") {
		t.Fatalf("commandes : %q", cmd.commandes)
	}
	tout := string(brut) + strings.Join(deroule, "\n")
	for _, x := range v.Valeurs[:3] {
		if strings.Contains(tout, x.Clair) {
			t.Fatalf("valeur %q dans le résultat ou le déroulé", x.Clair)
		}
	}

	// Une action métier qui affiche un secret : la valeur exacte est masquée, quel que soit son format
	// (MESSAGE n'a aucun motif reconnaissable : seul le masquage des valeurs connues le cache).
	message := v.Valeurs[2].Clair
	acc := &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: "ord-5", Project: "kaloum-shop", Env: "production", Action: "payments.afficher"},
		Action: cat["payments.afficher"], Valeurs: map[string]string{"texte": "avant " + message + " après"}, SHA256: "ab"}
	if err := ex.Reserver(acc); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(acc)
	ex.Attendre()
	deroule = nil
	for _, msg := range boite.prendre() {
		if msg["type"] == "execution" {
			deroule = append(deroule, msg["line"].(string))
		}
		if msg["type"] == "result" {
			b, _ := webauthn.Decoder64(msg["result"].(string))
			deroule = append(deroule, string(b))
		}
	}
	joint := strings.Join(deroule, "\n")
	if !strings.Contains(joint, "valeur lue : avant •••• après") {
		t.Fatalf("sortie non masquée :\n%s", joint)
	}
	// La commande signée (paramètres) reste ce que le signataire a vu ; la SORTIE ne contient plus la valeur.
	for _, l := range deroule[:len(deroule)-1] {
		if strings.Contains(l, message) && !strings.HasPrefix(l, "$ ") {
			t.Fatalf("valeur dans la sortie : %q", l)
		}
	}

	// Service compose dont le compose ne cite pas le fichier de variables : la surcouche compose (dernier -f) porte les
	// variables Kantama, le service est donc recréé quand même.
	lot2 := []byte(`{"v":1,"agent":"` + id.Empreinte() + `","project":"kaloum-shop","env":"production","service":"api_core","key_id":"` + cle.ID() + `","base":0,"changes":[{"name":"VIEUX","op":"unset"}]}`)
	a6 := accepte("ord-6", "production", "api_core", secrets.EmpreinteLot(lot2), lot2)
	if err := ex.Reserver(a6); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(a6)
	ex.Attendre()
	for _, msg := range boite.prendre() {
		if msg["type"] == "result" {
			b, _ := webauthn.Decoder64(msg["result"].(string))
			_ = json.Unmarshal(b, &res)
		}
	}
	if res.Status != "succeeded" || res.Effect != "recreated" || len(cmd.commandes) != 3 {
		t.Fatalf("compose sans référence : %+v %q", res, cmd.commandes)
	}
	// La surcouche (variables Kantama de production) passe en DERNIER -f, juste avant la commande, aux deux recréations.
	for _, i := range []int{0, 2} {
		if c := cmd.commandes[i]; !strings.Contains(c, manifeste.NomSurcouche+" up --detach") {
			t.Fatalf("surcouche absente ou pas en dernier : %q", c)
		}
	}
}
