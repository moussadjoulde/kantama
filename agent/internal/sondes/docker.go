package sondes

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"sort"
	"strings"
	"time"
)

// Sonde « santé Docker » (déploiement compose) : pour un service compose qui déclare `health: {docker: true}`,
// l'état du conteneur tel que Docker le tient (son healthcheck) sert de sonde — mêmes mesures, mêmes alertes,
// mêmes historiques qu'une sonde HTTP. Utile quand l'API n'est pas exposée par le frontal (`/health` interne).
// Lecture seule : `docker compose … ps -a --format json <service>`, en argv.

// Docker lance `docker args…` et renvoie la sortie standard (remplaçable dans les tests).
var Docker = func(ctx context.Context, args ...string) ([]byte, error) {
	c := exec.CommandContext(ctx, "docker", args...)
	var errb bytes.Buffer
	c.Stderr = &errb
	out, err := c.Output()
	if err != nil {
		return out, fmt.Errorf("docker %s : %w : %s", strings.Join(args[:min(1, len(args))], " "), err, strings.TrimSpace(errb.String()))
	}
	return out, nil
}

// Conteneur : un conteneur d'un service compose, tel que `docker compose ps` le décrit.
type Conteneur struct {
	Nom     string `json:"Name"`
	Service string `json:"Service"`
	Etat    string `json:"State"`  // running, exited, restarting, created, dead, paused
	Sante   string `json:"Health"` // healthy, unhealthy, starting, "" (pas de healthcheck)
}

// LireCompose lit la sortie de `docker compose ps --format json` : une ligne JSON par conteneur (Compose récent)
// ou un tableau JSON (Compose plus ancien). Les conteneurs sont triés par nom.
func LireCompose(sortie []byte) ([]Conteneur, error) {
	t := bytes.TrimSpace(sortie)
	var l []Conteneur
	if len(t) == 0 {
		return []Conteneur{}, nil
	}
	if t[0] == '[' {
		if err := json.Unmarshal(t, &l); err != nil {
			return nil, fmt.Errorf("sortie de docker compose ps illisible : %v", err)
		}
	} else {
		sc := bufio.NewScanner(bytes.NewReader(t))
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		for sc.Scan() {
			ligne := bytes.TrimSpace(sc.Bytes())
			if len(ligne) == 0 {
				continue
			}
			var c Conteneur
			if err := json.Unmarshal(ligne, &c); err != nil {
				return nil, fmt.Errorf("sortie de docker compose ps illisible : %v", err)
			}
			l = append(l, c)
		}
	}
	sort.Slice(l, func(i, j int) bool { return l[i].Nom < l[j].Nom })
	return l, nil
}

// Verdict : l'état d'un service compose d'après ses conteneurs.
//   - Sain : au moins un conteneur, tous « running », et « healthy » s'ils ont un healthcheck ;
//   - Definitif : un conteneur « unhealthy », arrêté (exited) ou mort : attendre ne servira à rien ;
//   - sinon (starting, restarting, created…) : pas encore sain.
type Verdict struct {
	Sain      bool
	Definitif bool
	Raison    string // vide si sain
	Resume    string // « api-1 running/healthy »
}

// Juger rend le verdict d'un service.
func Juger(l []Conteneur) Verdict {
	if len(l) == 0 {
		return Verdict{Definitif: false, Raison: "aucun conteneur", Resume: "aucun conteneur"}
	}
	v := Verdict{Sain: true}
	morceaux := make([]string, 0, len(l))
	for _, c := range l {
		etat := c.Etat
		if c.Sante != "" {
			etat += "/" + c.Sante
		}
		morceaux = append(morceaux, c.Nom+" "+etat)
		switch {
		case c.Sante == "unhealthy":
			v.Sain, v.Definitif, v.Raison = false, true, "santé Docker : unhealthy ("+c.Nom+")"
		case c.Etat == "exited" || c.Etat == "dead":
			v.Sain, v.Definitif, v.Raison = false, true, "conteneur arrêté : "+c.Etat+" ("+c.Nom+")"
		case c.Etat != "running":
			if !v.Definitif {
				v.Sain, v.Raison = false, "conteneur "+c.Etat+" ("+c.Nom+")"
			}
		case c.Sante != "" && c.Sante != "healthy":
			if !v.Definitif {
				v.Sain, v.Raison = false, "santé Docker : "+c.Sante+" ("+c.Nom+")"
			}
		}
	}
	v.Resume = strings.Join(morceaux, ", ")
	return v
}

// sonderDocker : la sonde d'un service compose qui déclare health.docker.
func sonderDocker(ctx context.Context, c Cible, delai time.Duration) Mesure {
	m := Mesure{Key: c.Cle, Service: c.Service, Env: c.Env, Kind: c.Kind, Target: "santé Docker · compose " + c.Service, At: time.Now().Unix()}
	ctx, annuler := context.WithTimeout(ctx, max(delai, 15*time.Second))
	defer annuler()
	debut := time.Now()
	out, err := Docker(ctx, append(append([]string{}, c.Compose...), "ps", "--all", "--format", "json", c.Service)...)
	m.Latence = time.Since(debut).Milliseconds()
	if err != nil {
		m.Erreur = "docker compose ps impossible"
		return m
	}
	l, err := LireCompose(out)
	if err != nil {
		m.Erreur = "état Docker illisible"
		return m
	}
	return jugerMesure(m, l)
}

func jugerMesure(m Mesure, l []Conteneur) Mesure {
	v := Juger(l)
	if !v.Sain {
		m.Erreur = v.Raison
		return m
	}
	m.OK = true
	return m
}

// sonderDockerGroupe : les sondes health.docker d'UN même projet compose (mêmes arguments) en un seul
// « docker compose ps --all », puis un verdict par service. Chaque appel de docker compose relit et analyse
// tout le fichier compose : une dizaine de services sondés chacun à part coûtaient une dizaine d'appels par
// passe, et sur un petit serveur qui porte plusieurs projets, c'est ce qui tenait la charge au-dessus du seuil.
func sonderDockerGroupe(ctx context.Context, cibles []Cible, delai time.Duration) []Mesure {
	mesures := make([]Mesure, len(cibles))
	if len(cibles) == 0 {
		return mesures
	}
	if len(cibles) == 1 {
		mesures[0] = sonderDocker(ctx, cibles[0], delai)
		return mesures
	}
	maintenant := time.Now().Unix()
	for i, c := range cibles {
		mesures[i] = Mesure{Key: c.Cle, Service: c.Service, Env: c.Env, Kind: c.Kind, Target: "santé Docker · compose " + c.Service, At: maintenant}
	}
	ctx, annuler := context.WithTimeout(ctx, max(delai, 15*time.Second))
	defer annuler()
	debut := time.Now()
	out, err := Docker(ctx, append(append([]string{}, cibles[0].Compose...), "ps", "--all", "--format", "json")...)
	latence := time.Since(debut).Milliseconds()
	var tous []Conteneur
	if err == nil {
		tous, err = LireCompose(out)
		if err != nil {
			err = errIllisible
		}
	}
	for i, c := range cibles {
		mesures[i].Latence = latence
		switch {
		case errors.Is(err, errIllisible):
			mesures[i].Erreur = "état Docker illisible"
		case err != nil:
			mesures[i].Erreur = "docker compose ps impossible"
		default:
			var l []Conteneur
			for _, x := range tous {
				if x.Service == c.Service {
					l = append(l, x)
				}
			}
			mesures[i] = jugerMesure(mesures[i], l)
		}
	}
	return mesures
}

var errIllisible = errors.New("état Docker illisible")
