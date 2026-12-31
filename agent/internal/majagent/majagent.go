// Package majagent : mise à jour de l'agent par un ordre signé (core.agent.update).
//
// L'ordre porte la version voulue et l'empreinte SHA-256 du binaire pour CE système : l'agent télécharge le fichier
// publié par le central (/telecharger/<version>/kantama-<os>-<arch>), refuse des octets dont l'empreinte diffère de
// celle qui a été signée, essaie le nouveau binaire (sa version, puis la lecture du manifeste en place), le met à la
// place de l'ancien (gardé à côté, suffixé de sa version) et se relance. Le central ne peut ni choisir le fichier ni
// le modifier : l'empreinte vient de l'ordre signé.
package majagent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// TailleMax : un binaire de l'agent pèse ~16 Mo ; au-delà de 200 Mo, le téléchargement est coupé.
const TailleMax = 200 << 20

// Rapport : une ligne du déroulé de l'ordre.
type Rapport func(etape, ligne string)

// Bilan : ce que la mise à jour a fait (résultat signé).
type Bilan struct {
	From     string `json:"from"`
	To       string `json:"to"`
	SHA256   string `json:"sha256"`
	Binary   string `json:"binary"`
	Previous string `json:"previous,omitempty"` // ancien binaire gardé
	Download bool   `json:"download"`           // false : le binaire partagé était déjà à jour (autre agent)
}

// MiseAJour : de quoi remplacer le binaire de cet agent.
type MiseAJour struct {
	Central   string // https://kantama.app : le binaire est servi à <Central>/telecharger/…
	Binaire   string // chemin du binaire en cours (os.Executable, liens résolus)
	Version   string // version en cours
	Manifeste string // kantama.yaml en place : le nouveau binaire doit l'accepter
	OS, Arch  string // défaut : runtime.GOOS, runtime.GOARCH
	Client    *http.Client
	// Essayer lance le nouveau binaire (tests : remplaçable). Défaut : exec.CommandContext.
	Essayer func(ctx context.Context, bin string, args ...string) ([]byte, error)
}

// NomFichier : le fichier publié pour ce système (production/publier-agent.sh).
func NomFichier(goos, goarch string) string {
	n := "kantama-" + goos + "-" + goarch
	if goos == "windows" {
		n += ".exe"
	}
	return n
}

func (m *MiseAJour) systeme() (string, string) {
	o, a := m.OS, m.Arch
	if o == "" {
		o = runtime.GOOS
	}
	if a == "" {
		a = runtime.GOARCH
	}
	return o, a
}

func (m *MiseAJour) essayer(ctx context.Context, bin string, args ...string) ([]byte, error) {
	if m.Essayer != nil {
		return m.Essayer(ctx, bin, args...)
	}
	return exec.CommandContext(ctx, bin, args...).CombinedOutput()
}

func empreinte(chemin string) (string, error) {
	f, err := os.Open(chemin)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// Appliquer met le binaire `version` (empreinte `sha`) à la place du binaire en cours. Après un succès, l'appelant
// relance le processus (Relancer) une fois le résultat signé mis en file.
func (m *MiseAJour) Appliquer(ctx context.Context, version, sha string, rapport Rapport) (Bilan, error) {
	b := Bilan{From: m.Version, To: version, SHA256: sha, Binary: m.Binaire}
	if version == m.Version {
		return b, fmt.Errorf("l'agent est déjà en version %s", version)
	}
	if m.Binaire == "" {
		return b, errors.New("chemin du binaire en cours inconnu")
	}
	dir := filepath.Dir(m.Binaire)
	goos, goarch := m.systeme()
	nom := NomFichier(goos, goarch)
	rapport("debut", fmt.Sprintf("core.agent.update · %s → %s · %s/%s · %s", m.Version, version, goos, goarch, m.Binaire))

	// Binaire partagé par plusieurs agents (un seul fichier, plusieurs services) : un autre agent l'a peut-être déjà
	// remplacé ; il ne reste alors qu'à se relancer.
	if e, err := empreinte(m.Binaire); err == nil && e == sha {
		rapport("sortie", "le binaire sur le disque est déjà celui de la version "+version+" (empreinte identique) : simple relance")
		return b, nil
	}

	tmp, err := os.CreateTemp(dir, ".kantama-"+version+"-*")
	if err != nil {
		if errors.Is(err, fs.ErrPermission) {
			return b, fmt.Errorf("le dossier %s n'est pas modifiable par l'agent (binaire installé par root ?) : relancez le script d'installation sur le serveur", dir)
		}
		return b, fmt.Errorf("fichier temporaire : %w", err)
	}
	chemin := tmp.Name()
	garder := false
	defer func() {
		tmp.Close()
		if !garder {
			os.Remove(chemin)
		}
	}()

	url := strings.TrimRight(m.Central, "/") + "/telecharger/" + version + "/" + nom
	rapport("telechargement", url)
	ctx2, annuler := context.WithTimeout(ctx, 10*time.Minute)
	defer annuler()
	req, err := http.NewRequestWithContext(ctx2, http.MethodGet, url, nil)
	if err != nil {
		return b, err
	}
	client := m.Client
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Minute}
	}
	r, err := client.Do(req)
	if err != nil {
		return b, fmt.Errorf("téléchargement : %w", err)
	}
	defer r.Body.Close()
	if r.StatusCode != http.StatusOK {
		return b, fmt.Errorf("téléchargement : réponse %d pour %s (version publiée ?)", r.StatusCode, nom)
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), io.LimitReader(r.Body, TailleMax+1))
	if err != nil {
		return b, fmt.Errorf("téléchargement interrompu : %w", err)
	}
	if n > TailleMax {
		return b, errors.New("téléchargement : fichier trop gros")
	}
	b.Download = true
	if lu := hex.EncodeToString(h.Sum(nil)); lu != sha {
		return b, fmt.Errorf("empreinte du fichier téléchargé %s… différente de l'empreinte signée %s… : rien n'est remplacé", lu[:16], sha[:16])
	}
	if err := tmp.Sync(); err != nil {
		return b, err
	}
	tmp.Close()
	if err := os.Chmod(chemin, 0o755); err != nil {
		return b, err
	}
	rapport("verification", fmt.Sprintf("%d octets, empreinte conforme à l'ordre signé", n))

	// Le nouveau binaire doit tourner ici et accepter le manifeste en place, AVANT de remplacer quoi que ce soit.
	ctx3, annuler3 := context.WithTimeout(ctx, time.Minute)
	defer annuler3()
	sortie, err := m.essayer(ctx3, chemin, "agent", "version")
	if err != nil {
		return b, fmt.Errorf("le nouveau binaire ne démarre pas sur ce serveur : %v", err)
	}
	if v := strings.TrimSpace(string(sortie)); v != version {
		return b, fmt.Errorf("le nouveau binaire annonce la version %q au lieu de %s", v, version)
	}
	if m.Manifeste != "" {
		if sortie, err := m.essayer(ctx3, chemin, "agent", "manifeste", m.Manifeste); err != nil {
			ligne := strings.TrimSpace(string(sortie))
			if i := strings.LastIndex(ligne, "\n"); i >= 0 {
				ligne = ligne[i+1:]
			}
			return b, fmt.Errorf("la version %s refuse le kantama.yaml en place : %s", version, ligne)
		}
	}
	rapport("essai", "la version "+version+" démarre et accepte le kantama.yaml en place")

	ancien := m.Binaire + "." + m.Version
	if m.Version == "" {
		ancien = m.Binaire + ".precedent"
	}
	os.Remove(ancien)
	if err := os.Rename(m.Binaire, ancien); err != nil {
		return b, fmt.Errorf("mise de côté de l'ancien binaire : %w", err)
	}
	if err := os.Rename(chemin, m.Binaire); err != nil {
		_ = os.Rename(ancien, m.Binaire) // remis en place
		return b, fmt.Errorf("mise en place du nouveau binaire : %w", err)
	}
	garder = true
	b.Previous = ancien
	rapport("sortie", fmt.Sprintf("version %s en place ; l'ancienne est gardée dans %s ; l'agent se relance", version, filepath.Base(ancien)))
	return b, nil
}
