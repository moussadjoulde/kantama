// Package fichiers : lot N8 (docs/protocole-central-agent.md §60), fichiers de configuration déclarés dans kantama.yaml.
//
// Lecture : à la demande du central (« config_request »), l'agent lit le fichier lui-même (jamais à travers un lien), le masque
// ligne à ligne comme une sortie d'action et dit s'il a masqué quelque chose ; l'empreinte est celle des octets réels.
//
// Modification : ordre signé core.config.apply {file, sha256, previous_sha256}, le nouveau contenu en pièce jointe. Avant le
// reçu, l'agent revérifie tout (Controler) ; à l'exécution (Appliquer) il garde une copie de l'ancien contenu dans son dossier,
// écrit le nouveau EN PLACE (même inode : un fichier monté seul dans un conteneur, comme les .conf de nginx, ne verrait pas un
// renommage), lance la commande de test déclarée, puis celle de rechargement ; si l'une échoue, il remet l'ancien contenu (en
// place lui aussi) et le recharge. Le résultat signé dit les empreintes avant, voulue et après, et si l'ancien a été remis.
package fichiers

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/manifeste"
)

// Dossier : sous le dossier de l'agent, les copies des contenus remplacés (une par ordre, les 10 dernières par fichier).
const Dossier = "config"

const copiesMax = 10

// SigneMasque : ce que le masquage met à la place d'une valeur. Un contenu qui le porte n'est jamais écrit.
const SigneMasque = "••••"

// Gestionnaire : un par agent.
type Gestionnaire struct {
	Manifeste  *manifeste.Manifeste
	Dossier    string             // dossier de l'agent
	Actions    *actions.Executant // commandes de test et de rechargement (argv dans un service déclaré)
	Secrets    func() []string    // valeurs des secrets connus de l'agent, masquées à la lecture
	Maintenant func() time.Time

	mu sync.Mutex // un geste à la fois par fichier : la place est tenue par l'exécuteur ; ceci protège les copies
}

// Bilan : ce que le résultat signé dit d'une modification (aucun contenu : des empreintes et des sorties masquées).
type Bilan struct {
	ID       string    `json:"id"`
	Path     string    `json:"path"`
	Before   string    `json:"before"`           // empreinte lue juste avant d'écrire
	Wanted   string    `json:"wanted"`           // empreinte signée du nouveau contenu
	After    string    `json:"after,omitempty"`  // empreinte relue à la fin
	Size     int       `json:"size"`             // taille du nouveau contenu
	Test     *Commande `json:"test,omitempty"`   // commande de test (sur le nouveau contenu)
	Reload   *Commande `json:"reload,omitempty"` // commande de rechargement
	Restored bool      `json:"restored"`         // l'ancien contenu a été remis
	Phase    string    `json:"phase"`            // checked, written, tested, reloaded, restored
}

// Commande : une commande lancée par l'agent (argv, code, dernières lignes masquées).
type Commande struct {
	Command  []string `json:"command"`
	ExitCode *int     `json:"exit_code,omitempty"`
	Tail     []string `json:"tail,omitempty"`
	Error    string   `json:"error,omitempty"`
}

// Etat : un fichier dans l'inventaire (« config_files »). Jamais son contenu.
type Etat struct {
	ID          string   `json:"id"`
	Label       string   `json:"label"`
	Description string   `json:"description,omitempty"`
	Path        string   `json:"path"`
	Env         string   `json:"env"`
	Editable    bool     `json:"editable"`
	Test        []string `json:"test,omitempty"`
	Reload      []string `json:"reload,omitempty"`
	Size        int64    `json:"size"`
	SHA256      string   `json:"sha256,omitempty"`
	ModifiedAt  int64    `json:"modified_at,omitempty"`
	InSource    bool     `json:"in_source"` // dans le clone de déploiement (source.path) : suivi par Git, le déploiement exige un arbre propre
	Error       string   `json:"error,omitempty"`
}

// Demande : « config_request » du central.
type Demande struct {
	ID   string `json:"id"`
	File string `json:"file"`
}

// Empreinte : SHA-256 hexadécimal.
func Empreinte(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// Lire : le contenu d'un fichier ordinaire (jamais un lien, un dossier ni un fichier spécial), 64 Kio au plus.
func Lire(chemin string) ([]byte, os.FileInfo, error) {
	fi, err := os.Lstat(chemin)
	if err != nil {
		return nil, nil, err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
		return nil, fi, fmt.Errorf("%s n'est pas un fichier ordinaire (lien, dossier ou fichier spécial) : l'agent n'y touche pas", chemin)
	}
	if fi.Size() > manifeste.FichierTailleMax {
		return nil, fi, fmt.Errorf("%s fait %d octets : plus de %d Kio", chemin, fi.Size(), manifeste.FichierTailleMax>>10)
	}
	f, err := os.Open(chemin)
	if err != nil {
		return nil, fi, err
	}
	defer f.Close()
	fo, err := f.Stat()
	if err != nil || !os.SameFile(fi, fo) {
		return nil, fi, fmt.Errorf("%s a changé pendant la lecture", chemin)
	}
	b, err := io.ReadAll(io.LimitReader(f, manifeste.FichierTailleMax+1))
	if err != nil {
		return nil, fi, err
	}
	if len(b) > manifeste.FichierTailleMax {
		return nil, fi, fmt.Errorf("%s dépasse %d Kio", chemin, manifeste.FichierTailleMax>>10)
	}
	return b, fi, nil
}

// Masquer : le contenu ligne à ligne comme une sortie d'action (blocs PEM, motifs, valeurs des secrets connus) ; vrai si
// quelque chose a été masqué.
func Masquer(b []byte, secrets []string) (string, bool) {
	m := &actions.Masqueur{Secrets: secrets}
	lignes := strings.Split(string(b), "\n")
	change := false
	for i, l := range lignes {
		if x := m.Ligne(l); x != l {
			lignes[i], change = x, true
		}
	}
	return strings.Join(lignes, "\n"), change
}

func (g *Gestionnaire) secrets() []string {
	if g.Secrets == nil {
		return nil
	}
	return g.Secrets()
}

func (g *Gestionnaire) maintenant() time.Time {
	if g.Maintenant != nil {
		return g.Maintenant()
	}
	return time.Now()
}

func dansSource(m *manifeste.Manifeste, chemin string) bool {
	if m.Source == nil || m.Source.Path == "" {
		return false
	}
	rel, err := filepath.Rel(filepath.Clean(m.Source.Path), filepath.Clean(chemin))
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// Inventaire : chaque fichier déclaré, avec sa taille, son empreinte et sa date (jamais son contenu).
func (g *Gestionnaire) Inventaire() []Etat {
	liste := []Etat{}
	for _, f := range g.Manifeste.ConfigFiles {
		e := Etat{ID: f.ID, Label: f.Label, Description: f.Description, Path: f.Path, Env: f.Env, Editable: f.Modifiable(), InSource: dansSource(g.Manifeste, f.Path)}
		if f.Test != nil {
			e.Test = f.Test.Command
		}
		if f.Reload != nil {
			e.Reload = f.Reload.Command
		}
		b, fi, err := Lire(f.Path)
		if err != nil {
			e.Error = err.Error()
		} else {
			e.Size, e.SHA256, e.ModifiedAt = int64(len(b)), Empreinte(b), fi.ModTime().Unix()
		}
		liste = append(liste, e)
	}
	return liste
}

// LireDemande : réponse « config » à une demande de lecture (contenu masqué, empreinte des octets réels).
func (g *Gestionnaire) LireDemande(d Demande) map[string]any {
	rep := map[string]any{"type": "config", "id": d.ID, "file": d.File}
	f := g.Manifeste.FichierNomme(d.File)
	if f == nil {
		rep["error"] = fmt.Sprintf("fichier %q non déclaré dans kantama.yaml", d.File)
		return rep
	}
	b, fi, err := Lire(f.Path)
	if err != nil {
		rep["error"] = actions.Masquer(err.Error())
		return rep
	}
	if !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
		rep["error"] = "fichier binaire ou hors UTF-8 : l'agent ne l'affiche pas"
		return rep
	}
	texte, masque := Masquer(b, g.secrets())
	rep["content"], rep["masked"], rep["sha256"], rep["size"], rep["modified_at"], rep["path"] = texte, masque, Empreinte(b), len(b), fi.ModTime().Unix(), f.Path
	rep["editable"] = f.Modifiable() && !masque
	return rep
}

// ControlerContenu : ce que l'agent exige d'un nouveau contenu, avant toute écriture.
func ControlerContenu(piece []byte, empreinte string) error {
	switch {
	case len(piece) == 0 && empreinte != Empreinte(nil):
		return errors.New("contenu absent : l'ordre signé en porte l'empreinte, la pièce jointe manque")
	case Empreinte(piece) != empreinte:
		return errors.New("le contenu joint n'est pas celui que l'ordre signe (empreinte différente) : rien n'est écrit")
	case len(piece) > manifeste.FichierTailleMax:
		return fmt.Errorf("contenu de %d octets : plus de %d Kio", len(piece), manifeste.FichierTailleMax>>10)
	case !utf8.Valid(piece) || bytes.IndexByte(piece, 0) >= 0:
		return errors.New("contenu hors UTF-8 ou avec un octet nul : rien n'est écrit")
	case bytes.Contains(piece, []byte(SigneMasque)):
		return fmt.Errorf("le contenu porte le signe de masquage %s : une valeur masquée à la lecture serait écrite telle quelle ; rien n'est écrit", SigneMasque)
	}
	return nil
}

// Controler : avant le reçu. Fichier déclaré et modifiable, environnement de l'ordre, contenu joint conforme, fichier actuel
// identique au contenu que le signataire a lu (previous_sha256).
func (g *Gestionnaire) Controler(env string, valeurs map[string]string, piece []byte) error {
	f := g.Manifeste.FichierNomme(valeurs["file"])
	if f == nil || !f.Modifiable() {
		return fmt.Errorf("fichier %q non déclaré, ou sans commande de test (il se lit seulement)", valeurs["file"])
	}
	if f.Env != env {
		return fmt.Errorf("le fichier %s se modifie en %s, pas en %s", f.ID, f.Env, env)
	}
	if err := ControlerContenu(piece, valeurs["sha256"]); err != nil {
		return err
	}
	b, _, err := Lire(f.Path)
	if err != nil {
		return err
	}
	if Empreinte(b) != valeurs["previous_sha256"] {
		return fmt.Errorf("%s a été modifié depuis sa lecture (empreinte différente de celle signée) : relisez-le ; rien n'est écrit", f.Path)
	}
	return nil
}

// ecrireEnPlace : remplace le contenu sans changer d'inode (O_TRUNC), puis synchronise. Jamais à travers un lien.
func ecrireEnPlace(chemin string, contenu []byte) error {
	fi, err := os.Lstat(chemin)
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
		return fmt.Errorf("%s n'est plus un fichier ordinaire : rien n'est écrit", chemin)
	}
	f, err := os.OpenFile(chemin, os.O_WRONLY|os.O_TRUNC, 0)
	if err != nil {
		return err
	}
	if fo, err := f.Stat(); err != nil || !os.SameFile(fi, fo) {
		f.Close()
		return fmt.Errorf("%s a changé pendant l'écriture", chemin)
	}
	if _, err := f.Write(contenu); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// garderCopie : l'ancien contenu, dans le dossier de l'agent (0600), avant toute écriture ; les 10 dernières par fichier.
func (g *Gestionnaire) garderCopie(id, ordre string, b []byte) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	dir := filepath.Join(g.Dossier, Dossier, id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	nom := filepath.Join(dir, fmt.Sprintf("%d-%s.avant", g.maintenant().Unix(), ordre))
	if err := os.WriteFile(nom, b, 0o600); err != nil {
		return err
	}
	entrees, _ := os.ReadDir(dir)
	var noms []string
	for _, e := range entrees {
		if strings.HasSuffix(e.Name(), ".avant") {
			noms = append(noms, e.Name())
		}
	}
	sort.Strings(noms)
	for len(noms) > copiesMax {
		_ = os.Remove(filepath.Join(dir, noms[0]))
		noms = noms[1:]
	}
	return nil
}

func (g *Gestionnaire) lancer(ctx context.Context, ordre, env, nom string, f *manifeste.FichierConfig, r *manifeste.Run, rapport actions.Rapport) (*Commande, error) {
	a := &manifeste.Action{ID: "config." + f.ID + "." + nom, Run: r}
	b, err := g.Actions.Executer(ctx, actions.Demande{OrdreID: ordre, Env: env, Action: a, Valeurs: map[string]string{}}, rapport)
	c := &Commande{Command: b.Commande, ExitCode: b.Code, Tail: b.Fin}
	if len(c.Command) == 0 {
		c.Command = r.Command
	}
	if err != nil {
		c.Error = actions.Masquer(err.Error())
	}
	return c, err
}

// Appliquer : core.config.apply. Copie, écriture en place, test, rechargement ; ancien contenu remis (et rechargé) en cas
// d'échec. Revérifie le fichier juste avant d'écrire (il a pu changer depuis le reçu).
func (g *Gestionnaire) Appliquer(ctx context.Context, ordre, env string, valeurs map[string]string, piece []byte, rapport actions.Rapport) (Bilan, error) {
	f := g.Manifeste.FichierNomme(valeurs["file"])
	b := Bilan{ID: valeurs["file"], Wanted: valeurs["sha256"], Size: len(piece), Phase: "checked"}
	if f == nil {
		return b, fmt.Errorf("fichier %q non déclaré", valeurs["file"])
	}
	b.Path = f.Path
	if err := ControlerContenu(piece, valeurs["sha256"]); err != nil {
		return b, err
	}
	ancien, _, err := Lire(f.Path)
	if err != nil {
		return b, err
	}
	b.Before = Empreinte(ancien)
	if b.Before != valeurs["previous_sha256"] {
		return b, fmt.Errorf("%s a été modifié depuis sa lecture : rien n'est écrit", f.Path)
	}
	if err := g.garderCopie(f.ID, ordre, ancien); err != nil {
		return b, fmt.Errorf("copie de l'ancien contenu impossible : %w ; rien n'est écrit", err)
	}
	rapport(actions.EtapeSortie, fmt.Sprintf("ancien contenu gardé par l'agent (%d octets, %s…)", len(ancien), b.Before[:12]))
	if err := ecrireEnPlace(f.Path, piece); err != nil {
		return b, fmt.Errorf("écriture : %w", err)
	}
	b.Phase = "written"
	rapport(actions.EtapeSortie, fmt.Sprintf("nouveau contenu écrit en place : %s (%d octets, %s…)", f.Path, len(piece), b.Wanted[:12]))
	remettre := func(cause error) error {
		if err := ecrireEnPlace(f.Path, ancien); err != nil {
			return fmt.Errorf("%v ; ET l'ancien contenu n'a pas pu être remis : %v (copie dans le dossier de l'agent)", cause, err)
		}
		b.Restored, b.Phase = true, "restored"
		rapport(actions.EtapeSortie, "ancien contenu remis")
		if f.Reload != nil && b.Reload != nil {
			// Le rechargement a pu prendre une partie de la nouvelle configuration : on recharge l'ancienne.
			if _, err := g.lancer(ctx, ordre, env, "reload", f, f.Reload, rapport); err != nil {
				return fmt.Errorf("%v ; ancien contenu remis, mais son rechargement a échoué : %v", cause, err)
			}
		}
		return cause
	}
	rapport(actions.EtapeSortie, "test : "+strings.Join(f.Test.Command, " "))
	c, err := g.lancer(ctx, ordre, env, "test", f, f.Test, rapport)
	b.Test = c
	if err != nil {
		err = remettre(fmt.Errorf("test refusé (%v) : rien n'est rechargé", err))
		b.After = g.relire(f.Path)
		return b, err
	}
	b.Phase = "tested"
	if f.Reload != nil {
		rapport(actions.EtapeSortie, "rechargement : "+strings.Join(f.Reload.Command, " "))
		c, err := g.lancer(ctx, ordre, env, "reload", f, f.Reload, rapport)
		b.Reload = c
		if err != nil {
			err = remettre(fmt.Errorf("rechargement en échec (%v)", err))
			b.After = g.relire(f.Path)
			return b, err
		}
		b.Phase = "reloaded"
	}
	b.After = g.relire(f.Path)
	if b.After != b.Wanted {
		return b, fmt.Errorf("le contenu relu (%s…) n'est pas celui signé : modifié pendant l'ordre ?", b.After[:min(12, len(b.After))])
	}
	return b, nil
}

func (g *Gestionnaire) relire(chemin string) string {
	b, _, err := Lire(chemin)
	if err != nil {
		return ""
	}
	return Empreinte(b)
}
