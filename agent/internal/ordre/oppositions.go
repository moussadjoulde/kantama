package ordre

// Oppositions aux ordres d'urgence (lot L, protocole central ↔ agent §50), ÉCRITES SUR LE DISQUE.
//
// Pendant le délai de carence d'un ordre d'urgence, n'importe quel membre qui signe dans son environnement peut signer
// `core.emergency.veto {order_id}` (une passkey : s'opposer ne fait que retirer du pouvoir). L'agent inscrit
// l'opposition ici AVANT le reçu « accepted » de l'opposition ; l'ordre d'urgence désigné, s'il arrive ensuite, est
// refusé (reçu signé à l'appui). Une opposition vit au plus la validité la plus longue d'un ordre d'urgence (carence
// et fenêtre), puis s'efface. Un fichier illisible vaut opposition : en cas de doute, l'agent refuse.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

// DossierOppositions : sous-dossier du dossier d'état de l'agent.
const DossierOppositions = "oppositions"

// Opposition : ce que l'agent garde d'une opposition signée.
type Opposition struct {
	OrderID    string `json:"order_id"`
	Env        string `json:"env"`
	SetAt      int64  `json:"set_at"`
	SetByOrder string `json:"set_by_order"`
	ExpiresAt  int64  `json:"expires_at"`
}

// Oppositions : un fichier par ordre d'urgence visé, dans Dossier. Le fichier garde UNE opposition par environnement :
// une opposition signée dans un autre environnement ne vise pas l'ordre (D265), et ne doit jamais empêcher celle de son
// environnement d'être inscrite (révision du 2026-11-17). Ancien format (un seul objet) relu tel quel.
type Oppositions struct {
	Dossier string
}

// NouvellesOppositions : oppositions dans <dossier d'état>/oppositions.
func NouvellesOppositions(dossierEtat string) *Oppositions {
	return &Oppositions{Dossier: filepath.Join(dossierEtat, DossierOppositions)}
}

var reIDOrdre = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// lire : les oppositions d'un fichier (liste, ou un seul objet écrit par un agent du lot L d'avant la révision).
func lireOppositions(data []byte) ([]Opposition, error) {
	var liste []Opposition
	if err := json.Unmarshal(data, &liste); err == nil {
		return liste, nil
	}
	var une Opposition
	if err := json.Unmarshal(data, &une); err != nil || une.OrderID == "" {
		return nil, errors.New("opposition illisible")
	}
	return []Opposition{une}, nil
}

// Inscrire écrit l'opposition (temporaire synchronisé, puis renommé). Une seconde opposition au même ordre dans le
// même environnement ne change rien (la première reste) ; une opposition d'un autre environnement s'y ajoute, sans
// remplacer aucune. Un fichier illisible reste tel quel : il vaut déjà opposition.
func (o *Oppositions) Inscrire(op Opposition) error {
	if !reIDOrdre.MatchString(op.OrderID) {
		return fmt.Errorf("ordre visé %q invalide", op.OrderID)
	}
	if err := os.MkdirAll(o.Dossier, 0o700); err != nil {
		return err
	}
	chemin := filepath.Join(o.Dossier, op.OrderID)
	var liste []Opposition
	if data, err := os.ReadFile(chemin); err == nil {
		l, err := lireOppositions(data)
		if err != nil {
			return nil
		}
		for _, x := range l {
			if x.Env == op.Env {
				return nil
			}
		}
		liste = l
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	data, _ := json.Marshal(append(liste, op))
	tmp := chemin + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, chemin)
}

// Opposee : l'opposition qui vise cet ordre dans cet environnement (ok faux : aucune). Un fichier présent mais illisible
// vaut opposition (erreur non nulle).
func (o *Oppositions) Opposee(id, env string) (Opposition, bool, error) {
	data, err := os.ReadFile(filepath.Join(o.Dossier, id))
	if errors.Is(err, os.ErrNotExist) {
		return Opposition{}, false, nil
	}
	var liste []Opposition
	if err == nil {
		liste, err = lireOppositions(data)
	}
	if err != nil {
		return Opposition{}, true, errors.New("opposition illisible sur le disque : l'ordre est refusé par prudence")
	}
	for _, op := range liste {
		if op.Env == env {
			return op, true, nil
		}
	}
	return Opposition{}, false, nil
}

// Purger efface les fichiers dont toutes les oppositions sont échues.
func (o *Oppositions) Purger(maintenant int64) {
	entrees, err := os.ReadDir(o.Dossier)
	if err != nil {
		return
	}
	for _, e := range entrees {
		data, err := os.ReadFile(filepath.Join(o.Dossier, e.Name()))
		if err != nil {
			continue
		}
		liste, err := lireOppositions(data)
		if err != nil {
			continue
		}
		vivante := false
		for _, op := range liste {
			vivante = vivante || op.ExpiresAt+margeRegistre >= maintenant
		}
		if !vivante {
			_ = os.Remove(filepath.Join(o.Dossier, e.Name()))
		}
	}
}

// Liste : les oppositions en cours (inventaire).
func (o *Oppositions) Liste(maintenant time.Time) []Opposition {
	sortie := []Opposition{}
	entrees, _ := os.ReadDir(o.Dossier)
	for _, e := range entrees {
		data, err := os.ReadFile(filepath.Join(o.Dossier, e.Name()))
		if err != nil {
			continue
		}
		liste, err := lireOppositions(data)
		if err != nil {
			continue
		}
		for _, op := range liste {
			if op.ExpiresAt > maintenant.Unix() {
				sortie = append(sortie, op)
			}
		}
	}
	return sortie
}
