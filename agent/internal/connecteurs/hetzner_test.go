package connecteurs

import (
	"context"
	"errors"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/connecteurs/factice"
	"kantama/agent/internal/manifeste"
)

// Lot N5 : Hetzner Cloud contre le faux serveur. Seul le serveur déclaré est lu ; ses snapshots seulement ; le pare-feu en
// lecture ; le prix catalogue ; un snapshot se crée ; seul un snapshot DE CE serveur se supprime.
func TestHetzner(t *testing.T) {
	for _, server := range []string{factice.NomServeurHetzner, strconv.Itoa(factice.ServeurHetzner)} {
		m, err := manifeste.Analyser([]byte("version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nconnectors:\n" +
			"  - {name: hebergeur, provider: hetzner, token: HCLOUD_TOKEN, server: '" + server + "', costs: catalogue}\n"))
		if err != nil {
			t.Fatal(err)
		}
		f := factice.Nouveau(jetonEssai)
		srv := httptest.NewServer(f)
		t.Cleanup(srv.Close)
		t.Setenv(VariableEssai, "n5")
		bases, err := BasesEssai(srv.URL)
		if err != nil {
			t.Fatal(err)
		}
		g := &Gestionnaire{Manifeste: m, Client: &Client{Bases: bases}, Maintenant: func() time.Time { return time.Date(2026, 11, 18, 12, 0, 0, 0, time.UTC) },
			Jeton: func(_, _, _ string) (string, bool) { return jetonEssai, true }}
		g.LireUn(context.Background(), "hebergeur", true)
		e := g.Inventorier()[0]
		if e.Error != "" || e.Status != "ok" || e.Target != "serveur "+server || !strings.HasPrefix(e.Summary, factice.NomServeurHetzner+" · running · Falkenstein · 1 snapshot") {
			t.Fatalf("état : %+v", e)
		}
		sec := map[string]Section{}
		for _, s := range e.Sections {
			sec[s.Kind] = s
		}
		srvEl := sec["server"].Items[0]
		if srvEl.Extra["protection"] != "suppression, reconstruction" || !strings.Contains(srvEl.Detail, "cx32 · 4 vCPU · 8 Go RAM · 80 Go") || srvEl.Actions[0].ID != "core.hetzner.snapshot" {
			t.Fatalf("serveur : %+v", srvEl)
		}
		if len(sec["snapshots"].Items) != 1 || sec["snapshots"].Items[0].ID != strconv.Itoa(factice.SnapshotHetzner) || sec["snapshots"].Items[0].Actions[0].Params["image"] != strconv.Itoa(factice.SnapshotHetzner) {
			t.Fatalf("snapshots du serveur déclaré seulement : %+v", sec["snapshots"])
		}
		if len(sec["firewall"].Items) != 2 || !strings.Contains(sec["firewall"].Items[1].Detail, "port 22 · 1 plage") {
			t.Fatalf("pare-feu : %+v", sec["firewall"])
		}
		if len(e.Costs) != 1 || e.Costs[0].Amount != 8.092 || e.Costs[0].Currency != "EUR" || e.Costs[0].Month != "2026-11" || !strings.Contains(e.Costs[0].Detail, "catalogue") {
			t.Fatalf("coût : %+v", e.Costs)
		}
		// Snapshot signé.
		var b Bilan
		if err := (hetzner{}).agir(context.Background(), g.Client, m.Connectors[0], jetonEssai, "core.hetzner.snapshot", map[string]string{"connector": "hebergeur", "description": "avant déploiement"}, &b, func(string, string) {}); err != nil || b.Ref == "" || b.HTTP != 201 {
			t.Fatalf("snapshot : %v %+v", err, b)
		}
		// Le snapshot d'un AUTRE serveur : refusé, rien n'est supprimé.
		err = (hetzner{}).agir(context.Background(), g.Client, m.Connectors[0], jetonEssai, "core.hetzner.snapshot_delete", map[string]string{"connector": "hebergeur", "image": strconv.Itoa(factice.SnapshotAutreHetzner)}, &b, func(string, string) {})
		if err == nil || !strings.Contains(err.Error(), "n'est pas un snapshot du serveur") {
			t.Fatalf("snapshot d'un autre serveur : %v", err)
		}
		for _, a := range f.Appels() {
			if a.Methode == "DELETE" {
				t.Fatal("une suppression est partie")
			}
		}
		if err := (hetzner{}).agir(context.Background(), g.Client, m.Connectors[0], jetonEssai, "core.hetzner.snapshot_delete", map[string]string{"connector": "hebergeur", "image": strconv.Itoa(factice.SnapshotHetzner)}, &b, func(string, string) {}); err != nil || b.HTTP != 204 {
			t.Fatalf("suppression : %v %+v", err, b)
		}
	}
}

func TestHetznerManifesteEtActions(t *testing.T) {
	m, err := manifeste.Analyser([]byte("version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nconnectors:\n  - {name: hebergeur, provider: hetzner, token: HCLOUD_TOKEN, server: kaloum-shop-prod}\n"))
	if err != nil {
		t.Fatal(err)
	}
	c := m.Catalogue()
	if c["core.hetzner.snapshot"].Level != manifeste.Single || c["core.hetzner.snapshot_delete"].NiveauEn("production") != manifeste.Double || !c["core.hetzner.snapshot_delete"].Irreversible {
		t.Fatal("niveaux : snapshot à une passkey, suppression à deux appareils")
	}
	if FournisseurAction("core.hetzner.snapshot_delete") != manifeste.Hetzner {
		t.Fatal("fournisseur de l'action")
	}
	for _, y := range []string{"server: ''", "server: 'a b'", "server: kaloum-shop-prod, repo: x/y", "server: x, costs: api"} {
		if _, err := manifeste.Analyser([]byte("version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nconnectors:\n  - {name: h, provider: hetzner, token: T, " + y + "}\n")); !errors.Is(err, manifeste.ErrManifeste) {
			t.Fatalf("%s accepté", y)
		}
	}
}
