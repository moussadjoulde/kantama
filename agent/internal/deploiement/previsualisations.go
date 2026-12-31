package deploiement

// Prévisualisations par branche (lot 3b).
//
// Une prévisualisation est une copie de l'application construite depuis une autre branche que la
// production, servie sur sa propre adresse (gabarit deploy.previews.host, {branch} = slug DNS) par
// un service kamal-proxy distinct : « <projet>-<env>-<service>.preview.<slug> ». Elle ne touche
// jamais au service kamal-proxy, aux conteneurs ni aux images de la production. Elle a une échéance
// (ttl, repoussée à chaque nouvelle mise en ligne de la branche) : passé ce délai, l'agent la retire
// de lui-même et le signale. Au plus `max` en ligne à la fois par service.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

const branchesAffichees = 30

// Previsu : une prévisualisation en ligne.
type Previsu struct {
	Env     string `json:"env"`
	Service string `json:"service"`
	Branche string `json:"branch"`
	Slug    string `json:"slug"`
	Hote    string `json:"host"`
	Version
	Echeance int64 `json:"expires_at"`
}

// BrancheGit : une branche du dépôt et son dernier commit (inventaire).
type BrancheGit struct {
	Nom string `json:"name"`
	Commit
}

// EtatPrevisu : ce que l'agent annonce pour un service qui déclare des prévisualisations.
type EtatPrevisu struct {
	Env        string       `json:"env"`
	Service    string       `json:"service"`
	Production string       `json:"production_branch"`
	Gabarit    string       `json:"host"`
	Max        int          `json:"max"`
	TTL        int64        `json:"ttl"` // secondes
	TLS        bool         `json:"tls"`
	Branches   []BrancheGit `json:"branches"`
	EnLigne    []Previsu    `json:"online"`
	Erreur     string       `json:"error,omitempty"`
}

func clePv(env, service, slug string) string { return env + "/" + service + "/" + slug }

// nomProxyPrevisu : le « . » n'apparaît dans aucun nom de projet, d'environnement ou de service :
// aucun nom de prévisualisation ne peut coïncider avec celui d'une production.
func (m *Moteur) nomProxyPrevisu(env, service, slug string) string {
	return m.nomProxy(env, service) + ".preview." + slug
}

// nomConteneurPrevisu : le conteneur est joint par son nom (DNS du réseau Docker), qui doit donc
// tenir dans un label DNS (63 caractères) ; projet, service et branche complets sont dans ses étiquettes.
func (m *Moteur) nomConteneurPrevisu(slug, commit string) string {
	milieu := m.Manifeste.Project.Name + "-" + slug
	if len(milieu) > 36 {
		milieu = strings.TrimRight(milieu[:36], "-")
	}
	return "kantama-pv-" + milieu + "-" + commit[:7] + "-" + suffixe()
}

// ── État persistant ────────────────────────────────────────────────────────────

func (m *Moteur) fichierPrevisus() string { return filepath.Join(m.Dossier, "previsualisations.json") }

func (m *Moteur) chargerPrevisus() error {
	if m.chargePv {
		return nil
	}
	m.previsus = map[string]*Previsu{}
	data, err := os.ReadFile(m.fichierPrevisus())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if len(data) > 0 {
		if err := json.Unmarshal(data, &m.previsus); err != nil {
			return fmt.Errorf("previsualisations.json illisible : %w", err)
		}
	}
	m.chargePv = true
	return nil
}

// listePrevisus renvoie une copie des prévisualisations (filtre facultatif env/service), plus anciennes d'abord.
func (m *Moteur) listePrevisus(env, service string) ([]Previsu, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.chargerPrevisus(); err != nil {
		return nil, err
	}
	liste := []Previsu{}
	for _, p := range m.previsus {
		if (env == "" || p.Env == env) && (service == "" || p.Service == service) {
			liste = append(liste, *p)
		}
	}
	sort.Slice(liste, func(i, j int) bool {
		if liste[i].Le != liste[j].Le {
			return liste[i].Le < liste[j].Le
		}
		return liste[i].Slug < liste[j].Slug
	})
	return liste, nil
}

// ecrirePrevisu enregistre (ou retire si p est nil) une prévisualisation.
func (m *Moteur) ecrirePrevisu(k string, p *Previsu) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.chargerPrevisus(); err != nil {
		return err
	}
	if p == nil {
		delete(m.previsus, k)
	} else {
		m.previsus[k] = p
	}
	data, err := json.MarshalIndent(m.previsus, "", "  ")
	if err != nil {
		return err
	}
	tmp := m.fichierPrevisus() + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, m.fichierPrevisus())
}

// ── Vérifications ─────────────────────────────────────────────────────────────

// cible : service, slug et adresse d'une prévisualisation demandée, tout vérifié.
func (m *Moteur) cible(env, service, branche string, production bool) (*manifeste.Service, string, string, error) {
	s, err := m.service(env, service)
	if err != nil {
		return nil, "", "", err
	}
	pv := s.Deploy.Previews
	if pv == nil {
		return nil, "", "", fmt.Errorf("%w : %s ne déclare pas de prévisualisations", ErrRefus, service)
	}
	if env != pv.Environment {
		return nil, "", "", fmt.Errorf("%w : les prévisualisations de %s se signent en %s, pas en %s", ErrRefus, service, pv.Environment, env)
	}
	if err := manifeste.BrancheSure(branche); err != nil {
		return nil, "", "", fmt.Errorf("%w : %v", ErrRefus, err)
	}
	if production && branche == s.Deploy.Branch {
		return nil, "", "", fmt.Errorf("%w : %s est la branche de production", ErrRefus, branche)
	}
	slug := manifeste.SlugBranche(branche)
	if slug == "" {
		return nil, "", "", fmt.Errorf("%w : la branche %q ne donne aucune adresse", ErrRefus, branche)
	}
	hote := pv.Adresse(slug)
	if m.Manifeste.HoteReserve(hote) {
		return nil, "", "", fmt.Errorf("%w : l'adresse %s est déjà déclarée pour un service : elle ne peut pas servir de prévisualisation", ErrRefus, hote)
	}
	return s, slug, hote, nil
}

// ── Construire et lancer (communs à la production et aux prévisualisations) ──

// construire extrait `commit` et construit l'image `image` sur le serveur ; renvoie son empreinte.
func (m *Moteur) construire(ctx context.Context, s *manifeste.Service, commit, image string, etiquettes []string, rapport Rapport) (string, error) {
	tmp, err := os.MkdirTemp("", "kantama-build-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmp)
	if err := m.extraire(ctx, s, commit, tmp); err != nil {
		return "", fmt.Errorf("extraction du commit : %w", err)
	}
	dire := func(l string) { rapport("build", l) }
	contexte := filepath.Join(tmp, filepath.FromSlash(s.Deploy.Context))
	dire("docker build " + image)
	args := []string{"build", "--progress=plain", "--tag", image}
	for _, e := range etiquettes {
		args = append(args, "--label", e)
	}
	args = append(args, "--file", filepath.Join(contexte, filepath.FromSlash(s.Deploy.Dockerfile)), contexte)
	if err := m.Cmd.Lancer(ctx, dire, "docker", args...); err != nil {
		return "", err
	}
	id, err := m.Cmd.Sortie(ctx, "docker", "image", "inspect", "--format", "{{.Id}}", image)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(id)), nil
}

// lancerConteneur démarre `conteneur` (image `image`) sur le réseau du proxy. Variables : le fichier
// déclaré (deploy.env_file), puis celui que l'agent tient pour (env, service) (lot 5), qui l'emporte
// en cas de doublon (docker lit les --env-file dans l'ordre).
func (m *Moteur) lancerConteneur(ctx context.Context, s *manifeste.Service, env, conteneur, image string, etiquettes []string) error {
	args := []string{"run", "--detach", "--name", conteneur, "--network", m.reseau(), "--restart", "unless-stopped"}
	for _, e := range etiquettes {
		args = append(args, "--label", e)
	}
	if s.Deploy.EnvFile != "" {
		args = append(args, "--env-file", s.Deploy.EnvFile)
	}
	if m.FichierVariables != nil {
		if f := m.FichierVariables(env, s.Name); f != "" {
			args = append(args, "--env-file", f)
		}
	}
	args = append(args, image)
	_, err := m.Cmd.Sortie(ctx, "docker", args...)
	return err
}

// ── Prévisualiser ─────────────────────────────────────────────────────────────

// Previsualiser construit `commit` de `branche` et le met en ligne sur l'adresse de la branche.
// Une branche déjà en ligne est mise à jour (son échéance repart) ; une nouvelle branche au-delà
// de `max` est refusée.
func (m *Moteur) Previsualiser(ctx context.Context, env, service, branche, commit, ordreID string, rapport Rapport) (Resultat, error) {
	if !reCommit.MatchString(commit) {
		return Resultat{}, fmt.Errorf("%w : commit %q (40 caractères hexadécimaux attendus)", ErrRefus, commit)
	}
	s, slug, hote, err := m.cible(env, service, branche, true)
	if err != nil {
		return Resultat{}, err
	}
	pv := s.Deploy.Previews
	v := m.verrou("previsu/" + env + "/" + service)
	if !v.TryLock() {
		return Resultat{}, fmt.Errorf("%w : une prévisualisation de %s est déjà en cours de mise en ligne ou de retrait", ErrRefus, service)
	}
	defer v.Unlock()
	existantes, err := m.listePrevisus(env, service)
	if err != nil {
		return Resultat{}, err
	}
	var ancienne *Previsu
	for i := range existantes {
		if existantes[i].Slug == slug {
			ancienne = &existantes[i]
		}
	}
	if ancienne != nil && ancienne.Branche != branche {
		return Resultat{}, fmt.Errorf("%w : l'adresse %s sert déjà la branche %s ; retirez-la d'abord", ErrRefus, hote, ancienne.Branche)
	}
	if ancienne == nil && len(existantes) >= pv.Max {
		return Resultat{}, fmt.Errorf("%w : limite de %d prévisualisation(s) en ligne atteinte pour %s ; retirez-en une", ErrRefus, pv.Max, service)
	}

	dire := func(l string) { rapport("source", l) }
	dire(fmt.Sprintf("récupération de %s (branche %s)", s.Deploy.Repo, branche))
	if err := m.recuperer(ctx, s, dire); err != nil {
		return Resultat{}, err
	}
	if err := m.verifierCommit(ctx, s, commit, branche); err != nil {
		return Resultat{}, err
	}
	dire(fmt.Sprintf("commit %s vérifié sur %s", commit[:12], branche))

	projet := m.Manifeste.Project.Name
	image := "kantama/" + projet + "-" + service + ":pv-" + slug + "-" + commit[:12]
	etiquettes := []string{"kantama.projet=" + projet, "kantama.env=" + env, "kantama.service=" + service, "kantama.commit=" + commit, "kantama.preview=" + slug}
	idImage, err := m.construire(ctx, s, commit, image, etiquettes, rapport)
	if err != nil {
		return Resultat{}, err
	}

	dire = func(l string) { rapport("demarrage", l) }
	dire("réseau, proxy et conteneur de la prévisualisation")
	if err := m.assurerProxy(ctx, dire); err != nil {
		return Resultat{}, err
	}
	conteneur := m.nomConteneurPrevisu(slug, commit)
	if err := m.lancerConteneur(ctx, s, env, conteneur, image, etiquettes); err != nil {
		return Resultat{}, err
	}
	dire("conteneur " + conteneur + " démarré")

	dire = func(l string) { rapport("bascule", l) }
	dire(fmt.Sprintf("contrôle de santé %s puis mise en ligne sur %s (la production n'est pas touchée)", s.Deploy.Health, hote))
	if err := m.basculerVers(ctx, m.nomProxyPrevisu(env, service, slug), []string{hote}, s, conteneur, dire); err != nil {
		dire("échec : nouveau conteneur retiré" + map[bool]string{true: " ; la version précédente de la branche continue de servir", false: ""}[ancienne != nil])
		fond := context.WithoutCancel(ctx)
		_, _ = m.Cmd.Sortie(fond, "docker", "rm", "--force", conteneur)
		if ancienne == nil || ancienne.Image != image {
			_, _ = m.Cmd.Sortie(fond, "docker", "image", "rm", image)
		}
		return Resultat{}, fmt.Errorf("mise en ligne refusée : %w", err)
	}

	dire = func(l string) { rapport("nettoyage", l) }
	if ancienne != nil {
		dire("retrait de la version précédente de la branche (" + ancienne.Commit[:12] + ")")
		_, _ = m.Cmd.Sortie(ctx, "docker", "rm", "--force", ancienne.Conteneur)
		if ancienne.Image != image {
			_, _ = m.Cmd.Sortie(ctx, "docker", "image", "rm", ancienne.Image)
		}
	}
	maintenant := m.maintenant()
	p := &Previsu{Env: env, Service: service, Branche: branche, Slug: slug, Hote: hote, Echeance: maintenant.Add(pv.Duree()).Unix(),
		Version: Version{Commit: commit, Image: image, ImageID: idImage, Conteneur: conteneur, Le: maintenant.Unix(), Ordre: ordreID}}
	if err := m.ecrirePrevisu(clePv(env, service, slug), p); err != nil {
		return Resultat{}, err
	}
	dire(fmt.Sprintf("en ligne : %s sur %s, jusqu'au %s", commit[:12], hote, time.Unix(p.Echeance, 0).UTC().Format("2006-01-02 15:04 UTC")))
	return Resultat{Commit: commit, Image: image, ImageID: idImage, Conteneur: conteneur, Branche: branche, Hote: hote, Echeance: p.Echeance}, nil
}

// RetirerPrevisu retire la prévisualisation de `branche` : service kamal-proxy, conteneur, image.
func (m *Moteur) RetirerPrevisu(ctx context.Context, env, service, branche, ordreID string, rapport Rapport) (Resultat, error) {
	_, slug, _, err := m.cible(env, service, branche, false)
	if err != nil {
		return Resultat{}, err
	}
	v := m.verrou("previsu/" + env + "/" + service)
	if !v.TryLock() {
		return Resultat{}, fmt.Errorf("%w : une prévisualisation de %s est déjà en cours de mise en ligne ou de retrait", ErrRefus, service)
	}
	defer v.Unlock()
	existantes, err := m.listePrevisus(env, service)
	if err != nil {
		return Resultat{}, err
	}
	var p *Previsu
	for i := range existantes {
		if existantes[i].Slug == slug && existantes[i].Branche == branche {
			p = &existantes[i]
		}
	}
	if p == nil {
		return Resultat{}, fmt.Errorf("%w : aucune prévisualisation de la branche %s en ligne", ErrRefus, branche)
	}
	dire := func(l string) { rapport("retrait", l) }
	if err := m.retirer(ctx, *p, dire); err != nil {
		return Resultat{}, err
	}
	return Resultat{Commit: p.Commit, Image: p.Image, ImageID: p.ImageID, Conteneur: p.Conteneur, Branche: p.Branche, Hote: p.Hote}, nil
}

// retirer : d'abord l'adresse (kamal-proxy), puis le conteneur et l'image. Si le proxy refuse le
// retrait pour une autre raison qu'un service déjà absent, rien d'autre n'est touché.
func (m *Moteur) retirer(ctx context.Context, p Previsu, dire func(string)) error {
	if dire == nil {
		dire = func(string) {}
	}
	nom := m.nomProxyPrevisu(p.Env, p.Service, p.Slug)
	dire("retrait de l'adresse " + p.Hote + " (kamal-proxy " + nom + ")")
	if _, err := m.Cmd.Sortie(ctx, "docker", "exec", m.proxy(), "kamal-proxy", "remove", nom); err != nil && !strings.Contains(strings.ToLower(err.Error()), "not found") {
		return fmt.Errorf("kamal-proxy n'a pas retiré %s : %w", p.Hote, err)
	}
	dire("suppression du conteneur " + p.Conteneur)
	_, _ = m.Cmd.Sortie(ctx, "docker", "rm", "--force", p.Conteneur)
	_, _ = m.Cmd.Sortie(ctx, "docker", "image", "rm", p.Image)
	if err := m.ecrirePrevisu(clePv(p.Env, p.Service, p.Slug), nil); err != nil {
		return err
	}
	dire(fmt.Sprintf("prévisualisation de %s retirée ; la production n'a pas été touchée", p.Branche))
	return nil
}

// Expirer retire les prévisualisations échues et appelle `signaler` pour chacune. Une prévisualisation
// en cours de mise en ligne ou de retrait est laissée pour le passage suivant.
func (m *Moteur) Expirer(ctx context.Context, signaler func(Previsu)) []error {
	toutes, err := m.listePrevisus("", "")
	if err != nil {
		return []error{err}
	}
	var erreurs []error
	for _, p := range toutes {
		if p.Echeance > m.maintenant().Unix() {
			continue
		}
		v := m.verrou("previsu/" + p.Env + "/" + p.Service)
		if !v.TryLock() {
			continue
		}
		// Relue sous le verrou : elle a pu être remise en ligne (nouvelle échéance) entre-temps.
		actuelles, _ := m.listePrevisus(p.Env, p.Service)
		var cur *Previsu
		for i := range actuelles {
			if actuelles[i].Slug == p.Slug {
				cur = &actuelles[i]
			}
		}
		if cur != nil && cur.Echeance <= m.maintenant().Unix() {
			if err := m.retirer(ctx, *cur, nil); err != nil {
				erreurs = append(erreurs, err)
			} else if signaler != nil {
				signaler(*cur)
			}
		}
		v.Unlock()
	}
	return erreurs
}

// branches : branches du dépôt (dépôt déjà récupéré), dernier commit d'abord, sauf la production
// et les noms qu'un ordre ne pourrait pas porter.
func (m *Moteur) branches(ctx context.Context, s *manifeste.Service) ([]BrancheGit, error) {
	out, err := m.Cmd.Sortie(ctx, "git", "-C", m.sources(s.Name), "for-each-ref", "--sort=-committerdate",
		"--format=%(refname)%1f%(objectname)%1f%(authorname)%1f%(committerdate:unix)%1f%(subject)", "refs/heads/")
	if err != nil {
		return nil, err
	}
	liste := []BrancheGit{}
	for _, l := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		p := strings.SplitN(l, "\x1f", 5)
		if len(p) != 5 || !reCommit.MatchString(p[1]) {
			continue
		}
		nom := strings.TrimPrefix(p[0], "refs/heads/")
		if nom == s.Deploy.Branch || manifeste.BrancheSure(nom) != nil || manifeste.SlugBranche(nom) == "" {
			continue
		}
		t, _ := strconv.ParseInt(p[3], 10, 64)
		liste = append(liste, BrancheGit{Nom: nom, Commit: Commit{SHA: p[1], Auteur: p[2], Le: t, Sujet: p[4]}})
		if len(liste) == branchesAffichees {
			break
		}
	}
	return liste, nil
}

// Previsualisations : pour chaque service qui en déclare, branches disponibles et prévisualisations
// en ligne. Lit le miroir tel quel : c'est Etats(rafraichir) qui le met à jour.
func (m *Moteur) Previsualisations(ctx context.Context) []EtatPrevisu {
	liste := []EtatPrevisu{}
	if m.Manifeste == nil {
		return liste
	}
	for _, nom := range m.Manifeste.ServicesPrevisualisables() {
		s := m.Manifeste.ServiceNomme(nom)
		pv := s.Deploy.Previews
		e := EtatPrevisu{Env: pv.Environment, Service: nom, Production: s.Deploy.Branch, Gabarit: pv.Host, Max: pv.Max,
			TTL: int64(pv.Duree() / time.Second), TLS: s.Deploy.TLS, Branches: []BrancheGit{}, EnLigne: []Previsu{}}
		if b, err := m.branches(ctx, s); err != nil {
			e.Erreur = "dépôt pas encore récupéré"
		} else {
			e.Branches = b
		}
		if l, err := m.listePrevisus(pv.Environment, nom); err != nil {
			e.Erreur = err.Error()
		} else {
			e.EnLigne = l
		}
		liste = append(liste, e)
	}
	return liste
}
