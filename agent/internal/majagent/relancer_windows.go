//go:build windows

package majagent

import "os"

// Relancer : Windows ne remplace pas un processus en place ; l'agent s'arrête (code 3) et son superviseur (service,
// tâche planifiée qui redémarre en cas d'échec) le relance avec le nouveau binaire.
func Relancer(string) { os.Exit(3) }
