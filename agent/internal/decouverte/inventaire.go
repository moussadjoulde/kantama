package decouverte

import (
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
)

// DureeInventaire : âge maximal de la découverte annoncée ; au-delà, l'inventaire suivant relance la lecture.
const DureeInventaire = 10 * time.Minute

// Suivi : découverte annoncée au central dans l'inventaire (« decouverte »), relue en arrière-plan, jamais pendant
// l'envoi de l'inventaire. Ne contient aucune valeur de variable d'environnement.
type Suivi struct {
	Lecteur    *Lecteur
	Manifeste  *manifeste.Manifeste
	Base       string // dossier de kantama.yaml (chemins compose relatifs)
	Maintenant func() time.Time
	// Changee : appelée (hors verrou) quand une lecture terminée donne un résultat différent du précédent. La
	// connexion s'en sert pour renvoyer l'inventaire tout de suite : sans elle, la découverte (lue en arrière-plan,
	// APRÈS l'inventaire de connexion) n'atteignait le central qu'à la reconnexion suivante.
	Changee func()

	mu      sync.Mutex
	dernier map[string]any
	lu      time.Time
	enCours bool
}

func (s *Suivi) maintenant() time.Time {
	if s.Maintenant != nil {
		return s.Maintenant()
	}
	return time.Now()
}

// Inventaire : la dernière découverte (nil avant la première lecture), et relance la lecture si elle est vieille.
func (s *Suivi) Inventaire() any {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.enCours && (s.dernier == nil || s.maintenant().Sub(s.lu) >= DureeInventaire) {
		s.enCours = true
		go s.relire()
	}
	if s.dernier == nil {
		return nil
	}
	return s.dernier
}

func (s *Suivi) relire() {
	ctx, annuler := context.WithTimeout(context.Background(), 2*time.Minute)
	defer annuler()
	d := s.Lire(ctx)
	s.mu.Lock()
	change := s.dernier == nil || !memeContenu(s.dernier, d)
	s.dernier, s.lu, s.enCours = d, s.maintenant(), false
	rappel := s.Changee
	s.mu.Unlock()
	if change && rappel != nil {
		rappel()
	}
}

// memeContenu : deux découvertes identiques hors date de lecture (« at »).
func memeContenu(a, b map[string]any) bool {
	sansDate := func(m map[string]any) string {
		c := make(map[string]any, len(m))
		for k, v := range m {
			if k != "at" {
				c[k] = v
			}
		}
		o, _ := json.Marshal(c)
		return string(o)
	}
	return sansDate(a) == sansDate(b)
}

// Lire : projets compose du serveur, celui (ou ceux) du manifeste, services observés non déclarés, proposition.
func (s *Suivi) Lire(ctx context.Context) map[string]any {
	d := map[string]any{"at": s.maintenant().Unix()}
	ps, err := s.Lecteur.Projets(ctx)
	if err != nil {
		d["error"] = err.Error()
		return d
	}
	declares := map[string]bool{}
	fichiers := map[string]bool{}
	for _, sv := range s.Manifeste.Services {
		declares[sv.Name] = true
		// Chemins tels qu'écrits ET résolus depuis le dossier du manifeste (un chemin Linux n'est pas absolu sous Windows).
		for _, f := range append(append([]string{}, sv.Compose...), sv.Compose.Absolus(s.Base)...) {
			fichiers[normaliser(f)] = true
		}
	}
	// Projet du manifeste : celui dont un fichier compose est déclaré ; à défaut, le seul projet du serveur.
	var lies []*Projet
	autres := []string{}
	for i := range ps {
		lie := false
		for _, f := range ps[i].Fichiers {
			lie = lie || fichiers[normaliser(f)]
		}
		if lie {
			lies = append(lies, &ps[i])
		} else {
			autres = append(autres, ps[i].Nom)
		}
	}
	if len(lies) == 0 && len(ps) == 1 && len(s.Manifeste.Services) == 0 {
		lies, autres = []*Projet{&ps[0]}, []string{}
	}
	nonSuivis := []map[string]any{}
	var proposition map[string]any
	for _, p := range lies {
		if err := s.Lecteur.Detailler(ctx, p); err != nil {
			d["error"] = err.Error()
			continue
		}
		for _, sv := range p.Services {
			if !declares[sv.Name()] {
				nonSuivis = append(nonSuivis, map[string]any{"projet": p.Nom, "service": sv.Nom, "image": sv.Image, "etat": sv.Etat, "construit": sv.Construit, "postgres": sv.Postgres})
			}
		}
		if proposition == nil {
			env := ""
			if len(s.Manifeste.Environments) > 0 {
				env = s.Manifeste.Environments[0]
			}
			pr, err := Proposer(*p, s.Lecteur.Git(ctx, p.Dossier), s.Manifeste.Project.Name, env)
			if err != nil {
				d["error"] = err.Error()
			} else {
				proposition = map[string]any{"compose_projet": pr.Compose, "services": pr.Services, "backups": pr.Sauvegardes, "source": pr.Source, "yaml": pr.YAML}
			}
		}
	}
	d["projects"] = len(ps)
	d["other_projects"] = autres
	d["untracked"] = nonSuivis
	if proposition != nil {
		d["proposal"] = proposition
	}
	return d
}

// Name : nom du service (lisibilité des appels).
func (s Service) Name() string { return s.Nom }

func normaliser(f string) string {
	return strings.ToLower(filepath.ToSlash(filepath.Clean(f)))
}
