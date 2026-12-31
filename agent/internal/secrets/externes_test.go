package secrets

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// Sortie de `docker compose config --format json` : les valeurs (secrets) ne doivent jamais ressortir.
const configEssai = `{"name":"kaloum-shop","services":{"api_payment":{"image":"x","environment":{
"SECRET_KEY":"tres-secret-123456","DATABASE_URL":"postgresql://u:motdepasse@db/x","LOG_LEVEL":"INFO","VIDE":null}},
"web":{"environment":{"NEXT_PUBLIC_X":"1"}}}}`

func TestNomsEnvironnementSansValeurs(t *testing.T) {
	noms, err := NomsEnvironnement([]byte(configEssai), "api_payment")
	if err != nil || strings.Join(noms, ",") != "DATABASE_URL,LOG_LEVEL,SECRET_KEY,VIDE" {
		t.Fatalf("noms : %v %v", noms, err)
	}
	if _, err := NomsEnvironnement([]byte(configEssai), "absent"); err == nil {
		t.Fatal("service absent accepté")
	}
	if _, err := NomsEnvironnement([]byte("pas du json motdepasse"), "api_payment"); err == nil || strings.Contains(err.Error(), "motdepasse") {
		t.Fatalf("erreur : %v", err)
	}
}

// L'inventaire annonce les noms hors Kantama (moins ceux que Kantama gère), lus en arrière-plan et gardés 5 min.
func TestInventaireVariablesHorsKantama(t *testing.T) {
	dossier := t.TempDir()
	var appels atomic.Int32
	maintenant := time.Unix(1_800_000_000, 0)
	mag := &Magasin{Dossier: dossier, Manifeste: manifesteEssai(t), Base: dossier, Maintenant: func() time.Time { return maintenant },
		Externes: func(_ context.Context, s *manifeste.Service) ([]string, error) {
			appels.Add(1)
			return NomsEnvironnement([]byte(configEssai), s.Name)
		}}
	externe := func() Inventaire {
		for _, i := range mag.Inventorier() {
			if i.Env == "production" && i.Service == "api_payment" {
				return i
			}
		}
		t.Fatal("api_payment absent de l'inventaire")
		return Inventaire{}
	}
	if i := externe(); i.External != nil {
		t.Fatalf("premier inventaire : la lecture n'est pas encore faite : %+v", i)
	}
	attendre := func(cond func() bool) {
		for n := 0; n < 200 && !cond(); n++ {
			time.Sleep(5 * time.Millisecond)
		}
	}
	attendre(func() bool { return externe().External != nil })
	i := externe()
	if strings.Join(i.External, ",") != "DATABASE_URL,LOG_LEVEL,SECRET_KEY,VIDE" || i.ExternalAt != maintenant.Unix() || i.ExternalError != "" {
		t.Fatalf("noms hors Kantama : %+v", i)
	}
	// Gardés 5 min : pas de nouvelle lecture d'ici là.
	n := appels.Load()
	externe()
	time.Sleep(20 * time.Millisecond)
	if appels.Load() != n {
		t.Fatal("relu avant 5 min")
	}
	// Une variable gérée par Kantama n'est pas répétée dans la liste hors Kantama.
	if got := sansGeres(i.External, []VarInvent{{Name: "LOG_LEVEL"}}); strings.Join(got, ",") != "DATABASE_URL,SECRET_KEY,VIDE" {
		t.Fatalf("sans gérées : %v", got)
	}

	// Lecture en échec : l'erreur est annoncée, sans liste.
	maintenant = maintenant.Add(DureeExternes)
	mag.Externes = func(context.Context, *manifeste.Service) ([]string, error) {
		return nil, errors.New("docker compose config a échoué")
	}
	externe()
	attendre(func() bool { return externe().ExternalError != "" })
	if i := externe(); i.External != nil || i.ExternalError != "docker compose config a échoué" {
		t.Fatalf("échec : %+v", i)
	}
}
