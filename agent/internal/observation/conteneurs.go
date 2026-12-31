// Package observation : ce que l'agent relève sur SES conteneurs pour les écrans « Observer » et
// « Journaux » (écrans fidèles, D81 à D84, provisoires).
//
//   - mesures : `docker stats` des conteneurs du projet (processeur, mémoire) et, pour les services
//     « app » servis par kamal-proxy, les requêtes lues dans les journaux du proxy (nombre, 5xx,
//     latences, routes) ; envoyées au central toutes les 30 s, non signées (informatives) ;
//   - journaux : lus À LA DEMANDE dans `docker logs`, masqués avant de quitter le serveur.
//
// Rien ici n'est un ordre : aucune commande ne modifie un conteneur.
package observation

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"kantama/agent/internal/hote"
	"kantama/agent/internal/manifeste"
)

// Lanceur exécute une commande docker courte (argv, jamais de shell). Remplaçable dans les tests.
type Lanceur interface {
	Lancer(ctx context.Context, args ...string) (sortie, erreur []byte, err error)
}

// Systeme : le Lanceur réel.
type Systeme struct{}

// Lancer exécute `docker args…` et rend ses deux flux séparés.
func (Systeme) Lancer(ctx context.Context, args ...string) ([]byte, []byte, error) {
	var so, se bytes.Buffer
	c := exec.CommandContext(ctx, "docker", args...)
	c.Stdout, c.Stderr = &so, &se
	c.WaitDelay = 5 * time.Second
	err := c.Run()
	return so.Bytes(), se.Bytes(), err
}

// Conteneur : un conteneur en marche qui appartient au projet.
type Conteneur struct {
	ID      string `json:"-"`
	Nom     string `json:"name"`
	Service string `json:"service"`
	Env     string `json:"env"`
	Image   string `json:"image"`
	Etat    string `json:"state"`
	// Lot N7 (docker inspect) : ports publiés, volumes montés et NOMS des variables d'environnement (jamais leurs valeurs).
	Ports     []string `json:"ports,omitempty"`
	Montages  []string `json:"mounts,omitempty"`
	Variables []string `json:"env_names,omitempty"`
}

type lignePS struct {
	ID     string `json:"ID"`
	Names  string `json:"Names"`
	Image  string `json:"Image"`
	State  string `json:"State"`
	Labels string `json:"Labels"`
}

func etiquettes(s string) map[string]string {
	m := map[string]string{}
	precedente := ""
	for _, kv := range strings.Split(s, ",") {
		if k, v, ok := strings.Cut(kv, "="); ok && reCleEtiquette.MatchString(k) {
			m[k], precedente = v, k
		} else if precedente != "" {
			// `docker ps` joint les étiquettes par des virgules sans échapper celles des valeurs : la suite d'une
			// valeur (com.docker.compose.project.config_files="base.yml,prod.yml") est rattachée à son étiquette.
			m[precedente] += "," + kv
		}
	}
	return m
}

var reCleEtiquette = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

// Observateur : relevés et journaux des conteneurs d'un projet.
type Observateur struct {
	Manifeste  *manifeste.Manifeste
	Base       string // dossier de kantama.yaml (chemins compose relatifs)
	Docker     Lanceur
	Proxy      string               // conteneur kamal-proxy ("" : pas de relevé des requêtes)
	Masquer    func(string) string  // masquage des journaux (valeurs des secrets, puis motifs)
	Envoyer    func(map[string]any) // file vers le central
	Maintenant func() time.Time
	Hote       *hote.Lecteur // lot N1 : ressources du serveur (nil : aucun relevé de l'hôte)

	depuisProxy time.Time
}

func (o *Observateur) maintenant() time.Time {
	if o.Maintenant != nil {
		return o.Maintenant()
	}
	return time.Now()
}

// fichiersCompose : les fichiers compose (absolus) des services déclarés, chacun des fichiers empilés compris.
func (o *Observateur) fichiersCompose() map[string]bool {
	f := map[string]bool{}
	for _, s := range o.Manifeste.Services {
		if s.Kind != "compose" {
			continue
		}
		for _, c := range s.Compose.Absolus(o.Base) {
			f[c] = true
		}
	}
	return f
}

// Conteneurs : les conteneurs en marche du projet. Un service « app » est reconnu à ses étiquettes
// kantama.* (posées par l'agent, prévisualisations exclues) ; un service « compose », à l'étiquette
// com.docker.compose.service ET au fichier compose déclaré (le même nom dans un autre projet ne compte pas).
func (o *Observateur) Conteneurs(ctx context.Context) []Conteneur {
	if o.Manifeste == nil || o.Docker == nil {
		return nil
	}
	ctx, annuler := context.WithTimeout(ctx, 10*time.Second)
	defer annuler()
	so, _, err := o.Docker.Lancer(ctx, "ps", "--no-trunc", "--format", "{{json .}}")
	if err != nil {
		return nil
	}
	composes := o.fichiersCompose()
	projet := o.Manifeste.Project.Name
	var liste []Conteneur
	sc := bufio.NewScanner(bytes.NewReader(so))
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		var l lignePS
		if json.Unmarshal(sc.Bytes(), &l) != nil || l.ID == "" {
			continue
		}
		e := etiquettes(l.Labels)
		c := Conteneur{ID: l.ID, Nom: strings.TrimPrefix(l.Names, "/"), Image: l.Image, Etat: l.State}
		switch {
		case e["kantama.projet"] == projet && e["kantama.service"] != "" && e["kantama.preview"] == "":
			c.Service, c.Env = e["kantama.service"], e["kantama.env"]
		case e["com.docker.compose.service"] != "":
			// Tout service du fichier compose déclaré fait partie du projet (bases, files…), même
			// s'il n'est pas lui-même déclaré dans kantama.yaml.
			ok := false
			for _, f := range strings.Split(e["com.docker.compose.project.config_files"], ",") {
				if f != "" && composes[filepath.Clean(f)] {
					ok = true
				}
			}
			if !ok {
				continue
			}
			c.Service = e["com.docker.compose.service"]
		default:
			continue
		}
		liste = append(liste, c)
	}
	sort.Slice(liste, func(i, j int) bool {
		if liste[i].Service != liste[j].Service {
			return liste[i].Service < liste[j].Service
		}
		return liste[i].Nom < liste[j].Nom
	})
	return liste
}
