package identite

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// Vecteurs communs avec la console (console/lib/mots.test.ts) : mêmes empreintes → mêmes mots.
type vecteurMots struct {
	Empreinte string `json:"empreinte"`
	Mots      string `json:"mots"`
}

func TestListeFigee(t *testing.T) {
	if len(Mots) != 2048 {
		t.Fatalf("%d mots", len(Mots))
	}
	vus, prefixes := map[string]bool{}, map[string]bool{}
	for _, w := range Mots {
		if vus[w] || prefixes[w[:4]] {
			t.Fatalf("doublon ou préfixe répété : %q", w)
		}
		vus[w], prefixes[w[:4]] = true, true
		for _, c := range w {
			if c < 'a' || c > 'z' {
				t.Fatalf("caractère hors a-z : %q", w)
			}
		}
	}
}

func TestVecteursEtAllerRetour(t *testing.T) {
	data, err := os.ReadFile("mots_vecteurs.json")
	if err != nil {
		t.Fatal(err)
	}
	var vs []vecteurMots
	if err := json.Unmarshal(data, &vs); err != nil {
		t.Fatal(err)
	}
	if len(vs) < 4 {
		t.Fatal("vecteurs manquants")
	}
	for _, v := range vs {
		m, err := EnMots(v.Empreinte)
		if err != nil || strings.Join(m, " ") != v.Mots {
			t.Fatalf("%s → %v (attendu %q) %v", v.Empreinte, m, v.Mots, err)
		}
		e, err := DepuisMots(strings.ToUpper(v.Mots))
		if err != nil || e != v.Empreinte {
			t.Fatalf("retour %q → %q %v", v.Mots, e, err)
		}
	}
	// Dernier mot changé sur son bit le plus bas : seuls les 2 bits de contrôle bougent → toujours repéré.
	m, _ := EnMots(vs[0].Empreinte)
	m[5] = Mots[indexMots[m[5]]^1]
	if _, err := DepuisMots(strings.Join(m, " ")); err == nil {
		t.Fatal("contrôle non détecté sur le dernier mot modifié d'une unité")
	}
	if _, err := DepuisMots("abaisser abandon"); err == nil {
		t.Fatal("5 mots manquants acceptés")
	}
}

func TestEmpreinteReelleEnMots(t *testing.T) {
	id, err := DepuisGraine(make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	m, err := EnMots(id.Empreinte())
	if err != nil || len(m) != 6 {
		t.Fatal(m, err)
	}
	if !strings.Contains(AvecMots(id.Empreinte()), " · ") {
		t.Fatal(AvecMots(id.Empreinte()))
	}
}
