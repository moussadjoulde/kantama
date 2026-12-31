package derive

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
)

// Analyses : analyse des vulnérabilités des images en service, par un outil DÉJÀ installé sur le serveur et déclaré
// dans kantama.yaml (drift.scanner). L'agent ne télécharge jamais de base : il appelle l'outil en mode hors ligne,
// contre le démon Docker local (jamais un registre). Sans outil, sans base, ou en échec : il le dit, il n'invente rien.
type Analyses struct {
	Outil      string // trivy | grype
	Chemin     string // exécutable ("" : cherché dans le PATH)
	Frequence  time.Duration
	Env        []string // variables ajoutées (essais : outil factice)
	Maintenant func() time.Time
	Sortie     func(format string, a ...any)

	mu        sync.Mutex
	resultats map[string]*AnalyseImage
	attente   map[string]bool
	signal    chan struct{}
	version   string
	base      string
	erreur    string
	once      sync.Once
}

// AnalyseImage : le résultat d'une analyse (comptes par gravité, tels que l'outil les rend).
type AnalyseImage struct {
	Tool    string         `json:"tool"`
	Version string         `json:"version,omitempty"`
	DB      string         `json:"db_updated_at,omitempty"`
	At      int64          `json:"at"`
	Counts  map[string]int `json:"counts,omitempty"`
	Total   int            `json:"total"`
	Error   string         `json:"error,omitempty"`
}

// NouvellesAnalyses : nil si le manifeste ne déclare aucun outil.
func NouvellesAnalyses(m *manifeste.Manifeste) *Analyses {
	if m.Drift == nil || m.Drift.Scanner == nil {
		return nil
	}
	a := m.Drift.Scanner
	return &Analyses{Outil: a.Tool, Chemin: a.Path, Frequence: a.Frequence()}
}

func (a *Analyses) init() {
	a.once.Do(func() {
		a.resultats, a.attente, a.signal = map[string]*AnalyseImage{}, map[string]bool{}, make(chan struct{}, 1)
	})
}

func (a *Analyses) maintenant() time.Time {
	if a.Maintenant != nil {
		return a.Maintenant()
	}
	return time.Now()
}

func (a *Analyses) executable() (string, error) {
	if a.Chemin != "" {
		if _, err := os.Stat(a.Chemin); err != nil {
			return "", fmt.Errorf("outil introuvable : %s (déclaré dans kantama.yaml)", a.Chemin)
		}
		return a.Chemin, nil
	}
	p, err := exec.LookPath(a.Outil)
	if err != nil {
		return "", fmt.Errorf("outil introuvable : %s n'est pas installé sur ce serveur (déclaré dans kantama.yaml)", a.Outil)
	}
	return p, nil
}

// Resume : ce que l'inventaire dit de l'outil.
func (a *Analyses) Resume() map[string]any {
	a.init()
	a.mu.Lock()
	defer a.mu.Unlock()
	m := map[string]any{"tool": a.Outil, "every": int64(a.Frequence.Seconds()), "offline": true}
	if a.version != "" {
		m["version"] = a.version
	}
	if a.base != "" {
		m["db_updated_at"] = a.base
	}
	if a.erreur != "" {
		m["error"] = a.erreur
	}
	return m
}

// Resultat : la dernière analyse d'une image (nil : jamais analysée).
func (a *Analyses) Resultat(image string) *AnalyseImage {
	a.init()
	a.mu.Lock()
	defer a.mu.Unlock()
	if r := a.resultats[image]; r != nil {
		c := *r
		return &c
	}
	return nil
}

// Images : les images en service ; celles qui n'ont pas d'analyse récente sont mises en attente.
func (a *Analyses) Images(l []Image) {
	a.init()
	a.mu.Lock()
	t := a.maintenant().Unix()
	nouvelles := false
	for _, im := range l {
		r := a.resultats[im.ImageID]
		if im.ImageID != "" && !a.attente[im.ImageID] && (r == nil || t-r.At >= int64(a.Frequence.Seconds())) {
			a.attente[im.ImageID] = true
			nouvelles = true
		}
	}
	a.mu.Unlock()
	if nouvelles {
		select {
		case a.signal <- struct{}{}:
		default:
		}
	}
}

// Tourner : les analyses, une à la fois (un outil d'analyse est gourmand), jusqu'à l'annulation de ctx.
func (a *Analyses) Tourner(ctx context.Context) {
	a.init()
	for {
		select {
		case <-ctx.Done():
			return
		case <-a.signal:
		}
		for {
			a.mu.Lock()
			var image string
			for id := range a.attente {
				image = id
				break
			}
			a.mu.Unlock()
			if image == "" || ctx.Err() != nil {
				break
			}
			r := a.Analyser(ctx, image)
			a.mu.Lock()
			delete(a.attente, image)
			a.resultats[image] = r
			a.mu.Unlock()
		}
	}
}

func (a *Analyses) lancer(ctx context.Context, exe string, env []string, args ...string) ([]byte, string, error) {
	c := exec.CommandContext(ctx, exe, args...)
	c.Env = append(append(os.Environ(), a.Env...), env...)
	var so, se bytes.Buffer
	c.Stdout, c.Stderr = &so, &se
	c.WaitDelay = 5 * time.Second
	err := c.Run()
	msg := strings.TrimSpace(se.String())
	if len(msg) > 300 {
		msg = msg[len(msg)-300:]
	}
	return so.Bytes(), msg, err
}

// Analyser : une image, par l'outil déclaré, hors ligne.
func (a *Analyses) Analyser(ctx context.Context, image string) *AnalyseImage {
	r := &AnalyseImage{Tool: a.Outil, At: a.maintenant().Unix()}
	exe, err := a.executable()
	if err != nil {
		r.Error = err.Error()
		a.noter(r)
		return r
	}
	ctx, annuler := context.WithTimeout(ctx, 15*time.Minute)
	defer annuler()
	switch a.Outil {
	case "trivy":
		if out, _, err := a.lancer(ctx, exe, nil, "version", "--format", "json"); err == nil {
			var v struct {
				Version         string `json:"Version"`
				VulnerabilityDB struct {
					UpdatedAt string `json:"UpdatedAt"`
				} `json:"VulnerabilityDB"`
			}
			if json.Unmarshal(out, &v) == nil {
				r.Version, r.DB = v.Version, v.VulnerabilityDB.UpdatedAt
			}
		}
		// --skip-db-update et --offline-scan : jamais de téléchargement ; --image-src docker : jamais un registre.
		out, msg, err := a.lancer(ctx, exe, nil, "image", "--skip-db-update", "--skip-java-db-update", "--offline-scan", "--image-src", "docker",
			"--scanners", "vuln", "--quiet", "--format", "json", image)
		if err != nil {
			r.Error = fmt.Sprintf("trivy en échec : %v %s", err, msg)
			break
		}
		var res struct {
			Results []struct {
				Vulnerabilities []struct {
					Severity string `json:"Severity"`
				} `json:"Vulnerabilities"`
			} `json:"Results"`
		}
		if err := json.Unmarshal(out, &res); err != nil {
			r.Error = "réponse de trivy illisible"
			break
		}
		r.Counts = map[string]int{}
		for _, x := range res.Results {
			for _, v := range x.Vulnerabilities {
				r.Counts[strings.ToLower(v.Severity)]++
				r.Total++
			}
		}
	case "grype":
		env := []string{"GRYPE_DB_AUTO_UPDATE=false", "GRYPE_CHECK_FOR_APP_UPDATE=false"}
		if out, _, err := a.lancer(ctx, exe, env, "version", "-o", "json"); err == nil {
			var v struct {
				Version string `json:"version"`
			}
			if json.Unmarshal(out, &v) == nil {
				r.Version = v.Version
			}
		}
		if out, _, err := a.lancer(ctx, exe, env, "db", "status", "-o", "json"); err == nil {
			var v struct {
				Built string `json:"built"`
			}
			if json.Unmarshal(out, &v) == nil {
				r.DB = v.Built
			}
		}
		out, msg, err := a.lancer(ctx, exe, env, "docker:"+image, "-o", "json")
		if err != nil {
			r.Error = fmt.Sprintf("grype en échec : %v %s", err, msg)
			break
		}
		var res struct {
			Matches []struct {
				Vulnerability struct {
					Severity string `json:"severity"`
				} `json:"vulnerability"`
			} `json:"matches"`
		}
		if err := json.Unmarshal(out, &res); err != nil {
			r.Error = "réponse de grype illisible"
			break
		}
		r.Counts = map[string]int{}
		for _, m := range res.Matches {
			r.Counts[strings.ToLower(m.Vulnerability.Severity)]++
			r.Total++
		}
	}
	if r.Error != "" {
		r.Counts, r.Total = nil, 0
	}
	a.noter(r)
	return r
}

func (a *Analyses) noter(r *AnalyseImage) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if r.Version != "" {
		a.version = r.Version
	}
	if r.DB != "" {
		a.base = r.DB
	}
	a.erreur = r.Error
	if r.Error != "" && a.Sortie != nil {
		a.Sortie("Analyse des vulnérabilités : %s\n", r.Error)
	}
}
