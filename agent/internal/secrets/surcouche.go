package secrets

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"kantama/agent/internal/manifeste"
)

// Surcouche des variables Kantama : pour chaque environnement, un fichier compose écrit par l'agent
// (`<état>/variables/<env>/kantama.compose.yml`, 0600) qui pose dans `environment:` les variables gérées par Kantama de
// chaque service compose. L'agent l'ajoute en dernier `-f` aux commandes qui créent ou recréent des conteneurs : la
// valeur Kantama l'emporte sur environment:, env_file: et .env.prod, sans que le développeur modifie son compose.
// Un `docker compose up` lancé à la main, hors Kantama, ne la voit pas.

const enteteSurcouche = "# Surcouche écrite par l'agent Kantama (variables gérées depuis la console). Ne pas modifier à la main : le prochain lot la réécrit.\n"

// Surcouche : le chemin de la surcouche de env si elle existe.
func (m *Magasin) Surcouche(env string) (string, bool) {
	f := manifeste.SurcoucheExistante(m.Dossier, env)
	return f, f != ""
}

// SurcoucheExistante : le chemin de la surcouche de env, "" sans variable Kantama (forme attendue par les exécutants).
func (m *Magasin) SurcoucheExistante(env string) string {
	return manifeste.SurcoucheExistante(m.Dossier, env)
}

// EcrireSurcouches réécrit la surcouche de chaque environnement (au démarrage de l'agent, après un changement de manifeste).
func (m *Magasin) EcrireSurcouches() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.charger(); err != nil {
		return err
	}
	return m.ecrireSurcouches()
}

// ecrireSurcouches (sous m.mu, état chargé) : un fichier par environnement du manifeste ; supprimé s'il n'y a plus rien.
func (m *Magasin) ecrireSurcouches() error {
	if m.Manifeste == nil {
		return nil
	}
	var erreurs []error
	for _, env := range m.Manifeste.Environments {
		services := map[string]map[string]string{}
		for _, s := range m.Manifeste.Services {
			if s.Kind != "compose" {
				continue
			}
			if v := m.valeurs[cle(env, s.Name)]; len(v) > 0 {
				services[s.Name] = v
			}
		}
		chemin := manifeste.CheminSurcouche(m.Dossier, env)
		if len(services) == 0 {
			if err := os.Remove(chemin); err != nil && !errors.Is(err, os.ErrNotExist) {
				erreurs = append(erreurs, err)
			}
			continue
		}
		data, err := ContenuSurcouche(services)
		if err == nil {
			err = ecrireAtomique(chemin, data)
		}
		if err != nil {
			erreurs = append(erreurs, err)
		}
	}
	return errors.Join(erreurs...)
}

// ContenuSurcouche : `services: {<service>: {environment: {NOM: "valeur"}}}` en JSON (YAML en est un sur-ensemble),
// clés triées. `$` est doublé : Compose n'interpole rien, la valeur arrive telle quelle dans le conteneur.
func ContenuSurcouche(services map[string]map[string]string) ([]byte, error) {
	type svc struct {
		Environment map[string]string `json:"environment"`
	}
	doc := struct {
		Services map[string]svc `json:"services"`
	}{Services: map[string]svc{}}
	for nom, vars := range services {
		env := make(map[string]string, len(vars))
		for k, v := range vars {
			env[k] = strings.ReplaceAll(v, "$", "$$")
		}
		doc.Services[nom] = svc{Environment: env}
	}
	var b bytes.Buffer
	b.WriteString(enteteSurcouche)
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(doc); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// ecrireAtomique : fichier temporaire 0600 (création exclusive), synchronisé, puis renommé ; dossier 0700.
func ecrireAtomique(chemin string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(chemin), 0o700); err != nil {
		return err
	}
	_ = os.Chmod(filepath.Dir(chemin), 0o700)
	tmp := chemin + ".tmp"
	_ = os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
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
