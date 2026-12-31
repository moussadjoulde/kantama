package surveillancegit

import (
	"fmt"
	"os"

	"gopkg.in/yaml.v3"
)

// construction : le bloc build d'un service compose (chemins relatifs au dossier du projet compose).
type construction struct {
	contexte   string
	dockerfile string
}

// lireConstructions : blocs build des services, fichiers compose lus dans l'ordre (le suivant l'emporte, comme
// Docker Compose). Lecture seule de fichiers déclarés ; aucune variable n'est interpolée ni lue.
func lireConstructions(fichiers []string, lire func(string) ([]byte, error)) (map[string]construction, error) {
	if lire == nil {
		lire = os.ReadFile
	}
	res := map[string]construction{}
	for _, f := range fichiers {
		data, err := lire(f)
		if err != nil {
			return nil, fmt.Errorf("%s : %v", f, err)
		}
		var doc struct {
			Services map[string]struct {
				Build yaml.Node `yaml:"build"`
			} `yaml:"services"`
		}
		if err := yaml.Unmarshal(data, &doc); err != nil {
			return nil, fmt.Errorf("%s : YAML illisible", f)
		}
		for nom, sv := range doc.Services {
			b := sv.Build
			switch b.Kind {
			case 0:
				continue // pas de build dans ce fichier
			case yaml.ScalarNode:
				res[nom] = construction{contexte: b.Value}
			case yaml.MappingNode:
				c := res[nom]
				if c.contexte == "" {
					c.contexte = "."
				}
				for i := 0; i+1 < len(b.Content); i += 2 {
					switch b.Content[i].Value {
					case "context":
						c.contexte = b.Content[i+1].Value
					case "dockerfile":
						c.dockerfile = b.Content[i+1].Value
					}
				}
				res[nom] = c
			}
		}
	}
	return res, nil
}
