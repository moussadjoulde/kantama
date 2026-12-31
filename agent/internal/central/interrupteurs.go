package central

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
)

// Lot N3 (§55) : interrupteurs signés. L'agent lit l'état, exécute le geste déclaré (créer ou retirer le fichier témoin,
// ou lancer l'action « on » / « off »), RELIT l'état et le signe dans le résultat. Rien d'autre que ce qui est déclaré.

// BilanInterrupteur : ce que le résultat signé dit du geste.
type BilanInterrupteur struct {
	ID     string `json:"id"`
	Voulu  string `json:"wanted"`
	Avant  string `json:"before"` // on, off, ou « inconnu »
	Apres  string `json:"after"`
	Geste  string `json:"gesture,omitempty"` // « fichier créé », « fichier retiré », « action inscriptions.fermer », « aucun »
	Erreur string `json:"read_error,omitempty"`
}

// EtatInterrupteur : un interrupteur dans l'inventaire.
type EtatInterrupteur struct {
	ID          string   `json:"id"`
	Label       string   `json:"label"`
	Description string   `json:"description,omitempty"`
	Envs        []string `json:"environments"`
	Genre       string   `json:"kind"` // file | actions
	Cible       string   `json:"target"`
	Etat        string   `json:"state"`
	Erreur      string   `json:"error,omitempty"`
	Le          int64    `json:"at"`
}

const etatInconnu = "inconnu"

// lireTemoin : présent = on ; absent = off. Un lien symbolique n'est jamais suivi (et compte comme une erreur).
func lireTemoin(chemin string) (string, error) {
	fi, err := os.Lstat(chemin)
	if errors.Is(err, fs.ErrNotExist) {
		return manifeste.EtatDesactive, nil
	}
	if err != nil {
		return etatInconnu, err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
		return etatInconnu, fmt.Errorf("%s n'est pas un fichier ordinaire (lien ou dossier) : l'agent n'y touche pas", chemin)
	}
	return manifeste.EtatActive, nil
}

// basculerTemoin : crée le témoin (vide, 0644, sans écraser ni suivre de lien) ou le retire. Le dossier doit exister.
func basculerTemoin(chemin, voulu string) (string, error) {
	if voulu == manifeste.EtatActive {
		dir := filepath.Dir(chemin)
		if fi, err := os.Lstat(dir); err != nil || !fi.IsDir() {
			return "", fmt.Errorf("le dossier %s n'existe pas : l'agent ne le crée pas", dir)
		}
		f, err := os.OpenFile(chemin, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if err != nil {
			return "", err
		}
		return "fichier créé : " + chemin, f.Close()
	}
	if err := os.Remove(chemin); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	return "fichier retiré : " + chemin, nil
}

// LireInterrupteur : état d'un interrupteur (fichier témoin ou commande d'état dans son service).
func (e *Executeur) LireInterrupteur(ctx context.Context, env string, i *manifeste.Interrupteur) (string, error) {
	if i.Temoin() {
		return lireTemoin(i.File)
	}
	if e.Actions == nil {
		return etatInconnu, errors.New("aucun exécutant d'actions")
	}
	a := &manifeste.Action{ID: "switch." + i.ID + ".state", Run: i.State}
	cs, annuler := context.WithTimeout(ctx, i.State.Delai())
	defer annuler()
	b, err := e.Actions.Executer(cs, actions.Demande{OrdreID: "etat-" + i.ID, Env: env, Action: a, Valeurs: map[string]string{}}, func(string, string) {})
	if err != nil {
		return etatInconnu, err
	}
	if b.Code == nil || *b.Code != 0 || len(b.Fin) == 0 {
		return etatInconnu, errors.New("commande d'état sans réponse lisible")
	}
	return LireEtat(b.Fin[len(b.Fin)-1])
}

// LireEtat : la dernière ligne de la commande d'état : on/off, 1/0, true/false, yes/no (casse ignorée).
func LireEtat(ligne string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(ligne)) {
	case "on", "1", "true", "yes", "oui", "actif", "active":
		return manifeste.EtatActive, nil
	case "off", "0", "false", "no", "non", "inactif", "inactive":
		return manifeste.EtatDesactive, nil
	}
	return etatInconnu, fmt.Errorf("état illisible : %q (on ou off attendu)", strings.TrimSpace(ligne))
}

// EtatsInterrupteurs : l'état de chaque interrupteur, pour l'inventaire (env : le premier où il se bascule).
func (e *Executeur) EtatsInterrupteurs(ctx context.Context, m *manifeste.Manifeste) []EtatInterrupteur {
	liste := []EtatInterrupteur{}
	if m == nil {
		return liste
	}
	for _, i := range m.Switches {
		envs := i.Environments
		if len(envs) == 0 {
			envs = m.Environments
		}
		x := EtatInterrupteur{ID: i.ID, Label: i.Label, Description: i.Description, Envs: envs, Genre: "actions", Le: e.maintenant().Unix()}
		if i.Temoin() {
			x.Genre, x.Cible = "file", i.File
		} else {
			x.Cible = i.On + " / " + i.Off
		}
		etat, err := e.LireInterrupteur(ctx, envs[0], i)
		x.Etat = etat
		if err != nil {
			x.Erreur = err.Error()
		}
		liste = append(liste, x)
	}
	return liste
}

// reserverInterrupteur : avant le reçu, l'interrupteur doit être déclaré et disponible dans l'environnement de l'ordre.
func (e *Executeur) reserverInterrupteur(acc *ordre.Accepte, m *manifeste.Manifeste) error {
	i := m.InterrupteurNomme(acc.Valeurs["switch"])
	if i == nil {
		return fmt.Errorf("interrupteur %q non déclaré", acc.Valeurs["switch"])
	}
	if !i.DisponibleEn(acc.Ordre.Env) {
		return fmt.Errorf("l'interrupteur %q ne se bascule pas en %s", i.ID, acc.Ordre.Env)
	}
	return nil
}

// basculer : core.switch.set. Lit, agit si besoin, relit ; échoue si l'état relu n'est pas celui demandé.
func (e *Executeur) basculer(acc *ordre.Accepte, m *manifeste.Manifeste, r *Resultat, rapport func(etape, ligne string)) error {
	o := acc.Ordre
	i := m.InterrupteurNomme(acc.Valeurs["switch"])
	voulu := acc.Valeurs["state"]
	b := &BilanInterrupteur{ID: i.ID, Voulu: voulu}
	r.Switch, r.Target = b, "interrupteur "+i.ID
	ctx, annuler := context.WithTimeout(context.Background(), 10*time.Minute)
	defer annuler()
	rapport("debut", fmt.Sprintf("%s · %s · %s → %s", o.Action, o.Env, i.ID, voulu))
	avant, err := e.LireInterrupteur(ctx, o.Env, i)
	b.Avant = avant
	if err != nil {
		b.Erreur = err.Error()
		rapport("etat", "état avant illisible : "+err.Error())
	} else {
		rapport("etat", "état avant : "+avant)
	}
	if avant == voulu {
		b.Apres, b.Geste = avant, "aucun"
		rapport("sortie", "déjà dans l'état demandé : rien n'est lancé")
		return nil
	}
	if i.Temoin() {
		if avant == etatInconnu {
			return fmt.Errorf("état de %s illisible : rien n'est touché (%s)", i.ID, b.Erreur)
		}
		g, err := basculerTemoin(i.File, voulu)
		if err != nil {
			return fmt.Errorf("fichier témoin : %w", err)
		}
		b.Geste = g
		rapport("sortie", g)
	} else {
		id := i.Off
		if voulu == manifeste.EtatActive {
			id = i.On
		}
		a := m.Catalogue()[id]
		if a == nil {
			return fmt.Errorf("action %q absente de la liste fermée", id)
		}
		b.Geste = "action " + id
		bl, err := e.Actions.Executer(ctx, actions.Demande{OrdreID: o.ID, Env: o.Env, Action: a, Valeurs: map[string]string{}}, actions.Rapport(rapport))
		duree, lignes := bl.Duree.Milliseconds(), bl.Lignes
		r.Command, r.ExitCode, r.DurationMs, r.Lines, r.Tail = bl.Commande, bl.Code, &duree, &lignes, bl.Fin
		if err != nil {
			return fmt.Errorf("action %s : %w", id, err)
		}
	}
	apres, err := e.LireInterrupteur(ctx, o.Env, i)
	b.Apres = apres
	if err != nil {
		return fmt.Errorf("état après illisible : %w", err)
	}
	rapport("etat", "état après : "+apres)
	if apres != voulu {
		return fmt.Errorf("l'état relu est %s, pas %s", apres, voulu)
	}
	return nil
}
