//go:build linux

package hote

import "syscall"

func statfsSysteme(chemin string) (total, libre, dispo, inodes, inodesLibres uint64, err error) {
	var s syscall.Statfs_t
	if err = syscall.Statfs(chemin, &s); err != nil {
		return
	}
	bs := uint64(s.Bsize) //nolint:unconvert // int64 ou int32 selon l'architecture
	return s.Blocks * bs, s.Bfree * bs, s.Bavail * bs, s.Files, s.Ffree, nil
}
