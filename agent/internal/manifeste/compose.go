package manifeste

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// FichiersComposeMax : nombre maximal de fichiers compose empilés pour un service.
const FichiersComposeMax = 8

// FichiersCompose : les fichiers compose d'un service, dans l'ordre d'empilement de Docker Compose
// (`docker compose -f a -f b`). Dans kantama.yaml : une chaîne (un seul fichier, forme historique) ou
// une liste de 1 à 8 chemins. Un chemin relatif part du dossier de kantama.yaml.
//
// La liste vient du manifeste seul (chargé au démarrage de l'agent, accepté comme aujourd'hui) : aucun
// ordre ne la porte ni ne peut la changer.
type FichiersCompose []string

// UnmarshalYAML lit les deux formes. Toute autre forme (table, liste vide, élément non textuel) est refusée.
func (f *FichiersCompose) UnmarshalYAML(n *yaml.Node) error {
	switch n.Kind {
	case yaml.ScalarNode:
		if n.ShortTag() == "!!null" || n.Value == "" {
			*f = nil // comme avant : aucun fichier déclaré
			return nil
		}
		if n.ShortTag() != "!!str" {
			return fmt.Errorf("ligne %d : compose doit être un chemin ou une liste de chemins", n.Line)
		}
		*f = FichiersCompose{n.Value}
		return nil
	case yaml.SequenceNode:
		if len(n.Content) == 0 {
			return fmt.Errorf("ligne %d : compose : liste vide (au moins un fichier)", n.Line)
		}
		if len(n.Content) > FichiersComposeMax {
			return fmt.Errorf("ligne %d : compose : au plus %d fichiers", n.Line, FichiersComposeMax)
		}
		l := make(FichiersCompose, 0, len(n.Content))
		for _, x := range n.Content {
			if x.Kind != yaml.ScalarNode || x.ShortTag() != "!!str" || x.Value == "" {
				return fmt.Errorf("ligne %d : compose : chaque élément est un chemin non vide", x.Line)
			}
			l = append(l, x.Value)
		}
		*f = l
		return nil
	}
	return fmt.Errorf("ligne %d : compose doit être un chemin ou une liste de chemins", n.Line)
}

// valider : 1 à 8 chemins non vides, sans doublon (comparés une fois nettoyés : « a.yml » et « ./a.yml »
// désignent le même fichier). Une absence reste permise, comme avant (l'action échoue alors, signée).
func (f FichiersCompose) valider(service string) error { return f.validerCle(service, "compose") }

// validerCle : mêmes règles pour toute liste de chemins du service (compose, env_file), nommée dans l'erreur.
func (f FichiersCompose) validerCle(service, cle string) error {
	if f == nil {
		return nil
	}
	if len(f) == 0 || len(f) > FichiersComposeMax {
		return echec("service %q : %s : de 1 à %d fichiers", service, cle, FichiersComposeMax)
	}
	vus := map[string]bool{}
	for _, c := range f {
		if strings.TrimSpace(c) == "" || strings.ContainsRune(c, 0) {
			return echec("service %q : %s : chemin vide ou invalide", service, cle)
		}
		k := path.Clean(filepath.ToSlash(c))
		if vus[k] {
			return echec("service %q : %s : fichier %q en double", service, cle, c)
		}
		vus[k] = true
	}
	return nil
}

// Absolus : les chemins absolus et nettoyés, dans l'ordre (un relatif part de `base`, le dossier de kantama.yaml).
func (f FichiersCompose) Absolus(base string) []string {
	l := make([]string, 0, len(f))
	for _, c := range f {
		if !filepath.IsAbs(c) {
			c = filepath.Join(base, c)
		}
		l = append(l, filepath.Clean(c))
	}
	return l
}

// ArgumentsCompose : « compose --project-directory <dossier du premier fichier> -f a -f b », à placer après
// « docker » et avant la sous-commande. Le dossier de projet est celui que Docker Compose prend par défaut
// (le dossier du premier fichier) : le nom de projet — et donc les conteneurs visés — reste celui des
// conteneurs créés à la main avec les mêmes fichiers, quel que soit le dossier courant de l'agent.
//
// variables : les fichiers de variables du service (env_file), passés en « --env-file », dans l'ordre.
func ArgumentsCompose(fichiers []string, variables ...string) []string {
	if len(fichiers) == 0 {
		return []string{"compose"}
	}
	a := make([]string, 0, 3+2*len(fichiers)+2*len(variables))
	a = append(a, "compose", "--project-directory", filepath.Dir(fichiers[0]))
	for _, f := range fichiers {
		a = append(a, "-f", f)
	}
	for _, v := range variables {
		a = append(a, "--env-file", v)
	}
	return a
}

// NomProjetCompose : le nom de projet que Docker Compose déduit d'un dossier quand aucun fichier ne fixe
// `name:` et que COMPOSE_PROJECT_NAME est absent : le nom du dossier en minuscules, réduit à [a-z0-9_-],
// sans caractère de tête autre qu'une lettre ou un chiffre. « /opt/kaloum-shop » → « kaloum-shop ».
func NomProjetCompose(dossier string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(filepath.Base(filepath.Clean(dossier))) {
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-' {
			b.WriteRune(r)
		}
	}
	return strings.TrimLeft(b.String(), "_-")
}

// ── Surcouche des variables Kantama ─────────────────────────────────────────

// NomSurcouche : fichier compose que l'agent écrit dans son état, par environnement, pour les variables gérées par
// Kantama (`services: {<service>: {environment: {…}}}`). Ajouté en DERNIER `-f` aux commandes qui créent ou recréent
// des conteneurs : Compose fusionne les fichiers dans l'ordre, la dernière valeur l'emporte — sur environment:,
// env_file: et .env.prod du développeur, sans toucher à son compose.
const NomSurcouche = "kantama.compose.yml"

// CheminSurcouche : chemin de la surcouche de env dans le dossier d'état de l'agent, qu'elle existe ou non.
func CheminSurcouche(etat, env string) string {
	return filepath.Join(etat, "variables", env, NomSurcouche)
}

// SurcoucheExistante : le chemin de la surcouche de env si elle existe, "" sinon (aucune variable Kantama).
func SurcoucheExistante(etat, env string) string {
	if etat == "" || env == "" {
		return ""
	}
	f := CheminSurcouche(etat, env)
	if st, err := os.Stat(f); err == nil && !st.IsDir() {
		return f
	}
	return ""
}

// EnvUnique : le seul environnement du manifeste, "" s'il y en a plusieurs (une commande sans ordre — mise à
// l'échelle — ne sait alors pas quelle surcouche prendre : aucune n'est ajoutée).
func (m *Manifeste) EnvUnique() string {
	if m == nil || len(m.Environments) != 1 {
		return ""
	}
	return m.Environments[0]
}
