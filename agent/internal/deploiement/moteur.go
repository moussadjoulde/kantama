package deploiement

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
)

// ImageProxy : kamal-proxy épinglé (décision D9).
const ImageProxy = "basecamp/kamal-proxy:v0.10.2"

const (
	Reseau          = "kantama"
	ConteneurProxy  = "kantama-proxy"
	volumeProxy     = "kantama-proxy-config"
	delaiSante      = 60 * time.Second
	delaiVidage     = 30 * time.Second
	commitsAffiches = 15
)

var reCommit = regexp.MustCompile(`^[0-9a-f]{40}$`)

// ErrRefus : demande impossible (service inconnu, commit hors branche, rien à quoi revenir…).
var ErrRefus = errors.New("déploiement refusé")

// Version : un conteneur mis en ligne.
type Version struct {
	Commit    string `json:"commit"`
	Image     string `json:"image"`     // étiquette kantama/<projet>-<service>:<sha12>
	ImageID   string `json:"image_id"`  // empreinte de l'image construite (sha256:…)
	Conteneur string `json:"conteneur"` // nom du conteneur
	Le        int64  `json:"at"`
	Ordre     string `json:"order_id,omitempty"`
}

// Emplacement : l'état d'un service dans un environnement.
type Emplacement struct {
	Actuel    *Version `json:"current"`
	Precedent *Version `json:"previous"`
}

// Commit : un commit déployable (affiché par la console).
type Commit struct {
	SHA    string `json:"sha"`
	Auteur string `json:"author"`
	Le     int64  `json:"at"`
	Sujet  string `json:"subject"`
}

// Etat : ce que l'agent annonce au central pour chaque service déployable.
type Etat struct {
	Env     string   `json:"env"`
	Service string   `json:"service"`
	Branche string   `json:"branch"`
	Hotes   []string `json:"hosts"`
	Port    int      `json:"port"`
	Emplacement
	Commits []Commit `json:"commits"`
	Erreur  string   `json:"error,omitempty"` // source injoignable, etc.
}

// Resultat d'une exécution réussie.
type Resultat struct {
	Commit    string `json:"commit"`
	Image     string `json:"image"`
	ImageID   string `json:"image_id"`
	Conteneur string `json:"conteneur"`
	// Prévisualisations (lot 3b).
	Branche  string `json:"branch,omitempty"`
	Hote     string `json:"host,omitempty"`
	Echeance int64  `json:"expires_at,omitempty"`
}

// Rapport reçoit le déroulé : une étape (« source », « build », « demarrage », « bascule »…) et une ligne.
type Rapport func(etape, ligne string)

// Moteur : un par agent (un projet).
type Moteur struct {
	Dossier      string // état de l'agent : sources Git et deploiements.json
	Manifeste    *manifeste.Manifeste
	Cmd          Commandeur
	PortHTTP     int    // ports publiés par kantama-proxy (80/443 en production)
	PortHTTPS    int    // 0 : pas de port HTTPS publié
	Proxy        string // nom du conteneur kamal-proxy (défaut kantama-proxy ; les tests en prennent un autre)
	ReseauDocker string // réseau Docker partagé avec le proxy (défaut kantama)
	Maintenant   func() time.Time
	// FichierVariables (lot 5) : fichier de variables que l'agent tient pour (env, service), "" s'il
	// n'existe pas ; passé en --env-file à chaque conteneur mis en ligne.
	FichierVariables func(env, service string) string

	mu      sync.Mutex
	verrous map[string]*sync.Mutex
	etats   map[string]*Emplacement
	charge  bool
	// Lot 3b : prévisualisations en ligne (previsualisations.json), clé env/service/slug.
	previsus map[string]*Previsu
	chargePv bool
}

func (m *Moteur) maintenant() time.Time {
	if m.Maintenant != nil {
		return m.Maintenant()
	}
	return time.Now()
}

func cle(env, service string) string { return env + "/" + service }

func (m *Moteur) verrou(k string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.verrous == nil {
		m.verrous = map[string]*sync.Mutex{}
	}
	if m.verrous[k] == nil {
		m.verrous[k] = &sync.Mutex{}
	}
	return m.verrous[k]
}

// ── État persistant ────────────────────────────────────────────────────────────

func (m *Moteur) fichierEtat() string { return filepath.Join(m.Dossier, "deploiements.json") }

func (m *Moteur) chargerEtats() error {
	if m.charge {
		return nil
	}
	m.etats = map[string]*Emplacement{}
	data, err := os.ReadFile(m.fichierEtat())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if len(data) > 0 {
		if err := json.Unmarshal(data, &m.etats); err != nil {
			return fmt.Errorf("deploiements.json illisible : %w", err)
		}
	}
	m.charge = true
	return nil
}

func (m *Moteur) emplacement(k string) (Emplacement, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.chargerEtats(); err != nil {
		return Emplacement{}, err
	}
	if e := m.etats[k]; e != nil {
		return *e, nil
	}
	return Emplacement{}, nil
}

func (m *Moteur) enregistrer(k string, e Emplacement) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.chargerEtats(); err != nil {
		return err
	}
	m.etats[k] = &e
	data, err := json.MarshalIndent(m.etats, "", "  ")
	if err != nil {
		return err
	}
	tmp := m.fichierEtat() + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, m.fichierEtat())
}

// ── Service et noms ────────────────────────────────────────────────────────────

func (m *Moteur) service(env, nom string) (*manifeste.Service, error) {
	s := m.Manifeste.ServiceNomme(nom)
	if s == nil || !s.Deployable() {
		return nil, fmt.Errorf("%w : %q n'est pas un service déployable", ErrRefus, nom)
	}
	ok := false
	for _, e := range m.Manifeste.Environments {
		ok = ok || e == env
	}
	if !ok {
		return nil, fmt.Errorf("%w : environnement %q inconnu", ErrRefus, env)
	}
	return s, nil
}

func (m *Moteur) nomProxy(env, service string) string {
	return m.Manifeste.Project.Name + "-" + env + "-" + service
}

func (m *Moteur) etiquette(service, commit string) string {
	return "kantama/" + m.Manifeste.Project.Name + "-" + service + ":" + commit[:12]
}

func (m *Moteur) sources(service string) string {
	return filepath.Join(m.Dossier, "sources", m.Manifeste.Project.Name+"-"+service+".git")
}

func suffixe() string {
	b := make([]byte, 3)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// ── Source Git ────────────────────────────────────────────────────────────────

// recuperer clone (miroir) ou met à jour le dépôt du service.
func (m *Moteur) recuperer(ctx context.Context, s *manifeste.Service, dire func(string)) error {
	dir := m.sources(s.Name)
	// Un seul git à la fois sur un miroir (déploiement, prévisualisation, inventaire en parallèle).
	v := m.verrou("git/" + s.Name)
	v.Lock()
	defer v.Unlock()
	if _, err := os.Stat(filepath.Join(dir, "HEAD")); err == nil {
		return m.Cmd.Lancer(ctx, dire, "git", "-C", dir, "fetch", "--prune", "--quiet", "origin")
	}
	if err := os.MkdirAll(filepath.Dir(dir), 0o700); err != nil {
		return err
	}
	return m.Cmd.Lancer(ctx, dire, "git", "clone", "--mirror", "--quiet", "--", s.Deploy.Repo, dir)
}

// verifierCommit : le commit existe et appartient à `branche` (la branche déclarée en production,
// la branche signée pour une prévisualisation).
func (m *Moteur) verifierCommit(ctx context.Context, s *manifeste.Service, commit, branche string) error {
	dir := m.sources(s.Name)
	if _, err := m.Cmd.Sortie(ctx, "git", "-C", dir, "cat-file", "-e", commit+"^{commit}"); err != nil {
		return fmt.Errorf("%w : commit %s introuvable dans %s", ErrRefus, commit[:12], s.Deploy.Repo)
	}
	if _, err := m.Cmd.Sortie(ctx, "git", "-C", dir, "merge-base", "--is-ancestor", commit, "refs/heads/"+branche); err != nil {
		return fmt.Errorf("%w : le commit %s n'appartient pas à la branche %s", ErrRefus, commit[:12], branche)
	}
	return nil
}

// extraire écrit l'arbre du commit dans `dest` (git archive, lu en Go : pas de tar externe).
func (m *Moteur) extraire(ctx context.Context, s *manifeste.Service, commit, dest string) error {
	archive, err := m.Cmd.Sortie(ctx, "git", "-C", m.sources(s.Name), "archive", "--format=tar", commit)
	if err != nil {
		return err
	}
	tr := tar.NewReader(bytes.NewReader(archive))
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		nom := path.Clean(h.Name)
		if nom == "." || path.IsAbs(nom) || nom == ".." || strings.HasPrefix(nom, "../") {
			continue
		}
		cible := filepath.Join(dest, filepath.FromSlash(nom))
		switch h.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(cible, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(cible), 0o755); err != nil {
				return err
			}
			f, err := os.OpenFile(cible, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(h.Mode)&0o755|0o600)
			if err != nil {
				return err
			}
			if _, err := io.Copy(f, tr); err != nil {
				f.Close()
				return err
			}
			if err := f.Close(); err != nil {
				return err
			}
		case tar.TypeSymlink:
			// Un lien qui sortirait de l'arbre est ignoré ; les autres sont recréés.
			if l := path.Clean(path.Join(path.Dir(nom), h.Linkname)); !path.IsAbs(h.Linkname) && l != ".." && !strings.HasPrefix(l, "../") {
				_ = os.MkdirAll(filepath.Dir(cible), 0o755)
				_ = os.Symlink(h.Linkname, cible)
			}
		}
	}
}

// Commits renvoie les derniers commits de la branche déclarée (dépôt déjà récupéré).
func (m *Moteur) commits(ctx context.Context, s *manifeste.Service) ([]Commit, error) {
	out, err := m.Cmd.Sortie(ctx, "git", "-C", m.sources(s.Name), "log", "-n", strconv.Itoa(commitsAffiches),
		"--format=%H%x1f%an%x1f%ct%x1f%s", "refs/heads/"+s.Deploy.Branch)
	if err != nil {
		return nil, err
	}
	liste := []Commit{}
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		p := strings.SplitN(l, "\x1f", 4)
		if len(p) != 4 || !reCommit.MatchString(p[0]) {
			continue
		}
		t, _ := strconv.ParseInt(p[2], 10, 64)
		liste = append(liste, Commit{SHA: p[0], Auteur: p[1], Le: t, Sujet: p[3]})
	}
	return liste, nil
}

// ── Proxy ─────────────────────────────────────────────────────────────────────

// assurerProxy crée le réseau et démarre kantama-proxy s'ils manquent.
func (m *Moteur) assurerProxy(ctx context.Context, dire func(string)) error {
	if _, err := m.Cmd.Sortie(ctx, "docker", "network", "inspect", m.reseau()); err != nil {
		dire("création du réseau Docker « " + m.reseau() + " »")
		if _, err := m.Cmd.Sortie(ctx, "docker", "network", "create", m.reseau()); err != nil {
			return err
		}
	}
	etat, err := m.Cmd.Sortie(ctx, "docker", "inspect", "--format", "{{.State.Running}}", m.proxy())
	switch {
	case err != nil:
		dire("démarrage de kamal-proxy (" + ImageProxy + ")")
		args := []string{"run", "--detach", "--name", m.proxy(), "--network", m.reseau(), "--restart", "unless-stopped",
			"--publish", fmt.Sprintf("%d:80", m.portHTTP())}
		if m.PortHTTPS > 0 {
			args = append(args, "--publish", fmt.Sprintf("%d:443", m.PortHTTPS))
		}
		args = append(args, "--volume", m.volume()+":/home/kamal-proxy/.config/kamal-proxy", ImageProxy)
		if _, err := m.Cmd.Sortie(ctx, "docker", args...); err != nil {
			return err
		}
	case strings.TrimSpace(string(etat)) != "true":
		dire("redémarrage de kamal-proxy")
		if _, err := m.Cmd.Sortie(ctx, "docker", "start", m.proxy()); err != nil {
			return err
		}
	}
	var derniere error
	for i := 0; i < 40; i++ {
		if _, derniere = m.Cmd.Sortie(ctx, "docker", "exec", m.proxy(), "kamal-proxy", "list"); derniere == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
	return fmt.Errorf("kamal-proxy ne répond pas : %w", derniere)
}

func (m *Moteur) proxy() string {
	if m.Proxy != "" {
		return m.Proxy
	}
	return ConteneurProxy
}

func (m *Moteur) reseau() string {
	if m.ReseauDocker != "" {
		return m.ReseauDocker
	}
	return Reseau
}

func (m *Moteur) volume() string {
	if m.Proxy != "" {
		return m.Proxy + "-config"
	}
	return volumeProxy
}

func (m *Moteur) portHTTP() int {
	if m.PortHTTP > 0 {
		return m.PortHTTP
	}
	return 80
}

// basculer : kamal-proxy n'envoie le trafic à la cible qu'une fois son contrôle de santé passé,
// puis vide les connexions de l'ancienne. En cas d'échec, l'ancienne cible reste en place.
func (m *Moteur) basculer(ctx context.Context, env string, s *manifeste.Service, conteneur string, dire func(string)) error {
	return m.basculerVers(ctx, m.nomProxy(env, s.Name), s.Deploy.Hosts[env], s, conteneur, dire)
}

// basculerVers : bascule du service kamal-proxy `nom` (production ou prévisualisation) vers `conteneur`.
func (m *Moteur) basculerVers(ctx context.Context, nom string, hotes []string, s *manifeste.Service, conteneur string, dire func(string)) error {
	d := s.Deploy
	args := []string{"exec", m.proxy(), "kamal-proxy", "deploy", nom,
		"--target", fmt.Sprintf("%s:%d", conteneur, d.Port),
		"--health-check-path", d.Health,
		"--deploy-timeout", delaiSante.String(), "--drain-timeout", delaiVidage.String()}
	for _, h := range hotes {
		args = append(args, "--host", h)
	}
	if d.TLS {
		args = append(args, "--tls")
	}
	return m.Cmd.Lancer(ctx, dire, "docker", args...)
}

// ── Déployer ──────────────────────────────────────────────────────────────────

// Deployer construit `commit` et le met en ligne pour (env, service).
func (m *Moteur) Deployer(ctx context.Context, env, service, commit, ordreID string, rapport Rapport) (Resultat, error) {
	if !reCommit.MatchString(commit) {
		return Resultat{}, fmt.Errorf("%w : commit %q (40 caractères hexadécimaux attendus)", ErrRefus, commit)
	}
	s, err := m.service(env, service)
	if err != nil {
		return Resultat{}, err
	}
	k := cle(env, service)
	v := m.verrou(k)
	if !v.TryLock() {
		return Resultat{}, fmt.Errorf("%w : un déploiement de %s est déjà en cours", ErrRefus, k)
	}
	defer v.Unlock()
	etape := func(nom string) func(string) {
		return func(l string) { rapport(nom, l) }
	}

	dire := etape("source")
	dire(fmt.Sprintf("récupération de %s (branche %s)", s.Deploy.Repo, s.Deploy.Branch))
	if err := m.recuperer(ctx, s, dire); err != nil {
		return Resultat{}, err
	}
	if err := m.verifierCommit(ctx, s, commit, s.Deploy.Branch); err != nil {
		return Resultat{}, err
	}
	dire(fmt.Sprintf("commit %s vérifié sur %s", commit[:12], s.Deploy.Branch))

	image := m.etiquette(service, commit)
	projet := m.Manifeste.Project.Name
	idImage, err := m.construire(ctx, s, commit, image,
		[]string{"kantama.projet=" + projet, "kantama.service=" + service, "kantama.commit=" + commit}, rapport)
	if err != nil {
		return Resultat{}, err
	}

	dire = etape("demarrage")
	dire("réseau, proxy et nouveau conteneur")
	if err := m.assurerProxy(ctx, dire); err != nil {
		return Resultat{}, err
	}
	conteneur := nomConteneurProd(projet, env, service, commit)
	if err := m.lancerConteneur(ctx, s, env, conteneur, image,
		[]string{"kantama.projet=" + projet, "kantama.env=" + env, "kantama.service=" + service, "kantama.commit=" + commit}); err != nil {
		return Resultat{}, err
	}
	dire("conteneur " + conteneur + " démarré")

	dire = etape("bascule")
	dire(fmt.Sprintf("contrôle de santé %s puis bascule du trafic", s.Deploy.Health))
	if err := m.basculer(ctx, env, s, conteneur, dire); err != nil {
		dire("échec : l'ancienne version continue de servir ; nouveau conteneur retiré")
		_, _ = m.Cmd.Sortie(context.WithoutCancel(ctx), "docker", "rm", "--force", conteneur)
		return Resultat{}, fmt.Errorf("bascule refusée : %w", err)
	}

	dire = etape("nettoyage")
	ancien, _ := m.emplacement(k)
	nouveau := &Version{Commit: commit, Image: image, ImageID: idImage, Conteneur: conteneur, Le: m.maintenant().Unix(), Ordre: ordreID}
	if p := ancien.Precedent; p != nil {
		dire("suppression de la version N-2 (" + p.Commit[:12] + ")")
		_, _ = m.Cmd.Sortie(ctx, "docker", "rm", "--force", p.Conteneur)
		if ancien.Actuel == nil || p.Image != ancien.Actuel.Image {
			if p.Image != image {
				_, _ = m.Cmd.Sortie(ctx, "docker", "image", "rm", p.Image)
			}
		}
	}
	if a := ancien.Actuel; a != nil {
		dire("arrêt de la version précédente (" + a.Commit[:12] + "), gardée pour le retour arrière")
		_, _ = m.Cmd.Sortie(ctx, "docker", "stop", a.Conteneur)
	}
	if err := m.enregistrer(k, Emplacement{Actuel: nouveau, Precedent: ancien.Actuel}); err != nil {
		return Resultat{}, err
	}
	dire(fmt.Sprintf("en ligne : %s (%s)", commit[:12], nouveau.ImageID))
	return Resultat{Commit: commit, Image: image, ImageID: nouveau.ImageID, Conteneur: conteneur}, nil
}

// Revenir rebascule sur la version précédente, sans reconstruire.
func (m *Moteur) Revenir(ctx context.Context, env, service, ordreID string, rapport Rapport) (Resultat, error) {
	s, err := m.service(env, service)
	if err != nil {
		return Resultat{}, err
	}
	k := cle(env, service)
	v := m.verrou(k)
	if !v.TryLock() {
		return Resultat{}, fmt.Errorf("%w : un déploiement de %s est déjà en cours", ErrRefus, k)
	}
	defer v.Unlock()
	e, err := m.emplacement(k)
	if err != nil {
		return Resultat{}, err
	}
	if e.Precedent == nil || e.Actuel == nil {
		return Resultat{}, fmt.Errorf("%w : aucune version précédente de %s en %s", ErrRefus, service, env)
	}
	p := e.Precedent
	dire := func(l string) { rapport("bascule", l) }
	if err := m.assurerProxy(ctx, dire); err != nil {
		return Resultat{}, err
	}
	dire("redémarrage de " + p.Conteneur + " (" + p.Commit[:12] + ")")
	if _, err := m.Cmd.Sortie(ctx, "docker", "start", p.Conteneur); err != nil {
		return Resultat{}, fmt.Errorf("la version précédente ne redémarre pas : %w", err)
	}
	if err := m.basculer(ctx, env, s, p.Conteneur, dire); err != nil {
		_, _ = m.Cmd.Sortie(context.WithoutCancel(ctx), "docker", "stop", p.Conteneur)
		return Resultat{}, fmt.Errorf("bascule refusée, la version actuelle continue de servir : %w", err)
	}
	dire("arrêt de " + e.Actuel.Commit[:12] + ", gardée pour revenir en avant")
	_, _ = m.Cmd.Sortie(ctx, "docker", "stop", e.Actuel.Conteneur)
	revenu := *p
	revenu.Le, revenu.Ordre = m.maintenant().Unix(), ordreID
	if err := m.enregistrer(k, Emplacement{Actuel: &revenu, Precedent: e.Actuel}); err != nil {
		return Resultat{}, err
	}
	dire("en ligne : " + p.Commit[:12])
	return Resultat{Commit: p.Commit, Image: p.Image, ImageID: p.ImageID, Conteneur: p.Conteneur}, nil
}

// ErrAucuneVersion : rien n'est en ligne pour (env, service) ; la prochaine mise en ligne lira les variables.
var ErrAucuneVersion = errors.New("aucune version en ligne")

// Relancer remet en ligne la version actuelle de (env, service) dans un NOUVEAU conteneur, même image et
// même commit, sans reconstruire : un conteneur ne relit pas ses variables en redémarrant, il faut le
// recréer (lot 5, après l'écriture du fichier de variables). Le trafic ne bascule qu'une fois le contrôle
// de santé passé ; en cas d'échec, l'ancien conteneur continue de servir. L'ancien conteneur est ensuite
// retiré ; la version N-1, arrêtée, garde les variables de sa propre mise en ligne.
func (m *Moteur) Relancer(ctx context.Context, env, service, ordreID string, rapport Rapport) (Resultat, error) {
	s, err := m.service(env, service)
	if err != nil {
		return Resultat{}, err
	}
	k := cle(env, service)
	v := m.verrou(k)
	if !v.TryLock() {
		return Resultat{}, fmt.Errorf("%w : un déploiement de %s est déjà en cours", ErrRefus, k)
	}
	defer v.Unlock()
	e, err := m.emplacement(k)
	if err != nil {
		return Resultat{}, err
	}
	if e.Actuel == nil {
		return Resultat{}, ErrAucuneVersion
	}
	a := e.Actuel
	dire := func(l string) { rapport("demarrage", l) }
	dire("nouveau conteneur de " + a.Commit[:12] + " (même image, nouvelles variables)")
	if err := m.assurerProxy(ctx, dire); err != nil {
		return Resultat{}, err
	}
	projet := m.Manifeste.Project.Name
	conteneur := nomConteneurProd(projet, env, service, a.Commit)
	if err := m.lancerConteneur(ctx, s, env, conteneur, a.Image,
		[]string{"kantama.projet=" + projet, "kantama.env=" + env, "kantama.service=" + service, "kantama.commit=" + a.Commit}); err != nil {
		return Resultat{}, err
	}
	dire = func(l string) { rapport("bascule", l) }
	dire(fmt.Sprintf("contrôle de santé %s puis bascule du trafic", s.Deploy.Health))
	if err := m.basculer(ctx, env, s, conteneur, dire); err != nil {
		dire("échec : l'ancien conteneur continue de servir ; nouveau conteneur retiré")
		_, _ = m.Cmd.Sortie(context.WithoutCancel(ctx), "docker", "rm", "--force", conteneur)
		return Resultat{}, fmt.Errorf("bascule refusée : %w", err)
	}
	dire = func(l string) { rapport("nettoyage", l) }
	dire("retrait de l'ancien conteneur " + a.Conteneur)
	_, _ = m.Cmd.Sortie(ctx, "docker", "rm", "--force", a.Conteneur)
	nouveau := *a
	nouveau.Conteneur, nouveau.Le, nouveau.Ordre = conteneur, m.maintenant().Unix(), ordreID
	if err := m.enregistrer(k, Emplacement{Actuel: &nouveau, Precedent: e.Precedent}); err != nil {
		return Resultat{}, err
	}
	dire(fmt.Sprintf("en ligne : %s, nouvelles variables lues", a.Commit[:12]))
	return Resultat{Commit: a.Commit, Image: a.Image, ImageID: a.ImageID, Conteneur: conteneur}, nil
}

// EnLigne : nom du conteneur qui sert `service` en `env` ("" si aucune version n'est en ligne).
// Les actions métier d'un service « app » s'exécutent dans ce conteneur (lot 4).
func (m *Moteur) EnLigne(env, service string) string {
	e, err := m.emplacement(cle(env, service))
	if err != nil || e.Actuel == nil {
		return ""
	}
	return e.Actuel.Conteneur
}

// Etats : l'état de chaque service déployable dans chaque environnement, avec les derniers
// commits de sa branche. `rafraichir` met d'abord les dépôts à jour (git fetch).
func (m *Moteur) Etats(ctx context.Context, rafraichir bool) []Etat {
	liste := []Etat{}
	if m.Manifeste == nil {
		return liste
	}
	for _, nom := range m.Manifeste.ServicesDeployables() {
		s := m.Manifeste.ServiceNomme(nom)
		var commits []Commit
		erreur := ""
		if rafraichir {
			if err := m.recuperer(ctx, s, nil); err != nil {
				erreur = err.Error()
			}
		}
		if erreur == "" {
			var err error
			if commits, err = m.commits(ctx, s); err != nil {
				erreur = "dépôt pas encore récupéré"
			}
		}
		if commits == nil {
			commits = []Commit{}
		}
		for _, env := range m.Manifeste.Environments {
			e, _ := m.emplacement(cle(env, nom))
			hotes := s.Deploy.Hosts[env]
			if hotes == nil {
				hotes = []string{}
			}
			liste = append(liste, Etat{Env: env, Service: nom, Branche: s.Deploy.Branch, Hotes: hotes, Port: s.Deploy.Port, Emplacement: e, Commits: commits, Erreur: erreur})
		}
	}
	return liste
}

// nomConteneurProd : kamal-proxy joint le conteneur par son nom (DNS du réseau Docker), qui doit
// tenir dans un label DNS (63 caractères). Projet, environnement et service complets restent dans
// les étiquettes du conteneur ; le nom n'est qu'une adresse.
func nomConteneurProd(projet, env, service, commit string) string {
	milieu := projet + "-" + env + "-" + service
	if len(milieu) > 35 { // 8 (« kantama- ») + 35 + 1 + 12 + 1 + 6 = 63
		milieu = strings.TrimRight(milieu[:35], "-_.")
	}
	return "kantama-" + milieu + "-" + commit[:12] + "-" + suffixe()
}
