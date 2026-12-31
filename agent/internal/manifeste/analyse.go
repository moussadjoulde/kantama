package manifeste

import "time"

// SecureCode (lot 1) : analyse de sécurité des images et du code du projet, par l'agent, en lecture seule.
//
//	security:
//	  scan: true          # facultatif (défaut false) : l'agent analyse les images des services et le code du projet
//	  schedule: daily     # daily (défaut) | weekly
//
// L'analyse lance Trivy dans un conteneur épinglé par empreinte (sans le socket Docker, sans écriture sur le serveur
// hors de son volume de cache). Seule la base de failles est téléchargée ; aucune valeur de secret ne quitte le serveur
// (le rapport ne garde que le fichier, la ligne et la règle). Sans `scan: true`, l'agent n'analyse rien, même si le
// central le demande.
type Securite struct {
	Scan     bool   `yaml:"scan"`
	Schedule string `yaml:"schedule"`
}

// Frequence : intervalle entre deux analyses planifiées (zéro : analyse désactivée).
func (s *Securite) Frequence() time.Duration {
	if s == nil || !s.Scan {
		return 0
	}
	if s.Schedule == "weekly" {
		return 7 * 24 * time.Hour
	}
	return 24 * time.Hour
}

// Active : l'analyse est déclarée.
func (s *Securite) Active() bool { return s != nil && s.Scan }

func (s *Securite) valider() error {
	if s == nil {
		return nil
	}
	switch s.Schedule {
	case "", "daily", "weekly":
	default:
		return echec("security.schedule %q : daily ou weekly", s.Schedule)
	}
	if s.Schedule == "" {
		s.Schedule = "daily"
	}
	return nil
}
