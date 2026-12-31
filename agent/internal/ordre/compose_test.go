package ordre_test

// Déploiement compose : l'ordre core.compose.deploy porte le commit EXACT, les services et les gestes après
// déploiement ; un agent dont le manifeste ne déclare pas de bloc source (ou un agent d'avant ce lot, dont le
// catalogue ne connaît pas l'action) le refuse en entier.

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn/webauthntest"
)

const manifesteComposeOrdre = `version: 1
project: {name: kaloum-shop}
environments: [production]
source: {path: /opt/kaloum-shop, branch: develop, after_deploy: [nginx.reload]}
services:
  - {name: api_core, kind: compose, compose: /opt/kaloum-shop/docker-compose.yml, build: true}
  - {name: nginx, kind: compose, compose: /opt/kaloum-shop/docker-compose.yml}
actions:
  - id: nginx.reload
    label: Recharger nginx
    level: single
    run: {service: nginx, command: [nginx, -s, reload]}
`

func TestOrdreComposeSigneEtAncienAgent(t *testing.T) {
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
	o["action"] = manifeste.ActionComposeDeploy
	o["params"] = map[string]any{"commit": "0123456789abcdef0123456789abcdef01234567", "services": "api_core", "after_deploy": "nginx.reload"}
	env := enveloppe(octets(o), pc)

	nouveau, err := manifeste.Analyser([]byte(manifesteComposeOrdre))
	if err != nil {
		t.Fatal(err)
	}
	acc, err := verifieur(nouveau).Verifier(env)
	if err != nil {
		t.Fatalf("ordre compose valable refusé : %v", err)
	}
	if acc.Valeurs["commit"] != "0123456789abcdef0123456789abcdef01234567" || acc.Valeurs["services"] != "api_core" || acc.Valeurs["after_deploy"] != "nginx.reload" {
		t.Fatalf("valeurs signées : %v", acc.Valeurs)
	}
	// Un service que le manifeste ne reconstruit pas : refusé avant tout reçu « accepted ».
	o["id"], o["params"] = "ordre-0000000000000002", map[string]any{"commit": "0123456789abcdef0123456789abcdef01234567", "services": "nginx", "after_deploy": "nginx.reload"}
	if _, err := verifieur(nouveau).Verifier(enveloppe(octets(o), pc)); !errors.Is(err, manifeste.ErrParams) {
		t.Fatalf("service hors de la liste build accepté : %v", err)
	}
	// Agent sans bloc source (manifeste d'exemple, comme un agent d'avant ce lot) : hors de la liste fermée.
	ancien, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifieur(ancien).Verifier(env); !errors.Is(err, ordre.ErrHorsCatalogue) {
		t.Fatalf("un agent sans déploiement compose a accepté l'ordre : %v", err)
	}
}
