package secrets

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
)

// Le magasin tient, sur le serveur, les fichiers de variables que l'agent écrit :
//
//	<dossier>/variables/<environnement>/<service>.env    (0600, dossier 0700)
//	<dossier>/variables.json                             (révisions et versions, SANS aucune valeur)
//
// Un service « app » reçoit ce fichier en --env-file à chaque mise en ligne ; un service « compose »
// doit le référencer lui-même (env_file, format raw : docs/protocole-central-agent.md §10).

// FichierEtat : révisions et versions des variables (aucune valeur).
const FichierEtat = "variables.json"

// MasqueMin : une valeur connue de l'agent est masquée dans toute sortie à partir de ce nombre de
// caractères ; plus courte, elle masquerait des mots ordinaires de la sortie (décision D35).
const MasqueMin = 6

// Version d'une variable : rien de secret.
type Version struct {
	Version int    `json:"version"`
	At      int64  `json:"at"`
	OrderID string `json:"order_id"`
}

// EtatService : révision du fichier d'un service dans un environnement, versions de ses variables.
type EtatService struct {
	Revision  int                `json:"revision"`
	Variables map[string]Version `json:"variables"`
}

// Magasin : un par agent (un projet).
type Magasin struct {
	Dossier    string
	Manifeste  *manifeste.Manifeste
	Base       string // dossier de kantama.yaml (chemins compose relatifs)
	Maintenant func() time.Time
	// Externes : noms des variables qu'un service compose reçoit déjà hors Kantama (nil : non lus).
	Externes LecteurExternes

	mu         sync.Mutex
	ext        map[string]*externes
	extEnCours bool
	etats      map[string]*EtatService
	charge     bool
	valeurs    map[string]map[string]string // env/service → nom → valeur (relu des fichiers, pour masquer)
}

func cle(env, service string) string { return env + "/" + service }

func (m *Magasin) maintenant() time.Time {
	if m.Maintenant != nil {
		return m.Maintenant()
	}
	return time.Now()
}

// Fichier : chemin du fichier de variables de (env, service), qu'il existe ou non.
func (m *Magasin) Fichier(env, service string) string {
	return filepath.Join(m.Dossier, "variables", env, service+".env")
}

// FichierExistant : le chemin s'il existe ("" sinon). Le moteur de déploiement l'ajoute en --env-file.
func (m *Magasin) FichierExistant(env, service string) string {
	f := m.Fichier(env, service)
	if st, err := os.Stat(f); err == nil && !st.IsDir() {
		return f
	}
	return ""
}

func (m *Magasin) charger() error {
	if m.charge {
		return nil
	}
	m.etats = map[string]*EtatService{}
	data, err := os.ReadFile(filepath.Join(m.Dossier, FichierEtat))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if len(data) > 0 {
		if err := json.Unmarshal(data, &m.etats); err != nil {
			return fmt.Errorf("%s illisible : %w", FichierEtat, err)
		}
	}
	m.valeurs = map[string]map[string]string{}
	for k := range m.etats {
		env, service, _ := strings.Cut(k, "/")
		v, err := lireFichier(m.Fichier(env, service))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		m.valeurs[k] = v
	}
	m.charge = true
	return nil
}

// Revision : révision actuelle du fichier de (env, service) ; 0 tant qu'aucun lot n'a été appliqué.
func (m *Magasin) Revision(env, service string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.charger(); err != nil {
		return 0, err
	}
	if e := m.etats[cle(env, service)]; e != nil {
		return e.Revision, nil
	}
	return 0, nil
}

// Bilan d'une application : il entre dans le résultat signé (aucune valeur).
type Bilan struct {
	Fichier  string
	Revision int
	Ecrites  []string
	Retirees []string
}

// Appliquer écrit le fichier de (env, service) : valeurs actuelles, plus les ajouts et remplacements,
// moins les suppressions. Écriture atomique (fichier temporaire 0600 puis renommage) ; la révision
// est revérifiée sous verrou.
func (m *Magasin) Appliquer(p *Prepare, ordreID string) (Bilan, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.charger(); err != nil {
		return Bilan{}, err
	}
	k := cle(p.Env, p.Service)
	etat := m.etats[k]
	if etat == nil {
		etat = &EtatService{Variables: map[string]Version{}}
	}
	if etat.Revision != p.Base {
		return Bilan{}, fmt.Errorf("%w : les variables ont changé depuis sa préparation", ErrLot)
	}
	f := m.Fichier(p.Env, p.Service)
	actuelles, err := lireFichier(f)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return Bilan{}, err
	}
	nouvelles := map[string]string{}
	for n, v := range actuelles {
		nouvelles[n] = v
	}
	for n, v := range p.Valeurs {
		nouvelles[n] = v
	}
	for _, n := range p.Retraits {
		delete(nouvelles, n)
	}
	if err := ecrireFichier(f, nouvelles); err != nil {
		return Bilan{}, err
	}
	at := m.maintenant().Unix()
	versions := map[string]Version{}
	for n, v := range etat.Variables {
		versions[n] = v
	}
	for n := range p.Valeurs {
		versions[n] = Version{Version: versions[n].Version + 1, At: at, OrderID: ordreID}
	}
	for _, n := range p.Retraits {
		delete(versions, n)
	}
	m.etats[k] = &EtatService{Revision: etat.Revision + 1, Variables: versions}
	m.valeurs[k] = nouvelles
	if err := m.enregistrer(); err != nil {
		return Bilan{}, err
	}
	// Surcouche compose : la nouvelle valeur l'emporte sur le compose du développeur dès la recréation du service.
	if err := m.ecrireSurcouches(); err != nil {
		return Bilan{}, fmt.Errorf("variables écrites (révision %d), mais la surcouche compose n'a pas pu l'être : %w", etat.Revision+1, err)
	}
	return Bilan{Fichier: f, Revision: etat.Revision + 1, Ecrites: p.Noms(), Retirees: p.Retraits}, nil
}

func (m *Magasin) enregistrer() error {
	data, err := json.MarshalIndent(m.etats, "", "  ")
	if err != nil {
		return err
	}
	chemin := filepath.Join(m.Dossier, FichierEtat)
	tmp := chemin + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, chemin)
}

// Valeurs : toutes les valeurs connues de l'agent d'au moins MasqueMin caractères, les plus longues
// d'abord (une valeur qui en contient une autre est masquée en entier).
func (m *Magasin) Valeurs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.charger() != nil {
		return nil
	}
	vus := map[string]bool{}
	var l []string
	for _, vs := range m.valeurs {
		for _, v := range vs {
			if len([]rune(v)) >= MasqueMin && !vus[v] {
				vus[v] = true
				l = append(l, v)
			}
		}
	}
	sort.Slice(l, func(i, j int) bool { return len(l[i]) > len(l[j]) || (len(l[i]) == len(l[j]) && l[i] < l[j]) })
	return l
}

// ── Fichier de variables ─────────────────────────────────────────────────────

const entete = "# Variables gérées par Kantama (core.secrets.apply). Ne pas modifier à la main : le prochain lot réécrit ce fichier.\n"

// ecrireFichier : une ligne NOM=valeur par variable, triées, sans guillemets ni interprétation
// (docker --env-file les lit telles quelles ; compose doit déclarer « format: raw »).
func ecrireFichier(chemin string, vars map[string]string) error {
	if err := os.MkdirAll(filepath.Dir(chemin), 0o700); err != nil {
		return err
	}
	_ = os.Chmod(filepath.Dir(chemin), 0o700)
	noms := make([]string, 0, len(vars))
	for n := range vars {
		noms = append(noms, n)
	}
	sort.Strings(noms)
	var b bytes.Buffer
	b.WriteString(entete)
	for _, n := range noms {
		b.WriteString(n + "=" + vars[n] + "\n")
	}
	tmp := chemin + ".tmp"
	_ = os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(b.Bytes()); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, chemin)
}

func lireFichier(chemin string) (map[string]string, error) {
	data, err := os.ReadFile(chemin)
	if err != nil {
		return map[string]string{}, err
	}
	vars := map[string]string{}
	sc := bufio.NewScanner(bytes.NewReader(data))
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		l := sc.Text()
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		if n, v, ok := strings.Cut(l, "="); ok {
			vars[n] = v
		}
	}
	return vars, sc.Err()
}

// ── Inventaire ───────────────────────────────────────────────────────────────

// Inventaire : ce que l'agent annonce au central pour chaque service et chaque environnement
// (noms, versions, révision, chemin du fichier) — jamais une valeur.
type Inventaire struct {
	Env        string      `json:"env"`
	Service    string      `json:"service"`
	Kind       string      `json:"kind"`
	File       string      `json:"file"`
	Revision   int         `json:"revision"`
	Variables  []VarInvent `json:"variables"`
	Referenced *bool       `json:"referenced,omitempty"` // compose : le fichier compose cite-t-il ce fichier ?
	// Lot 6 : un connecteur (kind « connector ») est une cible de variables : son jeton y vit, dans son
	// seul environnement ; Provider et Token (NOM de la variable attendue) l'accompagnent.
	Provider string `json:"provider,omitempty"`
	Token    string `json:"token,omitempty"`
	// External (kind « compose ») : NOMS des variables que le service reçoit déjà hors Kantama (environment:,
	// env_file:, .env.prod), sans leurs valeurs ; ExternalError dit pourquoi la liste manque, ExternalAt quand elle a été lue.
	External      []string `json:"external,omitempty"`
	ExternalError string   `json:"external_error,omitempty"`
	ExternalAt    int64    `json:"external_at,omitempty"`
	// Overlay (kind « compose ») : chemin de la surcouche compose de l'environnement (annoncé même absente : il dit
	// que l'agent l'applique ; le fichier existe dès qu'un service y a une variable Kantama) ; Overridden : noms gérés par Kantama que le compose définit aussi — la valeur Kantama
	// les remplace. Un agent qui annonce ces champs n'a plus besoin que le compose cite le fichier (Referenced).
	Overlay    string   `json:"overlay,omitempty"`
	Overridden []string `json:"overridden,omitempty"`
}

// VarInvent : une variable annoncée (nom et version).
type VarInvent struct {
	Name    string `json:"name"`
	Version int    `json:"version"`
	At      int64  `json:"at"`
	OrderID string `json:"order_id"`
}

// Inventorier liste chaque service du manifeste dans chaque environnement.
func (m *Magasin) Inventorier() []Inventaire {
	m.mu.Lock()
	defer m.mu.Unlock()
	liste := []Inventaire{}
	if m.charger() != nil || m.Manifeste == nil {
		return liste
	}
	var aRelire []manifeste.Service
	for _, s := range m.Manifeste.Services {
		var compose string
		var ext *externes
		if s.Kind == "compose" {
			compose, _ = m.composeTexte(&s)
			if m.Externes != nil {
				var vieux bool
				ext, vieux = m.externesDe(s.Name)
				if vieux {
					aRelire = append(aRelire, s)
				}
			}
		}
		for _, env := range m.Manifeste.Environments {
			i := Inventaire{Env: env, Service: s.Name, Kind: s.Kind, File: m.Fichier(env, s.Name), Variables: []VarInvent{}}
			if e := m.etats[cle(env, s.Name)]; e != nil {
				i.Revision = e.Revision
				for n, v := range e.Variables {
					i.Variables = append(i.Variables, VarInvent{Name: n, Version: v.Version, At: v.At, OrderID: v.OrderID})
				}
				sort.Slice(i.Variables, func(a, b int) bool { return i.Variables[a].Name < i.Variables[b].Name })
			}
			if s.Kind == "compose" {
				ref := Reference(compose, i.File)
				i.Referenced = &ref
				if ext != nil {
					i.External, i.ExternalError, i.ExternalAt = sansGeres(ext.noms, i.Variables), ext.erreur, ext.at.Unix()
					i.Overridden = remplacees(ext.noms, i.Variables)
				}
				i.Overlay = manifeste.CheminSurcouche(m.Dossier, env)
			}
			liste = append(liste, i)
		}
	}
	for _, c := range m.Manifeste.Connectors {
		i := Inventaire{Env: c.Env, Service: c.Name, Kind: "connector", File: m.Fichier(c.Env, c.Name), Variables: []VarInvent{}, Provider: c.Provider, Token: c.Token}
		if e := m.etats[cle(c.Env, c.Name)]; e != nil {
			i.Revision = e.Revision
			for n, v := range e.Variables {
				i.Variables = append(i.Variables, VarInvent{Name: n, Version: v.Version, At: v.At, OrderID: v.OrderID})
			}
			sort.Slice(i.Variables, func(a, b int) bool { return i.Variables[a].Name < i.Variables[b].Name })
		}
		liste = append(liste, i)
	}
	// Lot N2 : le jeton d'une source de suivi (GlitchTip, Umami…) vit dans son environnement, jamais passé à un conteneur.
	for _, o := range m.Manifeste.Observability {
		if o.Token == "" {
			continue
		}
		i := Inventaire{Env: o.Env, Service: o.Name, Kind: manifeste.KindSuivi, File: m.Fichier(o.Env, o.Name), Variables: []VarInvent{}, Provider: o.Kind, Token: o.Token}
		if e := m.etats[cle(o.Env, o.Name)]; e != nil {
			i.Revision = e.Revision
			for n, v := range e.Variables {
				i.Variables = append(i.Variables, VarInvent{Name: n, Version: v.Version, At: v.At, OrderID: v.OrderID})
			}
			sort.Slice(i.Variables, func(a, b int) bool { return i.Variables[a].Name < i.Variables[b].Name })
		}
		liste = append(liste, i)
	}
	// Assistant de diagnostic : la clé de l'API Anthropic vit dans sa propre cible, jamais passée à un conteneur.
	if a := m.Manifeste.Assistant; m.Manifeste.AssistantActif() {
		i := Inventaire{Env: a.Env, Service: manifeste.CibleAssistant, Kind: manifeste.KindAssistant, File: m.Fichier(a.Env, manifeste.CibleAssistant), Variables: []VarInvent{}, Provider: "anthropic", Token: a.Anthropic}
		if e := m.etats[cle(a.Env, manifeste.CibleAssistant)]; e != nil {
			i.Revision = e.Revision
			for n, v := range e.Variables {
				i.Variables = append(i.Variables, VarInvent{Name: n, Version: v.Version, At: v.At, OrderID: v.OrderID})
			}
			sort.Slice(i.Variables, func(a, b int) bool { return i.Variables[a].Name < i.Variables[b].Name })
		}
		liste = append(liste, i)
	}
	// Copies hors site : la clé secrète du stockage S3, lue par l'agent à chaque envoi, jamais passée à un conteneur.
	for _, h := range m.Manifeste.Offsite {
		i := Inventaire{Env: h.Env, Service: h.Name, Kind: manifeste.KindHorsSite, File: m.Fichier(h.Env, h.Name), Variables: []VarInvent{}, Provider: h.Kind, Token: h.Secret}
		if e := m.etats[cle(h.Env, h.Name)]; e != nil {
			i.Revision = e.Revision
			for n, v := range e.Variables {
				i.Variables = append(i.Variables, VarInvent{Name: n, Version: v.Version, At: v.At, OrderID: v.OrderID})
			}
			sort.Slice(i.Variables, func(a, b int) bool { return i.Variables[a].Name < i.Variables[b].Name })
		}
		liste = append(liste, i)
	}
	if len(aRelire) > 0 && !m.extEnCours {
		m.extEnCours = true
		go m.rafraichirExternes(aRelire)
	}
	return liste
}

// Valeur (lot 6) : la valeur d'une variable de (env, cible), pour l'agent seul (jeton d'un connecteur).
// Elle ne sort jamais de l'agent autrement que dans l'en-tête Authorization vers l'API fixe du fournisseur.
func (m *Magasin) Valeur(env, cible, nom string) (string, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.charger() != nil {
		return "", false
	}
	v, ok := m.valeurs[cle(env, cible)][nom]
	return v, ok
}

// composeTexte lit les fichiers compose déclarés d'un service, mis bout à bout dans l'ordre d'empilement
// (le fichier de variables peut être cité par n'importe lequel, souvent l'override de production).
func (m *Magasin) composeTexte(s *manifeste.Service) (string, error) {
	if len(s.Compose) == 0 {
		return "", errors.New("aucun fichier compose déclaré")
	}
	var b strings.Builder
	for _, f := range s.Compose.Absolus(m.Base) {
		data, err := os.ReadFile(f)
		if err != nil {
			return b.String(), err
		}
		b.Write(data)
		b.WriteByte('\n')
	}
	return b.String(), nil
}

// Reference indique si le texte d'un fichier compose cite le chemin du fichier de variables (sous sa
// forme système ou avec des « / »). Sans cette référence, recréer le service ne changerait rien.
func Reference(compose, fichier string) bool {
	if compose == "" {
		return false
	}
	return strings.Contains(compose, fichier) || strings.Contains(compose, filepath.ToSlash(fichier))
}
