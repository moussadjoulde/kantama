package central

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
)

// Lot N3 : un interrupteur « fichier témoin » : l'agent lit, crée ou retire le témoin, relit, et le dit dans le résultat.
func TestInterrupteurTemoin(t *testing.T) {
	dir := t.TempDir()
	temoin := filepath.ToSlash(filepath.Join(dir, "maintenance"))
	m, err := manifeste.Analyser([]byte("version: 1\nproject: {name: kaloum-shop}\nenvironments: [production, preproduction]\nswitches:\n" +
		"  - {id: maintenance, label: Site en maintenance, environments: [production], file: '" + temoin + "'}\n"))
	if err != nil {
		t.Fatal(err)
	}
	e := &Executeur{Interrupteurs: m}
	acc := func(etat, env string) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{ID: "ordre-1", Action: manifeste.ActionInterrupteur, Env: env}, Valeurs: map[string]string{"switch": "maintenance", "state": etat}}
	}
	var lignes []string
	rapport := func(etape, l string) { lignes = append(lignes, etape+": "+l) }
	// Environnement où l'interrupteur ne se bascule pas : refusé avant le reçu.
	if err := e.reserverInterrupteur(acc("on", "preproduction"), m); err == nil {
		t.Fatal("interrupteur basculé hors de ses environnements")
	}
	// Activer : le témoin est créé (vide), l'état relu est « on ».
	var r Resultat
	if err := e.basculer(acc("on", "production"), m, &r, rapport); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(temoin); err != nil || fi.Size() != 0 || r.Switch.Avant != "off" || r.Switch.Apres != "on" || !strings.HasPrefix(r.Switch.Geste, "fichier créé") {
		t.Fatalf("activer : %v %+v", err, r.Switch)
	}
	// Déjà actif : rien n'est lancé.
	r = Resultat{}
	if err := e.basculer(acc("on", "production"), m, &r, rapport); err != nil || r.Switch.Geste != "aucun" {
		t.Fatalf("déjà actif : %v %+v", err, r.Switch)
	}
	// L'inventaire le dit.
	if x := e.EtatsInterrupteurs(context.Background(), m); len(x) != 1 || x[0].Etat != "on" || x[0].Genre != "file" || x[0].Envs[0] != "production" {
		t.Fatalf("inventaire : %+v", x)
	}
	// Désactiver : le témoin est retiré.
	r = Resultat{}
	if err := e.basculer(acc("off", "production"), m, &r, rapport); err != nil || r.Switch.Apres != "off" {
		t.Fatalf("désactiver : %v %+v", err, r.Switch)
	}
	if _, err := os.Stat(temoin); !os.IsNotExist(err) {
		t.Fatal("le témoin aurait dû disparaître")
	}
	// Un dossier à la place du fichier : l'agent n'y touche pas.
	if err := os.Mkdir(temoin, 0o755); err != nil {
		t.Fatal(err)
	}
	r = Resultat{}
	if err := e.basculer(acc("on", "production"), m, &r, rapport); err == nil {
		t.Fatal("un dossier pris pour un témoin")
	}
	_ = os.Remove(temoin)
	// Dossier parent absent : l'agent ne le crée pas.
	m2, err := manifeste.Analyser([]byte("version: 1\nproject: {name: kaloum-shop}\nenvironments: [production]\nswitches:\n  - {id: maintenance, label: M, file: '" + filepath.ToSlash(filepath.Join(dir, "absent", "m")) + "'}\n"))
	if err != nil {
		t.Fatal(err)
	}
	r = Resultat{}
	if err := (&Executeur{Interrupteurs: m2}).basculer(acc("on", "production"), m2, &r, rapport); err == nil || !strings.Contains(err.Error(), "n'existe pas") {
		t.Fatalf("dossier absent : %v", err)
	}
	// Lien symbolique : jamais suivi.
	if runtime.GOOS != "windows" {
		cible := filepath.Join(dir, "ailleurs")
		_ = os.WriteFile(cible, nil, 0o644)
		_ = os.Symlink(cible, temoin)
		if etat, err := lireTemoin(temoin); err == nil || etat != "inconnu" {
			t.Fatalf("lien suivi : %s %v", etat, err)
		}
	}
}

func TestLireEtat(t *testing.T) {
	for entree, attendu := range map[string]string{"on\n": "on", " 1 ": "on", "TRUE": "on", "off": "off", "0": "off", "false": "off"} {
		if e, err := LireEtat(entree); err != nil || e != attendu {
			t.Fatalf("%q : %s %v", entree, e, err)
		}
	}
	if _, err := LireEtat("peut-être"); err == nil {
		t.Fatal("état illisible accepté")
	}
}
