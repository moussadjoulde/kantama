package central

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/deploiement"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/webauthn"
)

// faux : un Commandeur qui réussit tout et note les commandes (aucun Docker requis).
type faux struct {
	mu   sync.Mutex
	vues []string
}

func (f *faux) noter(nom string, args []string) {
	f.mu.Lock()
	f.vues = append(f.vues, nom+" "+strings.Join(args, " "))
	f.mu.Unlock()
}
func (f *faux) Lancer(_ context.Context, _ func(string), nom string, args ...string) error {
	f.noter(nom, args)
	return nil
}
func (f *faux) Sortie(_ context.Context, nom string, args ...string) ([]byte, error) {
	f.noter(nom, args)
	return nil, nil
}

const manifestePv = `version: 1
project: {name: demo}
environments: [production, preproduction]
services:
  - name: web
    kind: app
    deploy:
      repo: /depot
      branch: main
      port: 8080
      previews: {environment: preproduction, host: "{branch}.pv.exemple.com", max: 2, ttl: 1h}
`

// Une prévisualisation échue est retirée par l'agent lui-même, et le retrait part au central dans un
// avis signé (domaine kantama/avis/v1), suivi d'un nouvel inventaire.
func TestEcheancesAvisSigne(t *testing.T) {
	dossier := t.TempDir()
	m, err := manifeste.Analyser([]byte(manifestePv))
	if err != nil {
		t.Fatal(err)
	}
	id, err := identite.Creer(filepath.Join(dossier, "agent.pem"))
	if err != nil {
		t.Fatal(err)
	}
	maintenant := time.Unix(1_800_000_000, 0)
	echue := deploiement.Previsu{Env: "preproduction", Service: "web", Branche: "feature/x", Slug: "feature-x", Hote: "feature-x.pv.exemple.com",
		Echeance: maintenant.Unix() - 1, Version: deploiement.Version{Commit: strings.Repeat("a", 40), Image: "kantama/demo-web:pv-feature-x-aaaaaaaaaaaa", Conteneur: "kantama-pv-demo-feature-x-aaaaaaa-000000"}}
	tient := echue
	tient.Branche, tient.Slug, tient.Hote, tient.Echeance = "essai", "essai", "essai.pv.exemple.com", maintenant.Unix()+60
	data, _ := json.Marshal(map[string]deploiement.Previsu{"preproduction/web/feature-x": echue, "preproduction/web/essai": tient})
	if err := os.WriteFile(filepath.Join(dossier, "previsualisations.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := &faux{}
	mo := &deploiement.Moteur{Dossier: dossier, Manifeste: m, Cmd: cmd, Maintenant: func() time.Time { return maintenant }}
	boite := NouvelleBoite()
	fins := 0
	ex := &Executeur{Moteur: mo, Identite: id, Boite: boite, Maintenant: func() time.Time { return maintenant }, Fin: func() { fins++ }}

	ex.Echeances(context.Background())
	msgs := boite.prendre()
	if len(msgs) != 1 || msgs[0]["type"] != "notice" || fins != 1 {
		t.Fatalf("un avis et un inventaire attendus : %+v (fins %d)", msgs, fins)
	}
	octets, _ := webauthn.Decoder64(msgs[0]["notice"].(string))
	sig, _ := webauthn.Decoder64(msgs[0]["signature"].(string))
	if !identite.VerifierDomaine(id.Public, sig, identite.DomaineAvis, octets) {
		t.Fatal("signature de l'avis invalide")
	}
	if identite.VerifierDomaine(id.Public, sig, identite.DomaineResultat, octets) {
		t.Fatal("l'avis ne doit pas valoir comme résultat")
	}
	var a Avis
	if err := json.Unmarshal(octets, &a); err != nil || a.Kind != "preview.expired" || a.Branch != "feature/x" || a.Host != "feature-x.pv.exemple.com" ||
		a.Agent != id.Empreinte() || a.Project != "demo" || a.Commit != echue.Commit {
		t.Fatalf("avis : %+v %v", a, err)
	}
	vues := strings.Join(cmd.vues, "\n")
	if !strings.Contains(vues, "kamal-proxy remove demo-preproduction-web.preview.feature-x") || !strings.Contains(vues, "rm --force "+echue.Conteneur) ||
		strings.Contains(vues, "essai") || strings.Contains(vues, "demo-preproduction-web ") {
		t.Fatalf("commandes : %s", vues)
	}
	if l := mo.Previsualisations(context.Background()); len(l) != 1 || len(l[0].EnLigne) != 1 || l[0].EnLigne[0].Branche != "essai" {
		t.Fatalf("inventaire : %+v", l)
	}
	// Second passage : plus rien d'échu, aucun avis.
	ex.Echeances(context.Background())
	if len(boite.prendre()) != 0 || fins != 1 {
		t.Fatal("aucun avis attendu au second passage")
	}
	if !ex.Prend("core.preview.deploy") || !ex.Prend("core.preview.remove") || ex.Prend("core.service.restart") && ex.Actions == nil {
		t.Fatal("Prend")
	}
}
