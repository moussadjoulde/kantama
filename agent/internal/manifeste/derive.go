package manifeste

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Lot K : dérive et conformité.
//
//	drift:
//	  scanner:                       # facultatif : outil d'analyse des vulnérabilités DÉJÀ installé sur le serveur
//	    tool: trivy                  # trivy | grype
//	    path: /usr/local/bin/trivy   # facultatif (défaut : cherché dans le PATH)
//	    every: 24h                   # 1h à 744h (défaut 24h)
//
// L'agent n'installe rien et ne télécharge aucune base de vulnérabilités : il appelle l'outil en mode hors ligne
// (sa base doit déjà être sur le serveur) ; sans outil déclaré, il n'analyse rien et le dit.

// ActionAccepterDerive : accepter l'état observé comme nouvelle référence (gouvernance, deux appareils).
const ActionAccepterDerive = "core.drift.accept"

// MaxDerivesAcceptees : dérives acceptées par un seul ordre.
const MaxDerivesAcceptees = 20

// motifDerives : identifiants de dérive (16 caractères hexadécimaux) séparés par des virgules.
const motifDerives = `[0-9a-f]{16}(?:,[0-9a-f]{16}){0,19}`

var reCheminOutil = regexp.MustCompile(`^[^\x00-\x1f]{1,512}$`)

// Derive : le bloc « drift » de kantama.yaml.
type Derive struct {
	Scanner *Analyseur `yaml:"scanner"`
}

// Analyseur : l'outil local d'analyse des vulnérabilités.
type Analyseur struct {
	Tool  string `yaml:"tool"`
	Path  string `yaml:"path"`
	Every string `yaml:"every"`

	frequence time.Duration
}

// Frequence : intervalle entre deux analyses d'une même image.
func (a *Analyseur) Frequence() time.Duration {
	if a == nil || a.frequence == 0 {
		return 24 * time.Hour
	}
	return a.frequence
}

func (d *Derive) valider() error {
	if d == nil || d.Scanner == nil {
		return nil
	}
	a := d.Scanner
	if a.Tool != "trivy" && a.Tool != "grype" {
		return echec("drift.scanner.tool %q : trivy ou grype (outil déjà installé sur le serveur)", a.Tool)
	}
	if a.Path != "" && (!reCheminOutil.MatchString(a.Path) || !filepath.IsAbs(a.Path) && !strings.HasPrefix(a.Path, "/")) {
		return echec("drift.scanner.path %q : chemin absolu attendu", a.Path)
	}
	if a.Every == "" {
		a.frequence = 24 * time.Hour
		return nil
	}
	f, ok := dureeBornee(a.Every, time.Hour, 744*time.Hour)
	if !ok {
		return echec("drift.scanner.every %q invalide (1h à 744h)", a.Every)
	}
	a.frequence = f
	return nil
}

// actionAccepterDerive : l'état observé devient la référence, pour les dérives désignées, à condition que l'état
// observé par l'agent au moment du reçu soit EXACTEMENT celui que les signataires ont relu (empreinte par dérive).
func actionAccepterDerive() *Action {
	return &Action{ID: ActionAccepterDerive, Label: "Accepter l'état observé comme nouvelle référence", Level: Double,
		Description: "L'agent prend l'état qu'il observe (et que l'ordre désigne par son empreinte) comme nouvelle référence : la dérive est close. Rien n'est changé sur le serveur.",
		Params: []*Param{
			{Name: "drifts", Label: "Dérives", Type: TypeString, Required: true, Pattern: motifDerives, MaxLength: 339, motif: motif(motifDerives)},
			{Name: "observed", Label: "États observés", Type: TypeString, Required: true, Pattern: motifDerives, MaxLength: 339, motif: motif(motifDerives)},
		},
		controle: func(v map[string]string) error {
			ids, obs := strings.Split(v["drifts"], ","), strings.Split(v["observed"], ",")
			if len(ids) != len(obs) {
				return fmt.Errorf("autant d'états observés que de dérives attendus (%d, %d)", len(ids), len(obs))
			}
			vus := map[string]bool{}
			for _, id := range ids {
				if vus[id] {
					return fmt.Errorf("dérive %s en double", id)
				}
				vus[id] = true
			}
			return nil
		},
	}
}
