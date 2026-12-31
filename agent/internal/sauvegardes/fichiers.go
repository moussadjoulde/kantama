package sauvegardes

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"kantama/agent/internal/manifeste"
)

// archiver : tar.gz d'un dossier du serveur (lu par l'agent) ou d'un volume Docker (lu par un conteneur
// busybox en lecture seule, sans réseau), écrit directement dans le chiffreur.
func (g *Gestionnaire) archiver(ctx context.Context, b *manifeste.Backup, dst io.Writer, c *Copie, rapport Rapport) error {
	gz := gzip.NewWriter(dst)
	tw := tar.NewWriter(gz)
	var fichiers int
	var octets int64
	var err error
	if b.Path != "" {
		rapport("sauvegarde", "archive du dossier "+b.Path+" · chiffrée au fil de l'eau")
		err = archiverDossier(ctx, b.Path, tw, &fichiers, &octets)
	} else {
		rapport("sauvegarde", "archive du volume "+b.Volume+" (lecture seule) · chiffrée au fil de l'eau")
		err = g.archiverVolume(ctx, b.Volume, tw, &fichiers, &octets)
	}
	if err != nil {
		return err
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}
	c.Files, c.Bytes = &fichiers, &octets
	rapport("sauvegarde", fmt.Sprintf("%d fichier(s) · %s en clair, compressés puis chiffrés", fichiers, Taille(octets)))
	return nil
}

func archiverDossier(ctx context.Context, racine string, tw *tar.Writer, fichiers *int, octets *int64) error {
	st, err := os.Stat(racine)
	if err != nil || !st.IsDir() {
		return fmt.Errorf("%w : dossier %s introuvable", ErrSource, racine)
	}
	return filepath.WalkDir(racine, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		rel, err := filepath.Rel(racine, p)
		if err != nil || rel == "." {
			return err
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		lien := ""
		if info.Mode()&fs.ModeSymlink != 0 {
			if lien, err = os.Readlink(p); err != nil {
				return err
			}
		} else if !info.Mode().IsRegular() && !info.IsDir() {
			return nil // sockets, tubes, périphériques : ignorés
		}
		h, err := tar.FileInfoHeader(info, lien)
		if err != nil {
			return err
		}
		h.Name = filepath.ToSlash(rel)
		if info.IsDir() {
			h.Name += "/"
		}
		h.Uname, h.Gname = "", ""
		if err := tw.WriteHeader(h); err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			return nil
		}
		f, err := os.Open(p)
		if err != nil {
			return err
		}
		defer f.Close()
		n, err := io.Copy(tw, f)
		*fichiers++
		*octets += n
		return err
	})
}

// archiverVolume : `docker run --rm --network none -v <volume>:/donnees:ro busybox tar -c -C /donnees .`,
// dont l'archive est relue entrée par entrée (pour compter) puis réécrite compressée.
func (g *Gestionnaire) archiverVolume(ctx context.Context, volume string, tw *tar.Writer, fichiers *int, octets *int64) error {
	if msg, err := g.Cmd.Lancer(ctx, nil, nil, "docker", "volume", "inspect", volume); err != nil {
		return fmt.Errorf("%w : volume %s introuvable (%s)", ErrSource, volume, derniereLigne(msg))
	}
	image := g.ImageOutil
	if image == "" {
		image = ImageOutilDef
	}
	pr, pw := io.Pipe()
	fin := make(chan error, 1)
	go func() {
		msg, err := g.Cmd.Lancer(ctx, nil, pw, "docker", "run", "--rm", "--network", "none", "-v", volume+":/donnees:ro", image, "tar", "-c", "-C", "/donnees", ".")
		if err != nil && derniereLigne(msg) != "" {
			err = fmt.Errorf("%s", derniereLigne(msg))
		}
		pw.CloseWithError(err)
		fin <- err
	}()
	tr := tar.NewReader(pr)
	var err error
	for {
		var h *tar.Header
		h, err = tr.Next()
		if err != nil {
			break
		}
		h.Name = strings.TrimPrefix(h.Name, "./")
		if h.Name == "" || h.Name == "/" {
			continue
		}
		if err = tw.WriteHeader(h); err != nil {
			break
		}
		if h.Typeflag == tar.TypeReg {
			var n int64
			n, err = io.Copy(tw, tr)
			*fichiers++
			*octets += n
			if err != nil {
				break
			}
		}
	}
	if errors.Is(err, io.EOF) {
		_, _ = io.Copy(io.Discard, pr) // bourrage de fin d'archive : la commande doit pouvoir finir d'écrire
	}
	_ = pr.CloseWithError(errors.New("lecture interrompue"))
	errCmd := <-fin
	if errCmd != nil {
		return fmt.Errorf("lecture du volume %s : %w", volume, errCmd)
	}
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	return nil
}

// essaiFichiers : l'archive est déchiffrée, décompressée et relue en entier, en mémoire (rien n'est
// écrit) ; le nombre de fichiers et d'octets doit être celui relevé à la sauvegarde.
func (g *Gestionnaire) essaiFichiers(c *Copie, d io.Reader, essai *Essai, rapport Rapport) error {
	lu := &lecteurSuivi{r: d}
	gz, err := gzip.NewReader(lu)
	if err != nil {
		if lu.err != nil {
			return lu.err
		}
		return fmt.Errorf("archive illisible : %w", err)
	}
	tr := tar.NewReader(gz)
	var fichiers int
	var octets int64
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err == nil && h.Typeflag == tar.TypeReg {
			var n int64
			n, err = io.Copy(io.Discard, tr)
			fichiers++
			octets += n
		}
		if err != nil {
			if lu.err != nil {
				return lu.err
			}
			return fmt.Errorf("archive illisible : %w", err)
		}
	}
	if _, err := io.Copy(io.Discard, gz); err != nil || lu.err != nil {
		if lu.err != nil {
			return lu.err
		}
		return fmt.Errorf("archive illisible : %w", err)
	}
	essai.Files, essai.Bytes = &fichiers, &octets
	rapport("verification", fmt.Sprintf("archive relue en entier : %d fichier(s) · %s", fichiers, Taille(octets)))
	if c.Files != nil && fichiers != *c.Files {
		return fmt.Errorf("%d fichiers sur %d dans l'archive", fichiers, *c.Files)
	}
	if c.Bytes != nil && octets != *c.Bytes {
		return fmt.Errorf("%s relus sur %s dans l'archive", Taille(octets), Taille(*c.Bytes))
	}
	return nil
}
