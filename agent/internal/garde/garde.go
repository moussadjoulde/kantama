// Package garde : la garde « montant inhabituel » (écrans fidèles, D83, provisoire) et l'état du
// projet sur cet agent (pause, retrait ; D84).
//
// Un paramètre entier déclaré avec `unusual` (seuil fixe et/ou multiple de la moyenne) exige, au-delà,
// que l'ordre signé porte la vérification humaine : `"verified": {"<param>": <horodatage>}`. La case
// cochée fait donc partie des octets signés ; l'agent refuse un ordre inhabituel qui ne la porte pas.
// La moyenne est celle des exécutions RÉUSSIES connues de l'agent (30 derniers jours, 3 valeurs au
// moins), gardée dans gardes.json : le central calcule la sienne pour prévenir, l'agent seul décide.
package garde

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
)

// Fichier de l'historique dans le dossier d'état.
const Fichier = "gardes.json"

// Fenetre : période de la moyenne ; Minimum : valeurs nécessaires pour qu'elle compte.
const (
	Fenetre = 30 * 24 * time.Hour
	Minimum = 3
	parCle  = 500
)

// ErrNonVerifie : ordre inhabituel sans vérification signée.
var ErrNonVerifie = errors.New("montant inhabituel")

// Historique : valeurs des exécutions réussies, par « action/paramètre ».
type Historique struct {
	Chemin     string
	Maintenant func() time.Time

	mu      sync.Mutex
	valeurs map[string][][2]int64 // [at, valeur]
	charge  bool
}

func (h *Historique) maintenant() time.Time {
	if h.Maintenant != nil {
		return h.Maintenant()
	}
	return time.Now()
}

func (h *Historique) charger() {
	if h.charge {
		return
	}
	h.charge = true
	h.valeurs = map[string][][2]int64{}
	if data, err := os.ReadFile(h.Chemin); err == nil {
		_ = json.Unmarshal(data, &h.valeurs)
	}
}

// Moyenne des valeurs de la fenêtre ; n = nombre de valeurs (0 si l'historique est vide).
func (h *Historique) Moyenne(action, param string) (float64, int) {
	if h == nil {
		return 0, 0
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.charger()
	depuis := h.maintenant().Add(-Fenetre).Unix()
	var somme float64
	n := 0
	for _, v := range h.valeurs[action+"/"+param] {
		if v[0] >= depuis {
			somme += float64(v[1])
			n++
		}
	}
	if n == 0 {
		return 0, 0
	}
	return somme / float64(n), n
}

// Retenir ajoute les valeurs gardées d'une exécution réussie (écriture atomique).
func (h *Historique) Retenir(a *manifeste.Action, valeurs map[string]string) error {
	if h == nil || a == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.charger()
	t := h.maintenant().Unix()
	change := false
	for _, p := range a.Params {
		if p.Unusual == nil {
			continue
		}
		v, err := strconv.ParseInt(valeurs[p.Name], 10, 64)
		if err != nil {
			continue
		}
		cle := a.ID + "/" + p.Name
		l := append(h.valeurs[cle], [2]int64{t, v})
		if len(l) > parCle {
			l = l[len(l)-parCle:]
		}
		h.valeurs[cle], change = l, true
	}
	if !change {
		return nil
	}
	data, _ := json.Marshal(h.valeurs)
	tmp := h.Chemin + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, h.Chemin)
}

// Inhabituel indique si `v` dépasse la garde de `p` (et pourquoi).
func Inhabituel(p *manifeste.Param, v int64, moyenne float64, n int) (bool, string) {
	u := p.Unusual
	if u == nil {
		return false, ""
	}
	if u.Above != nil && v > *u.Above {
		return true, "au-dessus du seuil " + strconv.FormatInt(*u.Above, 10)
	}
	if u.TimesAverage > 0 && n >= Minimum && float64(v) > u.TimesAverage*moyenne {
		return true, "plus de " + strconv.FormatFloat(u.TimesAverage, 'f', -1, 64) + " fois la moyenne"
	}
	return false, ""
}

// Controler : chaque paramètre gardé au-delà de sa garde doit être vérifié dans l'ordre signé ;
// une vérification sur un paramètre non gardé est refusée (rien d'inconnu dans un ordre).
func (h *Historique) Controler(a *manifeste.Action, valeurs map[string]string, verifies map[string]int64) error {
	for nom, at := range verifies {
		var p *manifeste.Param
		for _, x := range a.Params {
			if x.Name == nom {
				p = x
			}
		}
		if p == nil || p.Unusual == nil || at <= 0 {
			return errors.New("vérification sur un paramètre sans garde : " + nom)
		}
	}
	for _, p := range a.Params {
		if p.Unusual == nil {
			continue
		}
		v, err := strconv.ParseInt(valeurs[p.Name], 10, 64)
		if err != nil {
			continue
		}
		moy, n := h.Moyenne(a.ID, p.Name)
		if ok, pourquoi := Inhabituel(p, v, moy, n); ok && verifies[p.Name] == 0 {
			return errors.New(ErrNonVerifie.Error() + " (" + p.Name + " " + pourquoi + ") : la vérification humaine doit faire partie de l'ordre signé")
		}
	}
	return nil
}

// ── État du projet sur cet agent (pause, retrait) ───────────────────────────

// FichierProjet : état du projet dans le dossier d'état.
const FichierProjet = "projet.json"

// EtatProjet : en pause, l'agent refuse tout ordre sauf la reprise et le retrait ; retiré, il n'en
// prend plus aucun (pour revenir : nouvel enrôlement).
type EtatProjet struct {
	Chemin  string `json:"-"`
	Pause   bool   `json:"paused"`
	PauseA  int64  `json:"paused_at,omitempty"`
	Retire  bool   `json:"removed"`
	RetireA int64  `json:"removed_at,omitempty"`

	mu sync.Mutex
}

// ChargerEtat lit projet.json (absent : projet actif).
func ChargerEtat(dossier string) *EtatProjet {
	e := &EtatProjet{Chemin: filepath.Join(dossier, FichierProjet)}
	if data, err := os.ReadFile(e.Chemin); err == nil {
		_ = json.Unmarshal(data, e)
	}
	return e
}

// Lire : copie de l'état (pour l'inventaire).
func (e *EtatProjet) Lire() map[string]any {
	e.mu.Lock()
	defer e.mu.Unlock()
	return map[string]any{"paused": e.Pause, "paused_at": e.PauseA, "removed": e.Retire, "removed_at": e.RetireA}
}

// Admet : refus éventuel d'une action selon l'état.
func (e *EtatProjet) Admet(action string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.Retire {
		return errors.New("projet retiré de Kantama : cet agent ne prend plus d'ordre pour lui")
	}
	if e.Pause && action != "core.project.resume" && action != "core.project.remove" {
		return errors.New("projet en pause : l'agent refuse tout ordre jusqu'à la reprise")
	}
	return nil
}

// Appliquer : pause, reprise ou retrait (écriture atomique).
func (e *EtatProjet) Appliquer(action string, t time.Time) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	switch action {
	case "core.project.pause":
		e.Pause, e.PauseA = true, t.Unix()
	case "core.project.resume":
		e.Pause, e.PauseA = false, 0
	case "core.project.remove":
		e.Retire, e.RetireA = true, t.Unix()
	default:
		return errors.New("action inconnue")
	}
	data, _ := json.Marshal(e)
	tmp := e.Chemin + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, e.Chemin)
}
