package central

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Verifications : ce que l'agent constate sur son serveur au moment de l'enrôlement (planche v8,
// C:enrol-verifs). Informatif : rien de ceci n'autorise quoi que ce soit ; l'approbation reste la
// comparaison de l'empreinte, et les ordres restent signés par passkey.
type Verifications struct {
	At           int64              `json:"at"`                      // horloge de l'agent (écart mesuré par le central)
	BinarySHA256 string             `json:"binary_sha256,omitempty"` // empreinte du binaire en cours d'exécution
	Docker       *VerifDocker       `json:"docker,omitempty"`
	Manifest     *VerifManifeste    `json:"manifest,omitempty"`
	Containers   []ConteneurVerifie `json:"containers,omitempty"`
}

type VerifDocker struct {
	Version string `json:"version,omitempty"`
	Error   string `json:"error,omitempty"`
}

type VerifManifeste struct {
	Project      string   `json:"project,omitempty"`
	Actions      int      `json:"actions"`
	Environments []string `json:"environments,omitempty"`
	Error        string   `json:"error,omitempty"`
}

type ConteneurVerifie struct {
	Name  string `json:"name"`
	Image string `json:"image"`
	State string `json:"state"`
}

const conteneursMax = 50

// Verifier relève l'état du serveur ; cheminManifeste vide : pas de lecture de kantama.yaml.
func Verifier(ctx context.Context, cheminManifeste string) *Verifications {
	v := &Verifications{At: time.Now().Unix()}
	if exe, err := os.Executable(); err == nil {
		if f, err := os.Open(exe); err == nil {
			h := sha256.New()
			if _, err := io.Copy(h, f); err == nil {
				v.BinarySHA256 = hex.EncodeToString(h.Sum(nil))
			}
			f.Close()
		}
	}
	c, annuler := context.WithTimeout(ctx, 8*time.Second)
	defer annuler()
	if out, err := exec.CommandContext(c, "docker", "version", "--format", "{{.Server.Version}}").Output(); err == nil {
		v.Docker = &VerifDocker{Version: strings.TrimSpace(string(out))}
		if out, err := exec.CommandContext(c, "docker", "ps", "--format", "{{.Names}}\t{{.Image}}\t{{.State}}").Output(); err == nil {
			for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
				p := strings.Split(l, "\t")
				if len(p) == 3 && len(v.Containers) < conteneursMax {
					v.Containers = append(v.Containers, ConteneurVerifie{Name: p[0], Image: p[1], State: p[2]})
				}
			}
		}
	} else {
		v.Docker = &VerifDocker{Error: "docker injoignable"}
	}
	if cheminManifeste != "" {
		m, err := manifeste.Charger(cheminManifeste)
		if err != nil {
			v.Manifest = &VerifManifeste{Error: err.Error()}
		} else {
			v.Manifest = &VerifManifeste{Project: m.Project.Name, Actions: len(m.Actions), Environments: m.Environments}
		}
	}
	return v
}
