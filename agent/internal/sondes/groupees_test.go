package sondes

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// Sondes health.docker d'un même projet compose : un seul « docker compose ps --all », un verdict par service.
func TestSondesDockerGroupees(t *testing.T) {
	ancien := Docker
	defer func() { Docker = ancien }()
	appels := 0
	var recu []string
	Docker = func(_ context.Context, args ...string) ([]byte, error) {
		appels++
		recu = args
		return []byte(`{"Name":"p-db-1","Service":"db","State":"running","Health":"healthy"}
{"Name":"p-api-1","Service":"api","State":"running","Health":"unhealthy"}
{"Name":"p-migrer-1","Service":"migrer","State":"exited","Health":""}
{"Name":"p-web-1","Service":"web","State":"running","Health":""}`), nil
	}
	compose := []string{"compose", "--project-directory", "/srv/p", "-f", "/srv/p/compose.yml"}
	cibles := []Cible{
		{Cle: "docker/db", Service: "db", Compose: compose},
		{Cle: "docker/api", Service: "api", Compose: compose},
		{Cle: "docker/web", Service: "web", Compose: compose},
		{Cle: "docker/absent", Service: "absent", Compose: compose},
	}
	m := sonderDockerGroupe(context.Background(), cibles, 0)
	if appels != 1 {
		t.Fatalf("un seul appel attendu, %d", appels)
	}
	if strings.Join(recu, " ") != strings.Join(compose, " ")+" ps --all --format json" {
		t.Fatalf("arguments : %v", recu)
	}
	if !m[0].OK || m[1].OK || !strings.Contains(m[1].Erreur, "unhealthy") || !m[2].OK || m[3].OK || m[3].Erreur != "aucun conteneur" {
		t.Fatalf("verdicts : %+v", m)
	}
	if m[1].Key != "docker/api" || m[1].Target != "santé Docker · compose api" {
		t.Fatalf("identité de la mesure : %+v", m[1])
	}

	Docker = func(_ context.Context, _ ...string) ([]byte, error) { return nil, errors.New("échec") }
	for _, x := range sonderDockerGroupe(context.Background(), cibles[:2], 0) {
		if x.OK || x.Erreur != "docker compose ps impossible" {
			t.Fatalf("échec de docker : %+v", x)
		}
	}
}
