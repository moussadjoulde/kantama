package securecode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
)

// Trivy, épinglé par empreinte (index multi-architecture amd64/arm64) : 0.76.2, publiée le 2026-11-05.
// Empreinte relevée sur Docker Hub et vérifiée par `docker pull aquasec/trivy:0.76.2@sha256:…` (le 2026-11-24).
const (
	VersionTrivy = "0.76.2"
	ImageTrivy   = "aquasec/trivy:0.76.2@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb"
	// VolumeCache : volume Docker nommé où vit la base de failles (seule chose que Trivy télécharge).
	VolumeCache = "kantama-trivy-cache"
	// DureeMax : délai maximal d'une analyse complète (toutes cibles).
	DureeMax = 45 * time.Minute
	// DureeCible : délai maximal pour une cible (Trivy est aussi borné par --timeout).
	DureeCible = 15 * time.Minute
	// FichierDernier : date de la dernière analyse (dossier d'état), pour ne pas tout relancer à chaque redémarrage.
	FichierDernier = "securite-derniere-analyse"
)

// Executer lance une commande (docker) ; remplacé dans les essais.
type Executer func(ctx context.Context, nom string, args ...string) (stdout []byte, stderr string, err error)

// Image : l'image d'un conteneur EN MARCHE d'un service déclaré, lue au moment de l'analyse (docker inspect).
type Image struct {
	Service string
	Image   string // nom de l'image du conteneur (Config.Image)
	ImageID string // identifiant réel de l'image du conteneur
}

// Analyseur : une analyse à la fois ; planifiée (security.schedule) ou demandée par le central (« security_scan »).
// Les images analysées sont celles des conteneurs en marche AU MOMENT de l'analyse : pas une référence relevée plus
// tôt (la surveillance de la dérive passe toutes les dix minutes ; juste après un déploiement, sa liste désignait
// encore l'ancienne image).
type Analyseur struct {
	Manifeste  *manifeste.Manifeste
	Base       string // dossier de kantama.yaml (chemins compose relatifs)
	Dossier    string // dossier d'état de l'agent (archives d'images temporaires, date de la dernière analyse)
	Executer   Executer
	Docker     string // exécutable docker (défaut « docker »)
	Maintenant func() time.Time
	Sortie     func(format string, a ...any)

	mu      sync.Mutex
	enCours bool
	demande chan struct{}
	once    sync.Once
}

// Nouveau : nil si le manifeste ne déclare pas `security: {scan: true}`.
func Nouveau(m *manifeste.Manifeste, base, dossier string) *Analyseur {
	if !m.Security.Active() {
		return nil
	}
	return &Analyseur{Manifeste: m, Base: base, Dossier: dossier}
}

func (a *Analyseur) init() {
	a.once.Do(func() { a.demande = make(chan struct{}, 1) })
}

func (a *Analyseur) maintenant() time.Time {
	if a.Maintenant != nil {
		return a.Maintenant()
	}
	return time.Now()
}

func (a *Analyseur) dire(format string, x ...any) {
	if a.Sortie != nil {
		a.Sortie(format, x...)
	}
}

func (a *Analyseur) docker() string {
	if a.Docker != "" {
		return a.Docker
	}
	return "docker"
}

func (a *Analyseur) executer(ctx context.Context, args ...string) ([]byte, string, error) {
	if a.Executer != nil {
		return a.Executer(ctx, a.docker(), args...)
	}
	c := exec.CommandContext(ctx, a.docker(), args...)
	var so, se bytes.Buffer
	c.Stdout, c.Stderr = &so, &se
	c.WaitDelay = 10 * time.Second
	err := c.Run()
	msg := strings.TrimSpace(se.String())
	if len(msg) > 400 {
		msg = msg[len(msg)-400:]
	}
	return so.Bytes(), msg, err
}

// Etat : ce que l'inventaire annonce (« security_scan ») : le central sait si l'analyse est déclarée et en cours.
func (a *Analyseur) Etat() map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	return map[string]any{"enabled": true, "schedule": a.Manifeste.Security.Schedule, "running": a.enCours, "tool": "trivy", "version": VersionTrivy}
}

// Demander : une analyse dès que possible (message du central, lecture seule, sans signature). Ignoré si une analyse
// est déjà demandée ou en cours.
func (a *Analyseur) Demander() {
	a.init()
	select {
	case a.demande <- struct{}{}:
	default:
	}
}

// derniere : date de la dernière analyse terminée (zéro : jamais).
func (a *Analyseur) derniere() time.Time {
	b, err := os.ReadFile(filepath.Join(a.Dossier, FichierDernier))
	if err != nil {
		return time.Time{}
	}
	n, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	if err != nil {
		return time.Time{}
	}
	return time.Unix(n, 0)
}

// Tourner : planning et demandes, jusqu'à l'annulation de ctx. Chaque rapport part par `envoyer`.
func (a *Analyseur) Tourner(ctx context.Context, envoyer func(map[string]any)) {
	a.init()
	frequence := a.Manifeste.Security.Frequence()
	for {
		attente := frequence - a.maintenant().Sub(a.derniere())
		if attente < time.Minute {
			attente = time.Minute // première analyse : une minute après le démarrage (connexion établie, inventaire parti)
		}
		declencheur := "schedule"
		select {
		case <-ctx.Done():
			return
		case <-a.demande:
			declencheur = "request"
		case <-time.After(attente):
			if a.maintenant().Sub(a.derniere()) < frequence {
				continue
			}
		}
		r := a.Analyser(ctx, declencheur)
		if r == nil {
			continue
		}
		_ = os.WriteFile(filepath.Join(a.Dossier, FichierDernier), []byte(strconv.FormatInt(a.maintenant().Unix(), 10)), 0o600)
		envoyer(map[string]any{"type": "security_report", "report": r})
	}
}

// ArgsConteneur : la commande `docker run` de Trivy. Jamais le socket Docker ; système de fichiers en lecture seule ;
// aucune capacité ; pas de nouveaux privilèges ; mémoire, processeur et processus bornés ; la source est montée en
// lecture seule. `reseau` : seulement pour télécharger la base de failles.
func ArgsConteneur(reseau bool, source, montage string, trivy ...string) []string {
	args := []string{"run", "--rm", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
		"--memory", "2g", "--cpus", "1", "--pids-limit", "256", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
		"-e", "TRIVY_CACHE_DIR=/cache", "-e", "TMPDIR=/cache", "-v", VolumeCache + ":/cache"}
	if !reseau {
		args = append(args, "--network", "none")
	}
	if source != "" {
		args = append(args, "-v", source+":"+montage+":ro")
	}
	args = append(args, ImageTrivy)
	return append(args, trivy...)
}

// optionsHorsLigne : la base est déjà dans le cache (étape « base » du début) ; aucune autre connexion.
var optionsHorsLigne = []string{"--quiet", "--format", "json", "--timeout", "14m", "--skip-db-update", "--skip-java-db-update", "--skip-check-update", "--offline-scan"}

// Analyser : une analyse complète (base de failles, images, code). nil si une analyse est déjà en cours.
func (a *Analyseur) Analyser(ctx context.Context, declencheur string) *Rapport {
	a.mu.Lock()
	if a.enCours {
		a.mu.Unlock()
		return nil
	}
	a.enCours = true
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		a.enCours = false
		a.mu.Unlock()
	}()
	debut := a.maintenant()
	r := &Rapport{At: debut.Unix(), Tool: "trivy", Version: VersionTrivy, Scanner: ImageTrivy, Trigger: declencheur, Targets: []*Cible{}}
	defer func() {
		r.DurationMS = a.maintenant().Sub(debut).Milliseconds()
		r.Resumer()
		r.Plafonner(MaxOctets)
	}()
	ctx, annuler := context.WithTimeout(ctx, DureeMax)
	defer annuler()
	a.dire("Analyse de sécurité : début (%s).\n", declencheur)

	// 1. Base de failles : seule étape avec le réseau.
	if _, msg, err := a.executer(ctx, ArgsConteneur(true, "", "", "image", "--download-db-only", "--no-progress", "--quiet")...); err != nil {
		r.Error = "base de failles indisponible : " + erreurDocker(err, msg)
		return r
	}
	if out, _, err := a.executer(ctx, ArgsConteneur(false, "", "", "version", "--format", "json")...); err == nil {
		var v struct {
			VulnerabilityDB struct {
				UpdatedAt string `json:"UpdatedAt"`
			} `json:"VulnerabilityDB"`
		}
		if json.Unmarshal(out, &v) == nil {
			r.DB = court(v.VulnerabilityDB.UpdatedAt, 40)
		}
	}

	// 2. Images des conteneurs en marche des services déclarés, lues maintenant : `docker image save` vers une
	// archive temporaire (dossier d'état, 0700, supprimée aussitôt), lue par Trivy montée en lecture seule.
	tmp, err := os.MkdirTemp(a.Dossier, "analyse-securite-")
	if err != nil {
		r.Error = "dossier temporaire : " + err.Error()
		return r
	}
	defer os.RemoveAll(tmp)
	_ = os.Chmod(tmp, 0o700)
	images, sansConteneur, err := a.enMarche(ctx)
	if err != nil {
		r.Error = "conteneurs illisibles : " + err.Error()
		return r
	}
	for _, s := range sansConteneur {
		// Pas de repli silencieux sur une image relevée plus tôt : ce qui ne tourne pas n'est pas analysé, et c'est dit.
		r.Targets = append(r.Targets, &Cible{Kind: "image", Name: s, Counts: map[string]int{},
			Error: "aucun conteneur en marche : rien à analyser pour ce service"})
	}
	for _, im := range regrouper(images) {
		c := &Cible{Kind: "image", Name: im.Service, Ref: im.Image, Counts: map[string]int{}}
		archive := filepath.Join(tmp, "image.tar")
		cctx, fin := context.WithTimeout(ctx, DureeCible)
		if _, msg, err := a.executer(cctx, "image", "save", "-o", archive, im.ImageID); err != nil {
			c.Error = "image illisible : " + erreurDocker(err, msg)
		} else {
			_ = os.Chmod(archive, 0o644) // lisible par Trivy (sans capacité) ; le dossier parent reste 0700
			out, msg, err := a.executer(cctx, ArgsConteneur(false, archive, "/scan/image.tar",
				append([]string{"image", "--input", "/scan/image.tar", "--scanners", "vuln,secret"}, optionsHorsLigne...)...)...)
			if err != nil {
				c.Error = "analyse en échec : " + erreurDocker(err, msg)
			} else if n, err := Normaliser("image", im.Service, im.Image, out); err != nil {
				c.Error = "rapport de Trivy illisible"
			} else {
				c = n
			}
		}
		fin()
		_ = os.Remove(archive)
		r.Targets = append(r.Targets, c)
		if ctx.Err() != nil {
			r.Error = "analyse interrompue (délai dépassé)"
			return r
		}
	}

	// 3. Code : le(s) dossier(s) des fichiers compose déclarés, montés en lecture seule. node_modules et .git sont
	// sautés (dépendances installées et historique : lourds, et les dépendances sont lues dans leurs fichiers de verrou).
	for _, d := range a.dossiersCode() {
		cctx, fin := context.WithTimeout(ctx, DureeCible)
		c := &Cible{Kind: "code", Name: filepath.Base(d), Ref: d, Counts: map[string]int{}}
		out, msg, err := a.executer(cctx, ArgsConteneur(false, d, "/scan",
			append([]string{"fs", "--scanners", "vuln,secret,misconfig", "--skip-dirs", "**/node_modules,**/.git", "/scan"}, optionsHorsLigne...)...)...)
		fin()
		if err != nil {
			c.Error = "analyse en échec : " + erreurDocker(err, msg)
		} else if n, err := Normaliser("code", filepath.Base(d), d, out); err != nil {
			c.Error = "rapport de Trivy illisible"
		} else {
			c = n
		}
		r.Targets = append(r.Targets, c)
		if ctx.Err() != nil {
			r.Error = "analyse interrompue (délai dépassé)"
			return r
		}
	}
	if len(r.Targets) == 0 {
		r.Error = "rien à analyser : aucune image en service ni fichier compose déclaré"
	}
	a.dire("Analyse de sécurité : %d cible(s) analysée(s).\n", len(r.Targets))
	return r
}

// regrouper : une entrée par image distincte (plusieurs services, ou plusieurs conteneurs d'un même service,
// peuvent partager une image) ; les services sont nommés une fois chacun.
func regrouper(images []Image) []Image {
	vues := map[string]int{}
	services := map[string]map[string]bool{}
	var l []Image
	for _, im := range images {
		if im.ImageID == "" {
			continue
		}
		if i, ok := vues[im.ImageID]; ok {
			if !services[im.ImageID][im.Service] {
				services[im.ImageID][im.Service] = true
				l[i].Service += ", " + im.Service
			}
			continue
		}
		vues[im.ImageID] = len(l)
		services[im.ImageID] = map[string]bool{im.Service: true}
		l = append(l, im)
	}
	return l
}

// conteneurInspecte : ce que `docker inspect` dit d'un conteneur (étiquettes en dictionnaire exact : les chemins des
// fichiers compose peuvent contenir des virgules, que la liste « a=b,c=d » de `docker ps` rendrait ambiguës).
type conteneurInspecte struct {
	Image  string `json:"Image"` // identifiant de l'image
	Config struct {
		Image  string            `json:"Image"` // nom de l'image
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	State struct {
		Running bool `json:"Running"`
	} `json:"State"`
}

// enMarche : les images des conteneurs EN MARCHE des services déclarés (compose : étiquettes Docker Compose et
// fichiers compose déclarés ; app : étiquettes kantama.projet/kantama.service), et les services déclarés sans aucun
// conteneur en marche. Lecture seule (`docker ps`, `docker inspect`).
func (a *Analyseur) enMarche(ctx context.Context) ([]Image, []string, error) {
	declares := map[string]bool{}
	var ordre []string
	for _, sv := range a.Manifeste.Services {
		if (sv.Kind == "compose" || sv.Kind == "app") && !declares[sv.Name] {
			declares[sv.Name] = true
			ordre = append(ordre, sv.Name)
		}
	}
	fichiers := map[string]bool{}
	for _, f := range a.fichiersCompose() {
		fichiers[normaliser(f)] = true
	}
	cctx, fin := context.WithTimeout(ctx, 30*time.Second)
	defer fin()
	out, msg, err := a.executer(cctx, "ps", "-q", "--no-trunc")
	if err != nil {
		return nil, nil, errors.New(erreurDocker(err, msg))
	}
	var images []Image
	trouves := map[string]bool{}
	if ids := strings.Fields(string(out)); len(ids) > 0 {
		out, msg, err = a.executer(cctx, append([]string{"inspect"}, ids...)...)
		var xs []conteneurInspecte
		if jerr := json.Unmarshal(out, &xs); jerr != nil {
			if err != nil {
				return nil, nil, errors.New(erreurDocker(err, msg))
			}
			return nil, nil, errors.New("docker inspect illisible")
		}
		for _, x := range xs {
			if !x.State.Running {
				continue
			}
			e := x.Config.Labels
			service := ""
			switch {
			case e["kantama.projet"] == a.Manifeste.Project.Name && e["kantama.service"] != "" && e["kantama.preview"] == "":
				service = e["kantama.service"]
			case e["com.docker.compose.service"] != "" && !strings.EqualFold(e["com.docker.compose.oneoff"], "true"):
				for _, f := range strings.Split(e["com.docker.compose.project.config_files"], ",") {
					if f != "" && fichiers[normaliser(f)] {
						service = e["com.docker.compose.service"]
					}
				}
			}
			if service == "" || !declares[service] {
				continue
			}
			trouves[service] = true
			images = append(images, Image{Service: service, Image: x.Config.Image, ImageID: x.Image})
		}
	}
	sort.SliceStable(images, func(i, j int) bool { return images[i].Service < images[j].Service })
	var sans []string
	for _, s := range ordre {
		if !trouves[s] {
			sans = append(sans, s)
		}
	}
	return images, sans, nil
}

// normaliser : un chemin de fichier compose comparable (séparateurs « / », sans « . » ni « .. »).
func normaliser(f string) string {
	return filepath.ToSlash(filepath.Clean(filepath.FromSlash(f)))
}

// fichiersCompose : les fichiers compose des services déclarés (absolus).
func (a *Analyseur) fichiersCompose() []string {
	var l []string
	for _, sv := range a.Manifeste.Services {
		for _, f := range sv.Compose {
			// Un chemin Linux (« /srv/… ») est absolu même quand l'agent tourne sous Windows (essais).
			if !filepath.IsAbs(f) && !strings.HasPrefix(f, "/") {
				f = filepath.Join(a.Base, f)
			}
			l = append(l, f)
		}
	}
	return l
}

// dossiersCode : les dossiers des fichiers compose des services déclarés (absolus, sans doublon).
func (a *Analyseur) dossiersCode() []string {
	vus := map[string]bool{}
	var l []string
	for _, f := range a.fichiersCompose() {
		d := filepath.Dir(f)
		if !vus[d] {
			vus[d] = true
			l = append(l, d)
		}
	}
	sort.Strings(l)
	return l
}

// erreurDocker : une cause lisible (docker absent, démon arrêté, délai), jamais une sortie brute illimitée.
func erreurDocker(err error, msg string) string {
	var ee *exec.Error
	switch {
	case errors.As(err, &ee), errors.Is(err, fs.ErrNotExist): // chemin absolu absent (Linux) : *fs.PathError
		return "docker introuvable sur ce serveur"
	case errors.Is(err, context.DeadlineExceeded):
		return "délai dépassé"
	case msg != "":
		return court(msg, 300)
	}
	return fmt.Sprint(err)
}
