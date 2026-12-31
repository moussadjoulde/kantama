package observation

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

// Machine : ce que Docker dit du serveur (écran Architecture).
type Machine struct {
	CPUs    int    `json:"cpus"`
	Memoire int64  `json:"memory"`
	Systeme string `json:"os"`
	Docker  string `json:"docker"`
}

// NoeudCompose : un service d'un fichier compose déclaré, avec ses dépendances.
type NoeudCompose struct {
	Service string   `json:"service"`
	Image   string   `json:"image"`
	Depend  []string `json:"depends_on"`
	Declare bool     `json:"declared"` // déclaré dans kantama.yaml
	Fichier string   `json:"file"`     // premier fichier qui le définit, relatif au dossier de kantama.yaml
	// Fichiers : tous les fichiers empilés qui le définissent ou le complètent (ordre d'empilement).
	Fichiers []string `json:"files"`
}

// Topologie : la carte du projet telle que l'agent la voit (inventaire, rien de secret).
type Topologie struct {
	Machine    *Machine       `json:"machine"`
	Compose    []NoeudCompose `json:"compose"`
	Conteneurs []Conteneur    `json:"containers"`
	Proxy      string         `json:"proxy,omitempty"`
}

type fichierCompose struct {
	Services map[string]struct {
		Image     string    `yaml:"image"`
		DependsOn yaml.Node `yaml:"depends_on"`
	} `yaml:"services"`
}

// dependances lit depends_on sous ses deux formes (liste, ou table service → condition).
func dependances(n yaml.Node) []string {
	var d []string
	switch n.Kind {
	case yaml.SequenceNode:
		for _, x := range n.Content {
			d = append(d, x.Value)
		}
	case yaml.MappingNode:
		for i := 0; i+1 < len(n.Content); i += 2 {
			d = append(d, n.Content[i].Value)
		}
	}
	sort.Strings(d)
	return d
}

// Topologie lit les fichiers compose déclarés (services, images, depends_on — jamais les variables)
// et `docker info` (processeurs, mémoire).
func (o *Observateur) Topologie(ctx context.Context) Topologie {
	t := Topologie{Compose: []NoeudCompose{}, Conteneurs: []Conteneur{}, Proxy: o.Proxy}
	if o.Manifeste == nil {
		return t
	}
	declares := map[string]bool{}
	for _, s := range o.Manifeste.Services {
		declares[s.Name] = true
	}
	// Chaque pile de fichiers (« -f a -f b ») est fusionnée comme Docker Compose le fait : un service défini
	// dans le fichier de base et complété par l'override n'apparaît qu'une fois (image du dernier fichier qui
	// en donne une, dépendances réunies).
	for _, pile := range o.piles() {
		noeuds := map[string]*NoeudCompose{}
		var ordre []string
		for _, f := range pile {
			data, err := os.ReadFile(f)
			if err != nil {
				continue
			}
			var c fichierCompose
			if yaml.Unmarshal(data, &c) != nil {
				continue
			}
			rel, err := filepath.Rel(o.Base, f)
			if err != nil {
				rel = filepath.Base(f)
			}
			rel = filepath.ToSlash(rel)
			for nom, s := range c.Services {
				n := noeuds[nom]
				if n == nil {
					n = &NoeudCompose{Service: nom, Depend: []string{}, Declare: declares[nom], Fichier: rel}
					noeuds[nom] = n
					ordre = append(ordre, nom)
				}
				if s.Image != "" {
					n.Image = s.Image
				}
				for _, d := range dependances(s.DependsOn) {
					if !slices.Contains(n.Depend, d) {
						n.Depend = append(n.Depend, d)
					}
				}
				sort.Strings(n.Depend)
				n.Fichiers = append(n.Fichiers, rel)
			}
		}
		for _, nom := range ordre {
			t.Compose = append(t.Compose, *noeuds[nom])
		}
	}
	sort.Slice(t.Compose, func(i, j int) bool { return t.Compose[i].Service < t.Compose[j].Service })
	if c := o.Conteneurs(ctx); c != nil {
		t.Conteneurs = c
		o.inspecter(ctx, t.Conteneurs)
	}
	if o.Docker != nil {
		cs, annuler := context.WithTimeout(ctx, 10*time.Second)
		defer annuler()
		if so, _, err := o.Docker.Lancer(cs, "info", "--format", "{{json .}}"); err == nil {
			var i struct {
				NCPU            int    `json:"NCPU"`
				MemTotal        int64  `json:"MemTotal"`
				OperatingSystem string `json:"OperatingSystem"`
				ServerVersion   string `json:"ServerVersion"`
			}
			if json.Unmarshal(so, &i) == nil && i.NCPU > 0 {
				t.Machine = &Machine{CPUs: i.NCPU, Memoire: i.MemTotal, Systeme: i.OperatingSystem, Docker: i.ServerVersion}
			}
		}
	}
	return t
}

// piles : les listes de fichiers compose (absolus, ordre d'empilement) des services déclarés, sans doublon.
func (o *Observateur) piles() [][]string {
	vues := map[string]bool{}
	var l [][]string
	for _, s := range o.Manifeste.Services {
		if s.Kind != "compose" || len(s.Compose) == 0 {
			continue
		}
		p := s.Compose.Absolus(o.Base)
		k := strings.Join(p, "\x00")
		if !vues[k] {
			vues[k] = true
			l = append(l, p)
		}
	}
	sort.Slice(l, func(i, j int) bool { return strings.Join(l[i], "\x00") < strings.Join(l[j], "\x00") })
	return l
}

// inspection (lot N7) : une partie de `docker inspect`, sans Config.Env complet (seuls les noms sont gardés).
type inspection struct {
	ID     string `json:"Id"`
	Config struct {
		Env []string `json:"Env"`
	} `json:"Config"`
	Mounts []struct {
		Type        string `json:"Type"`
		Name        string `json:"Name"`
		Source      string `json:"Source"`
		Destination string `json:"Destination"`
		RW          bool   `json:"RW"`
	} `json:"Mounts"`
	NetworkSettings struct {
		Ports map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string `json:"HostPort"`
		} `json:"Ports"`
	} `json:"NetworkSettings"`
}

// AnalyserInspection : ports (« 127.0.0.1:8080→80/tcp », ou « 80/tcp » non publié), montages (« volume x → /data (rw) »)
// et noms des variables, triés et bornés. Les VALEURS des variables ne sont jamais lues au-delà du signe « = ».
func AnalyserInspection(i inspection) (ports, montages, noms []string) {
	for p, liaisons := range i.NetworkSettings.Ports {
		if len(liaisons) == 0 {
			ports = append(ports, p)
			continue
		}
		for _, l := range liaisons {
			ports = append(ports, l.HostIP+":"+l.HostPort+"→"+p)
		}
	}
	for _, m := range i.Mounts {
		src := m.Name
		if m.Type == "bind" {
			src = m.Source
		}
		mode := "ro"
		if m.RW {
			mode = "rw"
		}
		montages = append(montages, fmt.Sprintf("%s %s → %s (%s)", m.Type, src, m.Destination, mode))
	}
	for _, e := range i.Config.Env {
		if n, _, ok := strings.Cut(e, "="); ok && n != "" {
			noms = append(noms, n)
		}
	}
	for _, l := range []*[]string{&ports, &montages, &noms} {
		sort.Strings(*l)
		if len(*l) > 100 {
			*l = (*l)[:100]
		}
	}
	return
}

func (o *Observateur) inspecter(ctx context.Context, cs []Conteneur) {
	if o.Docker == nil || len(cs) == 0 {
		return
	}
	args := []string{"inspect"}
	for _, c := range cs {
		if c.ID != "" {
			args = append(args, c.ID)
		}
	}
	if len(args) == 1 {
		return
	}
	cx, annuler := context.WithTimeout(ctx, 10*time.Second)
	defer annuler()
	so, _, err := o.Docker.Lancer(cx, args...)
	if err != nil {
		return
	}
	var l []inspection
	if json.Unmarshal(so, &l) != nil {
		return
	}
	par := map[string]inspection{}
	for _, x := range l {
		par[x.ID] = x
	}
	for k := range cs {
		for id, x := range par {
			if cs[k].ID != "" && strings.HasPrefix(id, cs[k].ID) {
				cs[k].Ports, cs[k].Montages, cs[k].Variables = AnalyserInspection(x)
			}
		}
	}
}
