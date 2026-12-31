//go:build !linux

package hote

// Hors de Linux, l'agent ne relève pas les disques (il n'y a pas de /proc non plus) : la console le dit.
func statfsSysteme(string) (total, libre, dispo, inodes, inodesLibres uint64, err error) {
	err = errNonPrisEnCharge
	return
}
