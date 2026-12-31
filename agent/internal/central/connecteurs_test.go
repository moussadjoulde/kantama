package central

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"kantama/agent/internal/connecteurs"
	"kantama/agent/internal/connecteurs/factice"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/secrets"
	"kantama/agent/internal/webauthn"
)

// Lot 6, de bout en bout dans l'agent : un projet SANS service (site Vercel seul) ; son jeton arrive par
// un lot chiffré (core.secrets.apply, cible = le connecteur), l'agent relit aussitôt la plateforme ; un
// ordre core.vercel.promote est vérifié (environnement, jeton présent) puis exécuté ; le résultat signé
// porte le bilan du connecteur. Le jeton n'apparaît dans AUCUN message destiné au central.
func TestExecuteurConnecteurs(t *testing.T) {
	const jeton = "vercel-jeton-essai-7b2f19c0d4e8a6"
	f := factice.Nouveau(jeton)
	srv := httptest.NewServer(f)
	defer srv.Close()
	t.Setenv(connecteurs.VariableEssai, "c6")
	bases, err := connecteurs.BasesEssai(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	_, prive, _ := ed25519.GenerateKey(nil)
	id, _ := identite.DepuisGraine(prive.Seed())
	scalaire := make([]byte, 32)
	scalaire[31] = 7
	cle, err := secrets.DepuisScalaire(scalaire)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	m, err := manifeste.Analyser([]byte(`version: 1
project: {name: vitrine}
environments: [production, preproduction]
connectors:
  - {name: front, provider: vercel, token: VERCEL_TOKEN, project: prj_essai, costs: api}
`))
	if err != nil {
		t.Fatal(err)
	}
	mag := &secrets.Magasin{Dossier: filepath.Join(dir, "etat"), Manifeste: m, Base: dir}
	g := &connecteurs.Gestionnaire{Manifeste: m, Client: &connecteurs.Client{Bases: bases}, Jeton: mag.Valeur}
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Coffre: &secrets.Coffre{Cle: cle, Magasin: mag, Agent: id.Empreinte()}, Connecteurs: g}
	cat := m.Catalogue()

	// Avant le jeton : la plateforme n'est pas lue, et un geste est refusé AVANT le reçu.
	g.Lire(context.Background(), true)
	if e := g.Inventorier()[0]; e.TokenSet || !strings.Contains(e.Error, "jeton absent") || len(f.Appels()) != 0 {
		t.Fatalf("sans jeton : %+v", e)
	}
	promo := func(oid, env string) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: oid, Project: "vitrine", Env: env, Action: "core.vercel.promote"}, Action: cat["core.vercel.promote"],
			Valeurs: map[string]string{"connector": "front", "deployment": "dpl_essai04"}, SHA256: "ab"}
	}
	if err := ex.Reserver(promo("ord-0", "production")); err == nil || !strings.Contains(err.Error(), "jeton absent") {
		t.Fatalf("geste sans jeton : %v", err)
	}

	// Le jeton, scellé pour la clé de l'agent avec la cible « front » (le connecteur).
	lotPour := func(env string) []byte {
		val := sceller(t, cle.Publique(), secrets.Contexte{Agent: id.Empreinte(), Projet: "vitrine", Env: env, Service: "front", Nom: "VERCEL_TOKEN"}, jeton)
		return []byte(`{"v":1,"agent":"` + id.Empreinte() + `","project":"vitrine","env":"` + env + `","service":"front","key_id":"` + cle.ID() +
			`","base":0,"changes":[{"name":"VERCEL_TOKEN","op":"set","value":"` + val + `"}]}`)
	}
	appliquer := func(oid, env string) *ordre.Accepte {
		l := lotPour(env)
		return &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: oid, Project: "vitrine", Env: env, Action: "core.secrets.apply"}, Action: cat["core.secrets.apply"],
			Valeurs: map[string]string{"service": "front", "batch": secrets.EmpreinteLot(l)}, SHA256: "ab", PieceJointe: l}
	}
	if err := ex.Reserver(appliquer("ord-1", "preproduction")); err == nil || !strings.Contains(err.Error(), "se règle en production") {
		t.Fatalf("jeton dans un autre environnement : %v", err)
	}
	a := appliquer("ord-2", "production")
	if err := ex.Reserver(a); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(a)
	ex.Attendre()
	var messages []map[string]any
	res := func() Resultat {
		var r Resultat
		for _, msg := range boite.prendre() {
			messages = append(messages, msg)
			if msg["type"] == "result" {
				brut, _ := webauthn.Decoder64(msg["result"].(string))
				sig, _ := webauthn.Decoder64(msg["signature"].(string))
				if !identite.VerifierDomaine(id.Public, sig, identite.DomaineResultat, brut) {
					t.Fatal("signature du résultat invalide")
				}
				_ = json.Unmarshal(brut, &r)
			}
		}
		return r
	}
	if r := res(); r.Status != "succeeded" || r.Effect != "connector_reloaded" || strings.Join(r.Set, ",") != "VERCEL_TOKEN" {
		t.Fatalf("lot du jeton : %+v", r)
	}
	e := g.Inventorier()[0]
	if !e.TokenSet || e.Error != "" || e.Status != "ok" || len(e.Costs) != 2 {
		t.Fatalf("plateforme relue avec le nouveau jeton : %+v", e)
	}
	if inv := mag.Inventorier(); len(inv) != 1 || inv[0].Kind != "connector" || inv[0].Env != "production" || inv[0].Token != "VERCEL_TOKEN" {
		t.Fatalf("inventaire des variables : %+v", inv)
	}

	// Geste : refusé dans un autre environnement, accepté dans celui du connecteur.
	if err := ex.Reserver(promo("ord-3", "preproduction")); err == nil {
		t.Fatal("geste signé dans un autre environnement")
	}
	p := promo("ord-4", "production")
	if err := ex.Reserver(p); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(p)
	ex.Attendre()
	r := res()
	if r.Status != "succeeded" || r.Connector == nil || r.Connector.Provider != "vercel" || r.Connector.Target != "dpl_essai04" || r.Connector.HTTP != 201 {
		t.Fatalf("promotion : %+v %+v", r, r.Connector)
	}
	// Un déploiement d'un autre projet : échec signé, rien n'est envoyé.
	q := promo("ord-5", "production")
	q.Valeurs["deployment"] = "dpl_autre"
	if err := ex.Reserver(q); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(q)
	ex.Attendre()
	if r := res(); r.Status != "failed" || !strings.Contains(r.Reason, "n'appartient pas") {
		t.Fatalf("autre projet : %+v", r)
	}

	// Rien de ce qui part au central ne contient le jeton (résultats, déroulés, inventaire).
	inv := map[string]any{"type": "inventory", "connectors": g.Inventorier(), "variables": mag.Inventorier()}
	tout, _ := json.Marshal(append(messages, inv))
	if strings.Contains(string(tout), jeton) || strings.Contains(string(tout), webauthn.Encoder64([]byte(jeton))) {
		t.Fatal("le jeton apparaît dans un message destiné au central")
	}
	for _, x := range f.Appels() {
		if !x.JetonOK {
			t.Fatalf("appel sans le bon jeton : %+v", x)
		}
	}
}
