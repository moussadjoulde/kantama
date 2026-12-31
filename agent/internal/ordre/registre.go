package ordre

// Registre des ordres vus, ÉCRIT SUR LE DISQUE (lot G, ordres en différé).
//
// Avant le lot G, un ordre vivait 5 minutes au plus et devait être émis après le démarrage de l'agent :
// l'anti-rejeu tenait en mémoire. Un ordre en différé vit jusqu'à 72 h et peut avoir été signé avant un
// redémarrage ; il peut aussi arriver deux fois, par la connexion du central ET par un fichier remis à la
// main (`kantama agent appliquer`), dans deux processus distincts. Le registre garde donc chaque identifiant
// accepté dans un fichier à lui, créé de façon EXCLUSIVE (O_CREATE|O_EXCL) : entre deux processus, un seul
// gagne, sans verrou à tenir. Il est gardé au moins jusqu'à l'expiration signée de l'ordre (plus une marge
// d'horloge), puis effacé.
//
// En cas de doute, l'agent refuse : registre illisible ou impossible à écrire → ordre refusé.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// DossierRegistre : sous-dossier du dossier d'état de l'agent.
const DossierRegistre = "ordres-vus"

// margeRegistre : une entrée survit à l'expiration de son ordre de cette marge (horloge recalée…).
const margeRegistre = 10 * 60

// Vu : ce que le registre garde d'un ordre accepté.
type Vu struct {
	ID        string `json:"id"`
	ExpiresAt int64  `json:"expires_at"`
	SHA256    string `json:"sha256,omitempty"`
	Via       string `json:"via"` // « connexion » ou « fichier »
	At        int64  `json:"at"`
}

// Registre : un fichier par ordre accepté, dans Dossier.
type Registre struct {
	Dossier string

	mu       sync.Mutex
	purgeA   int64
	preparer sync.Once
	errPrep  error
}

// NouveauRegistre : registre dans <dossier d'état>/ordres-vus.
func NouveauRegistre(dossierEtat string) *Registre {
	return &Registre{Dossier: filepath.Join(dossierEtat, DossierRegistre)}
}

// Retenir inscrit l'ordre ; ErrRejeu (avec la première arrivée) s'il y est déjà, une autre erreur si le
// registre ne peut pas être écrit.
func (r *Registre) Retenir(v Vu, maintenant int64) error {
	r.preparer.Do(func() { r.errPrep = os.MkdirAll(r.Dossier, 0o700) })
	if r.errPrep != nil {
		return fmt.Errorf("registre des ordres vus : %w", r.errPrep)
	}
	r.Purger(maintenant)
	chemin := filepath.Join(r.Dossier, v.ID)
	f, err := os.OpenFile(chemin, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if errors.Is(err, os.ErrExist) {
		if avant, ok := r.Lire(v.ID); ok && avant.At > 0 {
			return fmt.Errorf("%w (%s le %s)", ErrRejeu, libelleVia(avant.Via), time.Unix(avant.At, 0).UTC().Format("2006-01-02 15:04:05 UTC"))
		}
		return ErrRejeu
	}
	if err != nil {
		return fmt.Errorf("registre des ordres vus : %w", err)
	}
	data, _ := json.Marshal(v)
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		// Le fichier existe (même vide) : l'identifiant reste pris. On refuse quand même cet ordre-ci.
		return fmt.Errorf("registre des ordres vus : %w", err)
	}
	return nil
}

func libelleVia(via string) string {
	if via == ViaFichier {
		return "appliqué hors ligne, par fichier,"
	}
	return "reçu par la connexion"
}

// Lire : l'entrée d'un ordre (ok = présente et lisible).
func (r *Registre) Lire(id string) (Vu, bool) {
	var v Vu
	data, err := os.ReadFile(filepath.Join(r.Dossier, id))
	if err != nil || json.Unmarshal(data, &v) != nil {
		return v, false
	}
	return v, true
}

// Purger efface les entrées échues, au plus une fois par minute. Une entrée vide ou illisible (arrêt
// brutal pendant l'écriture) n'est effacée qu'après la plus longue validité possible (31 jours).
func (r *Registre) Purger(maintenant int64) {
	r.mu.Lock()
	if maintenant-r.purgeA < 60 {
		r.mu.Unlock()
		return
	}
	r.purgeA = maintenant
	r.mu.Unlock()
	entrees, err := os.ReadDir(r.Dossier)
	if err != nil {
		return
	}
	for _, e := range entrees {
		if e.IsDir() {
			continue
		}
		v, ok := r.Lire(e.Name())
		fin := v.ExpiresAt + margeRegistre
		if !ok {
			info, err := e.Info()
			if err != nil {
				continue
			}
			fin = info.ModTime().Unix() + 31*24*3600 + margeRegistre
		}
		if fin < maintenant {
			_ = os.Remove(filepath.Join(r.Dossier, e.Name()))
		}
	}
}

// Taille : nombre d'entrées (essais).
func (r *Registre) Taille() int {
	entrees, _ := os.ReadDir(r.Dossier)
	return len(entrees)
}
