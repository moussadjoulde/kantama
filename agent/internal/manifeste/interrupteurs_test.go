package manifeste

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

const manifesteInterrupteurs = `version: 1
project: {name: kaloum-shop}
environments: [production, preproduction]
services:
  - {name: api_core, kind: compose, compose: /opt/kaloum-shop/docker-compose.yml}
actions:
  - {id: inscriptions.fermer, label: Fermer les inscriptions, level: single, run: {service: api_core, command: [python, -m, app.ops, fermer]}}
  - {id: inscriptions.ouvrir, label: Ouvrir les inscriptions, level: single, run: {service: api_core, command: [python, -m, app.ops, ouvrir]}}
switches:
  - id: maintenance
    label: Site en maintenance
    environments: [production]
    file: /var/lib/kaloumshop-urgence/maintenance
  - id: inscriptions
    label: Inscriptions fermées
    on: inscriptions.fermer
    off: inscriptions.ouvrir
    state: {service: api_core, command: [python, -m, app.ops, etat]}
`

func TestInterrupteursDeclares(t *testing.T) {
	m, err := Analyser([]byte(manifesteInterrupteurs))
	if err != nil {
		t.Fatal(err)
	}
	a := m.Catalogue()[ActionInterrupteur]
	if a == nil || a.Level != Single || strings.Join(a.Params[0].Choices, ",") != "maintenance,inscriptions" || strings.Join(a.Params[1].Choices, ",") != "on,off" {
		t.Fatalf("core.switch.set : %+v", a)
	}
	if !m.InterrupteurNomme("maintenance").Temoin() || m.InterrupteurNomme("maintenance").DisponibleEn("preproduction") || !m.InterrupteurNomme("inscriptions").DisponibleEn("preproduction") {
		t.Fatal("genre et environnements")
	}
	// Sans interrupteur, l'action n'existe pas.
	sans, err := Analyser([]byte(strings.Split(manifesteInterrupteurs, "switches:")[0]))
	if err != nil || sans.Catalogue()[ActionInterrupteur] != nil {
		t.Fatal("core.switch.set sans interrupteur")
	}
}

func TestInterrupteursRefus(t *testing.T) {
	r := func(a, b string) string { return strings.Replace(manifesteInterrupteurs, a, b, 1) }
	for nom, c := range map[string]struct{ yaml, contient string }{
		"chemin relatif":        {r("file: /var/lib/kaloumshop-urgence/maintenance", "file: urgence/maintenance"), "chemin absolu"},
		"remontée":              {r("file: /var/lib/kaloumshop-urgence/maintenance", "file: /var/lib/../etc/passwd"), "chemin absolu"},
		"fichier et actions":    {r("file: /var/lib/kaloumshop-urgence/maintenance", "file: /x\n    on: inscriptions.fermer"), "pas les deux"},
		"action non déclarée":   {r("on: inscriptions.fermer", "on: core.service.restart"), "n'est pas une action déclarée"},
		"sans état":             {r("    state: {service: api_core, command: [python, -m, app.ops, etat]}\n", ""), "on, off (deux actions déclarées) et state"},
		"service d'état":        {r("state: {service: api_core", "state: {service: inconnu"), "service \"inconnu\" inconnu"},
		"id en double":          {r("id: inscriptions\n", "id: maintenance\n"), "en double"},
		"environnement inconnu": {r("environments: [production]\n    file", "environments: [staging]\n    file"), "non déclaré"},
		"clé inconnue":          {r("label: Site en maintenance", "label: Site en maintenance\n    emergency: true"), "field emergency not found"},
	} {
		if _, err := Analyser([]byte(c.yaml)); !errors.Is(err, ErrManifeste) || !strings.Contains(err.Error(), c.contient) {
			t.Fatalf("%s : %v", nom, err)
		}
	}
}

// Un agent d'avant ce lot décode kantama.yaml strictement : il REFUSE un manifeste qui déclare switches.
func TestAncienAgentRefuseLesInterrupteurs(t *testing.T) {
	type avant struct {
		Version      int       `yaml:"version"`
		Project      Projet    `yaml:"project"`
		Environments []string  `yaml:"environments"`
		Services     []Service `yaml:"services"`
		Actions      []*Action `yaml:"actions"`
	}
	dec := yaml.NewDecoder(bytes.NewReader([]byte(manifesteInterrupteurs)))
	dec.KnownFields(true)
	var m avant
	if err := dec.Decode(&m); err == nil || !strings.Contains(err.Error(), "field switches not found") {
		t.Fatalf("un agent ancien aurait lu switches : %v", err)
	}
}
