package garde

// État de l'ESPACE Kantama sur cet agent (cycle de vie, lot D) : résilié (core.space.close) ou rouvert
// (core.space.reopen). Résilié, l'agent refuse TOUT ordre, même valablement signé, sauf la réouverture :
// la garantie « les agents cessent d'accepter des ordres dès la résiliation » tient ici, chez l'agent,
// et le central ne peut pas la contourner (il ne signe rien).
//
// Une fermeture est un ordre qui ne fait que retirer du pouvoir : elle est la seule à pouvoir vivre plus de
// 5 minutes (jusqu'à DureeFermeture), pour atteindre un agent injoignable au moment de la résiliation, et à
// être acceptée même si elle a été signée avant le démarrage de l'agent. Son rejeu est sans danger tant que
// l'espace est fermé ; après une réouverture, toute fermeture signée AVANT cette réouverture est refusée
// (l'horodatage de la dernière réouverture est gardé sur le disque).

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// Actions du socle qui changent l'état de l'espace sur l'agent.
const (
	ActionFermeture   = "core.space.close"
	ActionReouverture = "core.space.reopen"
)

// DureeFermeture : validité maximale d'un ordre core.space.close (31 jours : les 30 jours de lecture
// seule après une résiliation, plus une marge d'horloge). Toute autre action reste à 5 minutes.
const DureeFermeture = 31 * 24 * 3600

// FichierEspace : état de l'espace dans le dossier d'état de l'agent.
const FichierEspace = "espace.json"

// ErrEspaceFerme : ordre refusé parce que l'espace est résilié sur cet agent.
var ErrEspaceFerme = errors.New("espace Kantama résilié : cet agent n'accepte plus aucun ordre")

// EtatEspace : fermé ou ouvert, avec ce qui permet de refuser une fermeture rejouée après réouverture.
type EtatEspace struct {
	Chemin         string `json:"-"`
	Ferme          bool   `json:"closed"`
	FermeA         int64  `json:"closed_at,omitempty"`
	OrdreFermeture string `json:"closed_by_order,omitempty"`
	SigneeA        int64  `json:"closed_issued_at,omitempty"`
	RouvertA       int64  `json:"reopened_at,omitempty"`
	// RouvertSigneA : issued_at de la dernière réouverture ; une fermeture signée avant est refusée.
	RouvertSigneA int64 `json:"reopened_issued_at,omitempty"`

	mu sync.Mutex
}

// ChargerEspace lit espace.json (absent : espace ouvert). Un fichier illisible ferme l'espace : en cas de
// doute, l'agent refuse plutôt que d'accepter.
func ChargerEspace(dossier string) *EtatEspace {
	e := &EtatEspace{Chemin: filepath.Join(dossier, FichierEspace)}
	data, err := os.ReadFile(e.Chemin)
	if err == nil {
		if json.Unmarshal(data, e) != nil {
			e.Ferme = true
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		e.Ferme = true
	}
	return e
}

// relire (lot G) : `kantama agent appliquer` peut fermer l'espace par fichier dans un AUTRE processus que
// celui de la connexion ; chaque décision relit donc espace.json. Absent : l'état en mémoire est gardé ;
// illisible : fermé. Appelé sous e.mu.
func (e *EtatEspace) relire() {
	if e.Chemin == "" {
		return
	}
	data, err := os.ReadFile(e.Chemin)
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	var lu EtatEspace
	if err != nil || json.Unmarshal(data, &lu) != nil {
		e.Ferme = true
		return
	}
	e.Ferme, e.FermeA, e.OrdreFermeture, e.SigneeA, e.RouvertA, e.RouvertSigneA = lu.Ferme, lu.FermeA, lu.OrdreFermeture, lu.SigneeA, lu.RouvertA, lu.RouvertSigneA
}

// Lire : copie de l'état (inventaire « space_state »).
func (e *EtatEspace) Lire() map[string]any {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	return map[string]any{"closed": e.Ferme, "closed_at": e.FermeA, "closed_by_order": e.OrdreFermeture, "reopened_at": e.RouvertA}
}

// FermePar : l'espace est fermé ; renvoie l'ordre qui l'a fermé.
func (e *EtatEspace) FermePar() (bool, string) {
	if e == nil {
		return false, ""
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	return e.Ferme, e.OrdreFermeture
}

// Admet : refus éventuel d'un ordre AUTHENTIQUE (signatures déjà vérifiées) selon l'état de l'espace.
func (e *EtatEspace) Admet(action string, signeA int64) error {
	if e == nil {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	switch action {
	case ActionFermeture:
		if e.RouvertSigneA != 0 && signeA <= e.RouvertSigneA {
			return errors.New("fermeture signée avant la dernière réouverture de l'espace : refusée")
		}
		return nil
	case ActionReouverture:
		if !e.Ferme {
			return errors.New("l'espace n'est pas résilié sur cet agent : rien à rouvrir")
		}
		if signeA <= e.SigneeA {
			return errors.New("réouverture signée avant la fermeture en vigueur : refusée")
		}
		return nil
	}
	if e.Ferme {
		return ErrEspaceFerme
	}
	return nil
}

// Appliquer : fermeture ou réouverture, écrite sur le disque AVANT le reçu (écriture atomique, synchronisée par
// fsync comme la liste de confiance et la politique : D148, révisée le 2026-11-17). Si l'écriture échoue, rien ne
// change, ni sur le disque ni en mémoire, et l'ordre est refusé.
func (e *EtatEspace) Appliquer(action string, signeA int64, ordre string, t time.Time) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.relire()
	ferme, fermeA, ordreF, signeeA, rouvertA, rouvertSigneA := e.Ferme, e.FermeA, e.OrdreFermeture, e.SigneeA, e.RouvertA, e.RouvertSigneA
	switch action {
	case ActionFermeture:
		if e.Ferme {
			return nil // déjà fermé : un rejeu ne change rien
		}
		e.Ferme, e.FermeA, e.OrdreFermeture, e.SigneeA = true, t.Unix(), ordre, signeA
	case ActionReouverture:
		e.Ferme, e.FermeA, e.OrdreFermeture = false, 0, ""
		e.RouvertA, e.RouvertSigneA = t.Unix(), signeA
	default:
		return errors.New("action inconnue")
	}
	data, err := json.Marshal(e)
	if err == nil {
		err = ecrireSynchronise(e.Chemin, data)
	}
	if err != nil {
		e.Ferme, e.FermeA, e.OrdreFermeture, e.SigneeA, e.RouvertA, e.RouvertSigneA = ferme, fermeA, ordreF, signeeA, rouvertA, rouvertSigneA
		return fmt.Errorf("état de l'espace non écrit : %w", err)
	}
	return nil
}

// synchroniser : fsync du fichier écrit (remplacé par les essais pour simuler un disque qui refuse).
var synchroniser = func(f *os.File) error { return f.Sync() }

// ecrireSynchronise : fichier temporaire dans le même dossier, écrit, synchronisé (fsync), fermé, puis renommé
// sur le fichier final. Une coupure de courant laisse l'ancien fichier ou le nouveau, jamais un fichier vide.
func ecrireSynchronise(chemin string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(chemin), 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(chemin), ".espace-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := synchroniser(f); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), chemin)
}
