package manifeste

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Tâches planifiées (lot 5) : des travaux que l'APPLICATION lance elle-même (cron, minuterie systemd,
// planificateur interne) et dont elle signale le début et la fin à une URL secrète du central, à la
// manière de healthchecks.io. L'agent ne les exécute pas : il les déclare au central (inventaire),
// qui ouvre une alerte quand un signal manque ou annonce un échec.
//
//	jobs:
//	  - name: rapprochement
//	    label: Rapprochement des paiements    # facultatif
//	    cron: "0 4 * * *"                     # UTC, 5 champs… (ou every: 1h)
//	    grace: 15m                            # tolérance avant l'alerte (défaut 5m)
//	    env: production                       # défaut : le premier environnement
type Job struct {
	Name  string `yaml:"name"`
	Label string `yaml:"label"`
	Every string `yaml:"every"`
	Cron  string `yaml:"cron"`
	Grace string `yaml:"grace"`
	Env   string `yaml:"env"`
}

const (
	graceDefaut = 5 * time.Minute
	tachesMax   = 100
)

var reNomTache = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,47}$`)

// bornesCron : minute, heure, jour du mois, mois, jour de la semaine (0 ou 7 = dimanche).
var bornesCron = [5][2]int{{0, 59}, {0, 23}, {1, 31}, {1, 12}, {0, 7}}

// CronValide vérifie une expression à 5 champs : « * », « a », « a-b », chacun suivi ou non de « /pas »,
// séparés par des virgules. Le central la calcule ; l'agent refuse ce qu'il ne saurait pas relire.
func CronValide(expr string) bool {
	champs := strings.Fields(expr)
	if len(champs) != 5 {
		return false
	}
	for i, c := range champs {
		for _, morceau := range strings.Split(c, ",") {
			plage, pas, aPas := strings.Cut(morceau, "/")
			if aPas {
				n, err := strconv.Atoi(pas)
				if err != nil || n < 1 || n > bornesCron[i][1] {
					return false
				}
			}
			if plage == "*" {
				continue
			}
			a, b, aB := strings.Cut(plage, "-")
			va, err := strconv.Atoi(a)
			if err != nil || va < bornesCron[i][0] || va > bornesCron[i][1] {
				return false
			}
			if aB {
				vb, err := strconv.Atoi(b)
				if err != nil || vb < va || vb > bornesCron[i][1] {
					return false
				}
			}
		}
	}
	return true
}

func (j *Job) valider(envs []string, noms map[string]bool) error {
	if !reNomTache.MatchString(j.Name) {
		return echec("tâche %q : nom invalide (minuscules, chiffres, - et _)", j.Name)
	}
	if noms[j.Name] {
		return echec("tâche %q en double", j.Name)
	}
	noms[j.Name] = true
	if len(j.Label) > 120 || strings.ContainsAny(j.Label, "\x00\n\r") {
		return echec("tâche %q : label trop long", j.Name)
	}
	if (j.Every == "") == (j.Cron == "") {
		return echec("tâche %q : every ou cron, l'un des deux", j.Name)
	}
	if j.Every != "" {
		if _, ok := dureeBornee(j.Every, time.Minute, frequenceMax); !ok {
			return echec("tâche %q : every %q invalide (1m à 744h)", j.Name, j.Every)
		}
	}
	if j.Cron != "" && !CronValide(j.Cron) {
		return echec("tâche %q : cron %q invalide (5 champs, UTC)", j.Name, j.Cron)
	}
	if j.Grace == "" {
		j.Grace = graceDefaut.String()
	}
	if _, ok := dureeBornee(j.Grace, time.Minute, 7*24*time.Hour); !ok {
		return echec("tâche %q : grace %q invalide (1m à 168h)", j.Name, j.Grace)
	}
	if j.Env == "" {
		j.Env = envs[0]
	}
	if !slices.Contains(envs, j.Env) {
		return echec("tâche %q : environnement %q inconnu", j.Name, j.Env)
	}
	return nil
}
