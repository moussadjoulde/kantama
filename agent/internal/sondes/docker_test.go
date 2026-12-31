package sondes

import (
	"context"
	"slices"
	"strings"
	"testing"

	"kantama/agent/internal/manifeste"
)

func TestLireComposeEtJuger(t *testing.T) {
	lignes := []byte(`{"Name":"pile-api-2","Service":"api","State":"running","Health":"healthy"}
{"Name":"pile-api-1","Service":"api","State":"running","Health":"healthy"}
`)
	l, err := LireCompose(lignes)
	if err != nil || len(l) != 2 || l[0].Nom != "pile-api-1" {
		t.Fatalf("lignes JSON : %+v %v", l, err)
	}
	if v := Juger(l); !v.Sain || v.Resume != "pile-api-1 running/healthy, pile-api-2 running/healthy" {
		t.Fatalf("sain : %+v", v)
	}
	tableau := []byte(`[{"Name":"pile-api-1","Service":"api","State":"running","Health":""}]`)
	if l, err := LireCompose(tableau); err != nil || !Juger(l).Sain {
		t.Fatalf("tableau, sans healthcheck : %+v %v", l, err)
	}
	for _, c := range []struct {
		etat, sante, raison string
		definitif           bool
	}{
		{"running", "unhealthy", "unhealthy", true},
		{"exited", "", "arrêté : exited", true},
		{"dead", "", "arrêté : dead", true},
		{"running", "starting", "starting", false},
		{"restarting", "", "restarting", false},
	} {
		v := Juger([]Conteneur{{Nom: "pile-api-1", Etat: c.etat, Sante: c.sante}})
		if v.Sain || v.Definitif != c.definitif || !strings.Contains(v.Raison, c.raison) {
			t.Fatalf("%s/%s : %+v", c.etat, c.sante, v)
		}
	}
	if v := Juger(nil); v.Sain || v.Raison != "aucun conteneur" {
		t.Fatalf("aucun conteneur : %+v", v)
	}
	if _, err := LireCompose([]byte("pas du json")); err == nil {
		t.Fatal("sortie illisible acceptée")
	}
}

// Sonde « santé Docker » : `docker compose -f … --env-file … ps --all --format json <service>`, en argv ; unhealthy et
// exited sont des échecs ; la clé et le kind distinguent cette sonde d'une sonde HTTP.
func TestSondeSanteDocker(t *testing.T) {
	m, err := manifeste.Analyser([]byte(`version: 1
project: {name: kaloum-shop}
environments: [production]
services:
  - {name: api, kind: compose, compose: [/opt/p/docker-compose.yml, /opt/p/docker-compose.prod.yml], env_file: /opt/p/.env.prod, health: {docker: true}}
  - {name: web, kind: compose, compose: /opt/p/docker-compose.yml, health: {http: "http://127.0.0.1:1/"}}
`))
	if err != nil {
		t.Fatal(err)
	}
	cibles := Cibles(m, "/", nil, 0, 0)
	if len(cibles) != 2 || cibles[0].Cle != "docker/api" || cibles[0].Kind != "compose" || cibles[1].Cle != "health/web" {
		t.Fatalf("cibles : %+v", cibles)
	}
	var recu []string
	sortie := `{"Name":"p-api-1","Service":"api","State":"running","Health":"healthy"}`
	ancien := Docker
	defer func() { Docker = ancien }()
	Docker = func(_ context.Context, args ...string) ([]byte, error) {
		recu = args
		return []byte(sortie), nil
	}
	if mes := Sonder(context.Background(), cibles[0], 0); !mes.OK || mes.Key != "docker/api" || mes.Target != "santé Docker · compose api" {
		t.Fatalf("saine : %+v", mes)
	}
	if !slices.Contains(recu, "--env-file") || !slices.Contains(recu, "ps") || recu[len(recu)-1] != "api" || strings.Join(recu[:2], " ") != "compose --project-directory" {
		t.Fatalf("argv : %q", recu)
	}
	for _, s := range []string{
		`{"Name":"p-api-1","Service":"api","State":"running","Health":"unhealthy"}`,
		`{"Name":"p-api-1","Service":"api","State":"exited","Health":""}`,
		``,
	} {
		sortie = s
		if mes := Sonder(context.Background(), cibles[0], 0); mes.OK || mes.Erreur == "" {
			t.Fatalf("%q : %+v", s, mes)
		}
	}
}
