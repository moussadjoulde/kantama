//go:build !windows

package majagent

import (
	"os"
	"syscall"
)

// Relancer remplace le processus par le binaire mis à jour, avec les mêmes arguments et le même environnement
// (même PID : systemd, ou tout autre superviseur, ne voit rien). En cas d'échec, l'agent s'arrête et compte sur
// son superviseur (Restart=always) pour repartir.
func Relancer(binaire string) {
	_ = syscall.Exec(binaire, os.Args, os.Environ())
	os.Exit(3)
}
