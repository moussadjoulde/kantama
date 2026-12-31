package garde

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// D148 (révisée le 2026-11-17) : la fermeture (et la réouverture) de l'espace est synchronisée sur le disque (fsync)
// AVANT le reçu, comme la liste de confiance et la politique. Avant : écrite sans fsync, une coupure de courant juste
// après le reçu « accepted » pouvait laisser un agent rouvert sans réouverture signée.
func TestEspaceSynchroniseAvantLeRecu(t *testing.T) {
	dir := t.TempDir()
	e := ChargerEspace(dir)
	t0 := time.Unix(1_800_000_000, 0)
	synchronises := 0
	defer func(avant func(*os.File) error) { synchroniser = avant }(synchroniser)
	synchroniser = func(f *os.File) error { synchronises++; return f.Sync() }

	if err := e.Appliquer(ActionFermeture, t0.Unix(), "ordre-1", t0); err != nil {
		t.Fatal(err)
	}
	if synchronises != 1 {
		t.Fatalf("fermeture écrite sans fsync (%d)", synchronises)
	}
	if relu := ChargerEspace(dir); !relu.Ferme || relu.OrdreFermeture != "ordre-1" {
		t.Fatalf("fermeture relue : %+v", relu.Lire())
	}

	// Un disque qui refuse la synchronisation : la réouverture est REFUSÉE (pas de reçu), et rien ne change, ni en
	// mémoire ni sur le disque.
	synchroniser = func(*os.File) error { return errors.New("disque plein") }
	if err := e.Appliquer(ActionReouverture, t0.Unix()+10, "ordre-2", t0.Add(10*time.Second)); err == nil {
		t.Fatal("réouverture acceptée sans écriture synchronisée")
	}
	if ferme, par := e.FermePar(); !ferme || par != "ordre-1" {
		t.Fatalf("en mémoire : fermé=%v par %q", ferme, par)
	}
	if relu := ChargerEspace(dir); !relu.Ferme {
		t.Fatal("sur le disque : rouvert")
	}
	if restes, _ := filepath.Glob(filepath.Join(dir, ".espace-*")); len(restes) != 0 {
		t.Fatalf("fichier temporaire laissé : %v", restes)
	}

	// Premier état jamais écrit + échec : l'espace reste ouvert en mémoire aussi.
	neuf := ChargerEspace(t.TempDir())
	if err := neuf.Appliquer(ActionFermeture, t0.Unix(), "ordre-3", t0); err == nil {
		t.Fatal("fermeture acceptée sans écriture synchronisée")
	}
	if ferme, _ := neuf.FermePar(); ferme {
		t.Fatal("fermé en mémoire sans être écrit : le reçu « accepted » aurait menti")
	}
}
