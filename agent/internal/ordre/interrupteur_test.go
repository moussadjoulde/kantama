package ordre_test

// Lot N3 : l'ordre core.switch.set porte l'interrupteur et l'état voulu ; un agent dont le manifeste ne déclare pas
// d'interrupteur (comme un agent d'avant ce lot, dont le catalogue ne connaît pas l'action) le refuse en entier.

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn/webauthntest"
)

const manifesteInterrupteur = `version: 1
project: {name: kaloum-shop}
environments: [production]
switches:
  - {id: maintenance, label: Site en maintenance, file: /var/lib/kaloumshop-urgence/maintenance}
`

func TestOrdreInterrupteurEtAncienAgent(t *testing.T) {
	pc := webauthntest.NouveauES256("PC")
	verifieur := func(m *manifeste.Manifeste) *ordre.Verificateur {
		l, err := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := l.Ajouter(pc.Cle); err != nil {
			t.Fatal(err)
		}
		return ordre.Nouveau(ordre.Options{Agent: agent, Manifeste: m, Confiance: l, Politique: pol, Demarrage: t0.Add(-time.Hour),
			Maintenant: func() time.Time { return t0 }, Registre: ordre.NouveauRegistre(t.TempDir())})
	}
	o := base()
	o["action"] = manifeste.ActionInterrupteur
	o["params"] = map[string]any{"switch": "maintenance", "state": "on"}
	env := enveloppe(octets(o), pc)
	nouveau, err := manifeste.Analyser([]byte(manifesteInterrupteur))
	if err != nil {
		t.Fatal(err)
	}
	acc, err := verifieur(nouveau).Verifier(env)
	if err != nil || acc.Valeurs["switch"] != "maintenance" || acc.Valeurs["state"] != "on" {
		t.Fatalf("ordre valable refusé : %v %v", err, acc)
	}
	// Interrupteur non déclaré, état hors de la liste : refusés avant tout reçu « accepted ».
	for i, p := range []map[string]any{{"switch": "paiements", "state": "on"}, {"switch": "maintenance", "state": "demi"}} {
		o["id"], o["params"] = "ordre-000000000000000"+string(rune('2'+i)), p
		if _, err := verifieur(nouveau).Verifier(enveloppe(octets(o), pc)); !errors.Is(err, manifeste.ErrParams) {
			t.Fatalf("%v accepté : %v", p, err)
		}
	}
	// Agent sans interrupteur déclaré (manifeste d'exemple, comme un agent d'avant ce lot) : hors de la liste fermée.
	ancien, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifieur(ancien).Verifier(env); !errors.Is(err, ordre.ErrHorsCatalogue) {
		t.Fatalf("un agent sans interrupteur a accepté l'ordre : %v", err)
	}
}

// Lot N5 : core.hetzner.snapshot n'existe que si un connecteur hetzner est déclaré ; un agent d'avant ce lot (ou sans ce
// connecteur) le refuse en entier, hors de sa liste fermée.
func TestOrdreHetznerEtAncienAgent(t *testing.T) {
	pc := webauthntest.NouveauES256("PC")
	verifieur := func(m *manifeste.Manifeste) *ordre.Verificateur {
		l, err := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := l.Ajouter(pc.Cle); err != nil {
			t.Fatal(err)
		}
		return ordre.Nouveau(ordre.Options{Agent: agent, Manifeste: m, Confiance: l, Politique: pol, Demarrage: t0.Add(-time.Hour),
			Maintenant: func() time.Time { return t0 }, Registre: ordre.NouveauRegistre(t.TempDir())})
	}
	o := base()
	o["action"] = "core.hetzner.snapshot"
	o["params"] = map[string]any{"connector": "hebergeur", "description": "avant déploiement"}
	env := enveloppe(octets(o), pc)
	nouveau, err := manifeste.Analyser([]byte(manifesteHetzner))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifieur(nouveau).Verifier(env); err != nil {
		t.Fatalf("snapshot valable refusé : %v", err)
	}
	o["id"], o["params"] = "ordre-0000000000000009", map[string]any{"connector": "hebergeur", "description": "x; rm -rf /"}
	if _, err := verifieur(nouveau).Verifier(enveloppe(octets(o), pc)); !errors.Is(err, manifeste.ErrParams) {
		t.Fatalf("description hors motif acceptée : %v", err)
	}
	ancien, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifieur(ancien).Verifier(env); !errors.Is(err, ordre.ErrHorsCatalogue) {
		t.Fatalf("un agent sans connecteur hetzner a accepté l'ordre : %v", err)
	}
}

const manifesteHetzner = `version: 1
project: {name: kaloum-shop}
environments: [production]
connectors:
  - {name: hebergeur, provider: hetzner, token: HCLOUD_TOKEN, server: kaloum-shop-prod}
`

// Lot N7 : core.service.stop / start / scale. Un agent d'avant ce lot ne les a pas dans sa liste fermée : comme un agent dont le
// manifeste n'a aucun service compose, il refuse l'ordre en entier. Le nombre de conteneurs signé hors des bornes est refusé.
func TestOrdresConteneursEtAncienAgent(t *testing.T) {
	pc := webauthntest.NouveauES256("PC")
	verifieur := func(m *manifeste.Manifeste) *ordre.Verificateur {
		l, err := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
		if err != nil {
			t.Fatal(err)
		}
		if err := l.Ajouter(pc.Cle); err != nil {
			t.Fatal(err)
		}
		return ordre.Nouveau(ordre.Options{Agent: agent, Manifeste: m, Confiance: l, Politique: pol, Demarrage: t0.Add(-time.Hour),
			Maintenant: func() time.Time { return t0 }, Registre: ordre.NouveauRegistre(t.TempDir())})
	}
	nouveau, err := manifeste.Analyser([]byte(manifesteConteneurs))
	if err != nil {
		t.Fatal(err)
	}
	o := base()
	o["action"], o["params"] = manifeste.ActionEchelle, map[string]any{"service": "celery_worker", "replicas": 2}
	if _, err := verifieur(nouveau).Verifier(enveloppe(octets(o), pc)); err != nil {
		t.Fatalf("échelle valable refusée : %v", err)
	}
	o["id"], o["params"] = "ordre-0000000000000011", map[string]any{"service": "celery_worker", "replicas": 9}
	if _, err := verifieur(nouveau).Verifier(enveloppe(octets(o), pc)); !errors.Is(err, manifeste.ErrParams) {
		t.Fatalf("9 conteneurs (max 4) acceptés : %v", err)
	}
	o["id"], o["action"], o["params"] = "ordre-0000000000000012", manifeste.ActionArreter, map[string]any{"service": "celery_worker"}
	env := enveloppe(octets(o), pc)
	if _, err := verifieur(nouveau).Verifier(env); err != nil {
		t.Fatalf("arrêt valable refusé : %v", err)
	}
	sans, err := manifeste.Analyser([]byte(manifesteHetzner))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifieur(sans).Verifier(env); !errors.Is(err, ordre.ErrHorsCatalogue) {
		t.Fatalf("un agent sans ce geste a accepté l'ordre : %v", err)
	}
}

const manifesteConteneurs = `version: 1
project: {name: kaloum-shop}
environments: [production]
services:
  - {name: celery_worker, kind: compose, compose: /opt/kaloum-shop/docker-compose.yml, scale: {min: 1, max: 4}}
`

// Lot N8 : core.config.apply n'existe que si un fichier modifiable est déclaré ; deux appareils en production (comme
// core.secrets.apply). Un agent d'avant ce lot (ou sans fichier déclaré) le refuse en entier, hors de sa liste fermée.
func TestOrdreFichierConfigEtAncienAgent(t *testing.T) {
	pc, mac := webauthntest.NouveauES256("PC"), webauthntest.NouveauES256("Mac")
	verifieur := func(m *manifeste.Manifeste) *ordre.Verificateur {
		l, err := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
		if err != nil {
			t.Fatal(err)
		}
		for _, a := range []*webauthntest.Authentificateur{pc, mac} {
			if err := l.Ajouter(a.Cle); err != nil {
				t.Fatal(err)
			}
		}
		return ordre.Nouveau(ordre.Options{Agent: agent, Manifeste: m, Confiance: l, Politique: pol, Demarrage: t0.Add(-time.Hour),
			Maintenant: func() time.Time { return t0 }, Registre: ordre.NouveauRegistre(t.TempDir())})
	}
	nouveau, err := manifeste.Analyser([]byte(manifesteFichierConfig))
	if err != nil {
		t.Fatal(err)
	}
	o := base()
	o["action"] = manifeste.ActionConfig
	o["params"] = map[string]any{"file": "securite", "sha256": strings.Repeat("a", 64), "previous_sha256": strings.Repeat("b", 64)}
	if _, err := verifieur(nouveau).Verifier(enveloppe(octets(o), pc)); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("production avec une seule passkey : %v", err)
	}
	o["id"] = "ordre-0000000000000021"
	env := enveloppe(octets(o), pc, mac)
	acc, err := verifieur(nouveau).Verifier(env)
	if err != nil || acc.Valeurs["file"] != "securite" {
		t.Fatalf("modification valable refusée : %v", err)
	}
	o["id"], o["params"] = "ordre-0000000000000022", map[string]any{"file": "securite", "sha256": "abc", "previous_sha256": strings.Repeat("b", 64)}
	if _, err := verifieur(nouveau).Verifier(enveloppe(octets(o), pc, mac)); !errors.Is(err, manifeste.ErrParams) {
		t.Fatalf("empreinte courte acceptée : %v", err)
	}
	ancien, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifieur(ancien).Verifier(env); !errors.Is(err, ordre.ErrHorsCatalogue) {
		t.Fatalf("un agent sans fichier déclaré a accepté l'ordre : %v", err)
	}
}

const manifesteFichierConfig = `version: 1
project: {name: kaloum-shop}
environments: [production]
services:
  - {name: nginx, kind: compose, compose: /opt/kaloum-shop/docker-compose.yml}
config_files:
  - {id: securite, label: En-têtes, path: /opt/kaloum-shop/infra/nginx/securite.conf, test: {service: nginx, command: [nginx, -t]}}
`
