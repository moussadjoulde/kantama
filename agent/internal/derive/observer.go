package derive

import (
	"archive/tar"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// observation : ce que l'agent voit maintenant.
type observation struct {
	sujets       map[string]*Sujet // sujets observés (conteneurs et fichiers)
	deploiements map[string]*Sujet // « app/env/service » → ce que le dernier ordre signé a mis en ligne
	images       []Image
	compose      map[string]*composeVu // « compose/<service> » → projet compose et son dossier (étiquettes Docker)
}

// Image : l'inventaire d'une image en service (lot K) ; rien n'est deviné : un champ inconnu reste vide.
type Image struct {
	Subject   string        `json:"subject"`
	Service   string        `json:"service,omitempty"`
	Env       string        `json:"env,omitempty"`
	Container string        `json:"container"`
	Image     string        `json:"image"`
	ImageID   string        `json:"image_id"`
	Digests   []string      `json:"digests"`
	Created   string        `json:"created,omitempty"`
	Platform  string        `json:"platform,omitempty"`
	OS        *SystemeBase  `json:"os"`
	Scan      *AnalyseImage `json:"scan,omitempty"`
}

// SystemeBase : /etc/os-release de l'image, lu sans réseau ni exécution (copie depuis le conteneur).
type SystemeBase struct {
	ID         string `json:"id,omitempty"`
	VersionID  string `json:"version_id,omitempty"`
	PrettyName string `json:"pretty_name,omitempty"`
}

type lignePS struct {
	ID     string `json:"ID"`
	Names  string `json:"Names"`
	Labels string `json:"Labels"`
}

type inspecte struct {
	ID           string `json:"Id"`
	Name         string `json:"Name"`
	Image        string `json:"Image"`
	RestartCount int    `json:"RestartCount"`
	State        struct {
		Status    string `json:"Status"`
		Running   bool   `json:"Running"`
		StartedAt string `json:"StartedAt"`
		ExitCode  int    `json:"ExitCode"`
	} `json:"State"`
	Config struct {
		Image  string            `json:"Image"`
		Env    []string          `json:"Env"`
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	HostConfig struct {
		RestartPolicy struct {
			Name string `json:"Name"`
		} `json:"RestartPolicy"`
	} `json:"HostConfig"`
}

type version struct {
	Commit    string `json:"commit"`
	Image     string `json:"image"`
	ImageID   string `json:"image_id"`
	Conteneur string `json:"conteneur"`
	Ordre     string `json:"order_id"`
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

// composeDeclares : chemins absolus des fichiers compose déclarés (chacun des fichiers empilés d'un service),
// et leur chemin relatif au dossier de kantama.yaml (la clé du sujet « compose-file/<chemin> »).
func (s *Surveillant) composeDeclares() map[string]string {
	f := map[string]string{}
	for _, sv := range s.Manifeste.Services {
		if sv.Kind != "compose" {
			continue
		}
		for _, abs := range sv.Compose.Absolus(s.Base) {
			rel, err := filepath.Rel(s.Base, abs)
			if err != nil {
				rel = filepath.Base(abs)
			}
			f[abs] = filepath.ToSlash(rel)
		}
	}
	return f
}

// lireDeploiements : ce que le moteur de déploiement a écrit après chaque ordre signé (deploiements.json).
func (s *Surveillant) lireDeploiements() (actuels map[string]*Sujet, connus map[string]bool, err error) {
	actuels, connus = map[string]*Sujet{}, map[string]bool{}
	data, err := os.ReadFile(filepath.Join(s.Dossier, "deploiements.json"))
	if errors.Is(err, os.ErrNotExist) {
		return actuels, connus, nil
	}
	if err != nil {
		return nil, nil, err
	}
	var etats map[string]*struct {
		Actuel    *version `json:"current"`
		Precedent *version `json:"previous"`
	}
	if err := json.Unmarshal(data, &etats); err != nil {
		return nil, nil, fmt.Errorf("deploiements.json illisible : %w", err)
	}
	for k, e := range etats {
		env, service, _ := strings.Cut(k, "/")
		if e == nil || s.Manifeste.ServiceNomme(service) == nil {
			continue
		}
		if p := e.Precedent; p != nil {
			connus[p.Conteneur] = true
		}
		if a := e.Actuel; a != nil {
			connus[a.Conteneur] = true
			actuels["app/"+k] = &Sujet{Kind: "app", Env: env, Service: service, Container: a.Conteneur, Image: a.Image, ImageID: a.ImageID, Commit: a.Commit, Order: a.Ordre}
		}
	}
	return actuels, connus, nil
}

// observer : un relevé complet (lecture seule : `docker ps`, `docker inspect`, `docker image inspect`, fichiers).
func (s *Surveillant) observer(ctx context.Context) (*observation, error) {
	o := &observation{sujets: map[string]*Sujet{}, compose: map[string]*composeVu{}}
	actuels, connus, err := s.lireDeploiements()
	if err != nil {
		return nil, err
	}
	o.deploiements = actuels
	parNom := map[string]string{}
	for k, d := range actuels {
		parNom[d.Container] = k
	}
	if s.Docker == nil {
		return nil, errors.New("Docker indisponible")
	}
	c, annuler := context.WithTimeout(ctx, 30*time.Second)
	defer annuler()
	sortie, erreur, err := s.Docker.Lancer(c, "ps", "-a", "--no-trunc", "--format", "{{json .}}")
	if err != nil {
		return nil, fmt.Errorf("docker ps : %v %s", err, strings.TrimSpace(string(erreur)))
	}
	composes := s.composeDeclares()
	projet := s.projet()
	cles := map[string]string{} // identifiant → sujet
	sc := bufio.NewScanner(bytes.NewReader(sortie))
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		var l lignePS
		if json.Unmarshal(sc.Bytes(), &l) != nil || l.ID == "" {
			continue
		}
		e := etiquettes(l.Labels)
		nom := strings.TrimPrefix(l.Names, "/")
		switch {
		case e["kantama.projet"] == projet && e["kantama.service"] != "":
			// Prévisualisations (lot 3b) : mises en ligne et retirées par l'agent lui-même, hors de la référence.
			if e["kantama.preview"] != "" {
				continue
			}
			if k, ok := parNom[nom]; ok {
				cles[l.ID] = k
			} else if !connus[nom] {
				cles[l.ID] = "container/" + nom
			}
		case e["com.docker.compose.service"] != "":
			if strings.EqualFold(e["com.docker.compose.oneoff"], "true") {
				continue // `docker compose run` : une commande ponctuelle, pas un service
			}
			declare := false
			for _, f := range strings.Split(e["com.docker.compose.project.config_files"], ",") {
				if f != "" && composes[filepath.Clean(f)] != "" {
					declare = true
				}
			}
			if !declare {
				continue
			}
			k := "compose/" + e["com.docker.compose.service"]
			if n := e["com.docker.compose.container-number"]; n != "" && n != "1" {
				k += "-" + n
			}
			cles[l.ID] = k
		}
	}
	if len(cles) > 0 {
		ids := make([]string, 0, len(cles))
		for id := range cles {
			ids = append(ids, id)
		}
		sort.Strings(ids)
		c, annuler := context.WithTimeout(ctx, 30*time.Second)
		defer annuler()
		sortie, erreur, err := s.Docker.Lancer(c, append([]string{"inspect"}, ids...)...)
		var l []inspecte
		if jerr := json.Unmarshal(sortie, &l); jerr != nil {
			return nil, fmt.Errorf("docker inspect : %v %s", err, strings.TrimSpace(string(erreur)))
		}
		for _, x := range l {
			k := cles[x.ID]
			if k == "" {
				continue
			}
			sj := &Sujet{Kind: "container", Container: strings.TrimPrefix(x.Name, "/"), ContainerID: x.ID, Image: x.Config.Image, ImageID: x.Image,
				StartedAt: x.State.StartedAt, Restarts: x.RestartCount, Running: x.State.Running || x.State.Status == "restarting",
				Policy: x.HostConfig.RestartPolicy.Name, Vars: s.empreintesEnv(x.Config.Env)}
			if d := actuels[k]; d != nil {
				sj.Kind, sj.Env, sj.Service = "app", d.Env, d.Service
			} else if sv := x.Config.Labels["com.docker.compose.service"]; sv != "" {
				sj.Service = sv
			} else {
				sj.Service, sj.Env = x.Config.Labels["kantama.service"], x.Config.Labels["kantama.env"]
			}
			o.sujets[k] = sj
			if wd := x.Config.Labels["com.docker.compose.project.working_dir"]; strings.HasPrefix(k, "compose/") && filepath.IsAbs(wd) {
				o.compose[k] = &composeVu{projet: borneTexte(x.Config.Labels["com.docker.compose.project"], 64), dossier: filepath.Clean(wd)}
			}
		}
	}
	for k, f := range s.observerFichiers().sujets {
		o.sujets[k] = f
	}
	o.images = s.inventaireImages(ctx, o)
	return o, nil
}

// observerFichiers : kantama.yaml, liste de confiance, politique, fichiers compose déclarés, fichiers de variables.
func (s *Surveillant) observerFichiers() *observation {
	o := &observation{sujets: map[string]*Sujet{}, deploiements: map[string]*Sujet{}}
	composes := s.composeDeclares()
	o.sujets["manifest"] = s.fichier(s.CheminManifeste, "kantama.yaml")
	o.sujets["policy"] = s.fichier(filepath.Join(s.Dossier, "politique.json"), "politique.json")
	o.sujets["trust"] = s.confiance(filepath.Join(s.Dossier, "confiance.json"))
	for abs, rel := range composes {
		o.sujets["compose-file/"+rel] = s.fichier(abs, rel)
	}
	if envs, err := os.ReadDir(filepath.Join(s.Dossier, "variables")); err == nil {
		for _, e := range envs {
			if !e.IsDir() {
				continue
			}
			fichiers, _ := os.ReadDir(filepath.Join(s.Dossier, "variables", e.Name()))
			for _, f := range fichiers {
				if f.IsDir() || !strings.HasSuffix(f.Name(), ".env") {
					continue
				}
				svc := strings.TrimSuffix(f.Name(), ".env")
				sj := s.fichier(filepath.Join(s.Dossier, "variables", e.Name(), f.Name()), "variables/"+e.Name()+"/"+f.Name())
				sj.Env, sj.Service = e.Name(), svc
				sj.Vars = s.variablesFichier(filepath.Join(s.Dossier, "variables", e.Name(), f.Name()))
				o.sujets["variables/"+e.Name()+"/"+svc] = sj
			}
		}
	}
	return o
}

func (s *Surveillant) fichier(chemin, nom string) *Sujet {
	data, err := os.ReadFile(chemin)
	if err != nil {
		return &Sujet{Kind: "file", File: nom, Absent: true}
	}
	h := sha256.Sum256(data)
	return &Sujet{Kind: "file", File: nom, SHA256: hex.EncodeToString(h[:])}
}

// confiance : la liste de confiance, résumée (identifiants tronqués à 16 caractères, membres et environnements).
func (s *Surveillant) confiance(chemin string) *Sujet {
	sj := s.fichier(chemin, "confiance.json")
	if sj.Absent {
		return sj
	}
	data, _ := os.ReadFile(chemin)
	var f struct {
		Keys []struct {
			ID     string `json:"id"`
			Member string `json:"member"`
		} `json:"keys"`
		Members []struct {
			ID   string   `json:"id"`
			Sign []string `json:"sign"`
		} `json:"members"`
	}
	if json.Unmarshal(data, &f) != nil {
		sj.Unreadable = true
		return sj
	}
	sj.Keys, sj.Members = []string{}, []string{}
	for _, k := range f.Keys {
		id := k.ID
		if len(id) > 16 {
			id = id[:16]
		}
		sj.Keys = append(sj.Keys, id)
	}
	for _, m := range f.Members {
		envs := append([]string(nil), m.Sign...)
		sort.Strings(envs)
		sj.Members = append(sj.Members, m.ID+":"+strings.Join(envs, ","))
	}
	sort.Strings(sj.Keys)
	sort.Strings(sj.Members)
	return sj
}

// variablesFichier : noms et empreintes salées d'un fichier de variables (NOM=valeur par ligne).
func (s *Surveillant) variablesFichier(chemin string) map[string]string {
	data, err := os.ReadFile(chemin)
	if err != nil {
		return map[string]string{}
	}
	var lignes []string
	for _, l := range strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n") {
		if l != "" && !strings.HasPrefix(l, "#") {
			lignes = append(lignes, l)
		}
	}
	return s.empreintesEnv(lignes)
}

// ── Images ──────────────────────────────────────────────────────────────────

type imageInspectee struct {
	ID           string   `json:"Id"`
	RepoTags     []string `json:"RepoTags"`
	RepoDigests  []string `json:"RepoDigests"`
	Created      string   `json:"Created"`
	Os           string   `json:"Os"`
	Architecture string   `json:"Architecture"`
}

var (
	cacheOS   = map[string]*SystemeBase{}
	cacheOSMu sync.Mutex
)

// inventaireImages : pour chaque conteneur observé, son image, son identifiant, ses empreintes de registre, sa date
// de construction et son système de base (s'il se lit sans réseau).
func (s *Surveillant) inventaireImages(ctx context.Context, o *observation) []Image {
	var l []Image
	ids := map[string]bool{}
	for k, sj := range o.sujets {
		if sj.Kind == "file" || sj.ImageID == "" {
			continue
		}
		l = append(l, Image{Subject: k, Service: sj.Service, Env: sj.Env, Container: sj.Container, Image: sj.Image, ImageID: sj.ImageID, Digests: []string{}})
		ids[sj.ImageID] = true
	}
	sort.Slice(l, func(i, j int) bool { return l[i].Subject < l[j].Subject })
	if len(ids) == 0 {
		return []Image{}
	}
	args := []string{"image", "inspect"}
	for id := range ids {
		args = append(args, id)
	}
	c, annuler := context.WithTimeout(ctx, 30*time.Second)
	defer annuler()
	sortie, _, _ := s.Docker.Lancer(c, args...)
	var details []imageInspectee
	_ = json.Unmarshal(sortie, &details)
	parID := map[string]imageInspectee{}
	for _, d := range details {
		parID[d.ID] = d
	}
	for i := range l {
		if d, ok := parID[l[i].ImageID]; ok {
			l[i].Created, l[i].Digests = d.Created, append([]string{}, d.RepoDigests...)
			if d.Os != "" {
				l[i].Platform = d.Os + "/" + d.Architecture
			}
		}
		if sj := o.sujets[l[i].Subject]; sj != nil {
			l[i].OS = s.systemeBase(ctx, sj.ContainerID, l[i].ImageID)
		}
	}
	return l
}

// systemeBase : /etc/os-release copié depuis le conteneur (`docker cp`, rien n'est exécuté dans le conteneur, aucun
// accès au réseau) ; mémorisé par image. nil si l'image n'en a pas (distroless, scratch…).
func (s *Surveillant) systemeBase(ctx context.Context, conteneur, image string) *SystemeBase {
	cacheOSMu.Lock()
	if r, ok := cacheOS[image]; ok {
		cacheOSMu.Unlock()
		return r
	}
	cacheOSMu.Unlock()
	var r *SystemeBase
	for _, chemin := range []string{"/etc/os-release", "/usr/lib/os-release"} {
		c, annuler := context.WithTimeout(ctx, 20*time.Second)
		sortie, _, err := s.Docker.Lancer(c, "cp", "-L", conteneur+":"+chemin, "-")
		annuler()
		if err != nil {
			continue
		}
		if r = lireOSRelease(sortie); r != nil {
			break
		}
	}
	cacheOSMu.Lock()
	cacheOS[image] = r
	cacheOSMu.Unlock()
	return r
}

// lireOSRelease : le premier fichier d'une archive tar (sortie de `docker cp … -`), au format os-release.
func lireOSRelease(archive []byte) *SystemeBase {
	tr := tar.NewReader(bytes.NewReader(archive))
	h, err := tr.Next()
	if err != nil || h.Typeflag != tar.TypeReg || h.Size > 64*1024 {
		return nil
	}
	data, err := io.ReadAll(io.LimitReader(tr, 64*1024))
	if err != nil {
		return nil
	}
	r := &SystemeBase{}
	for _, l := range strings.Split(string(data), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(l), "=")
		if !ok {
			continue
		}
		if u, err := strconv.Unquote(v); err == nil {
			v = u
		} else {
			v = strings.Trim(v, `"'`)
		}
		if len(v) > 120 {
			v = v[:120]
		}
		switch k {
		case "ID":
			r.ID = v
		case "VERSION_ID":
			r.VersionID = v
		case "PRETTY_NAME":
			r.PrettyName = v
		}
	}
	if r.ID == "" && r.PrettyName == "" {
		return nil
	}
	return r
}
