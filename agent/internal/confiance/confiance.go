// Package confiance tient la liste des passkeys autorisées à signer des ordres.
//
// La liste vit sur la machine de l'agent. Le serveur central ne peut pas la
// modifier : un ajout passe par l'ordre core.trust.add, signé par deux passkeys
// déjà de confiance ; un retrait par core.trust.remove, jamais la dernière, signé par min(2, passkeys de
// gouvernance restantes) passkeys qu'il ne retire pas (comme core.member.remove et core.rp.remove : D75).
//
// Équipe (lot B) : chaque passkey appartient à un membre de l'espace. Une passkey
// sans membre est celle du propriétaire (toutes celles d'une liste antérieure au
// lot B) : il signe partout. Un autre membre ne signe que dans les environnements
// que lui donne l'ordre signé core.member.set ; core.member.remove retire toutes
// ses passkeys. C'est l'agent qui applique ces rôles : le central ne peut pas faire
// compter la signature d'un membre que la liste n'autorise pas.
//
// Domaine personnalisé (lot E) : la liste porte aussi les relying parties SUPPLÉMENTAIRES
// (RP ID du domaine d'un client et ses origines exactes), ajoutés seulement par l'ordre
// signé core.rp.add et retirés par core.rp.remove. Le RP ID principal reste celui de la
// politique épinglée à l'enrôlement (central.json) : le central ne peut ni le changer ni
// en ajouter un autre seul.
package confiance

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"

	"kantama/agent/internal/webauthn"
)

var (
	ErrInconnue = errors.New("passkey absente de la liste de confiance")
	ErrDouble   = errors.New("passkey déjà présente")
	ErrDerniere = errors.New("impossible de retirer la dernière passkey")
	// ErrGouvernance : la liste resterait sans aucune passkey capable de signer sa propre confiance
	// (propriétaire, ou membre signataire dans tous les environnements).
	ErrGouvernance = errors.New("plus aucune passkey ne pourrait signer la confiance de l'agent")
	ErrMembre      = errors.New("membre inconnu de la liste de confiance")
	// ErrRole : la passkey appartient à un membre qui ne signe pas dans cet environnement.
	ErrRole = errors.New("membre non signataire")
	// Lot E : relying party (domaine personnalisé) inconnu, déjà présent, ou principal.
	ErrRPInconnu   = errors.New("domaine non autorisé par ordre signé (core.rp.add)")
	ErrRPDouble    = errors.New("domaine déjà autorisé")
	ErrRPPrincipal = errors.New("le domaine principal, épinglé à l'enrôlement, ne s'ajoute ni ne se retire")
)

// RP : relying party supplémentaire (domaine personnalisé, lot E) : son RP ID et les origines exactes d'où
// une assertion est acceptée.
type RP struct {
	RPID    string   `json:"rp_id"`
	Origins []string `json:"origins"`
	AddedAt int64    `json:"added_at"`
}

// MotifMembre : identifiant d'un membre (celui de l'utilisateur au central, opaque pour l'agent).
const MotifMembre = `[A-Za-z0-9_-]{1,32}`

var reMembre = regexp.MustCompile(`^` + MotifMembre + `$`)

// Membre : un membre de l'espace autre que le propriétaire, et les environnements où il signe.
type Membre struct {
	ID    string   `json:"id"`
	Name  string   `json:"name"`
	Sign  []string `json:"sign"`
	SetAt int64    `json:"set_at"`
}

type fichier struct {
	Version int            `json:"version"`
	Keys    []webauthn.Cle `json:"keys"`
	Members []Membre       `json:"members,omitempty"`
	// Lot E : relying parties ajoutés par ordre signé (version 2).
	RelyingParties []RP `json:"relying_parties,omitempty"`
}

// Liste des passkeys de confiance, persistée dans un fichier JSON.
type Liste struct {
	mu      sync.RWMutex
	chemin  string
	cles    []webauthn.Cle
	membres []Membre
	rps     []RP
}

// Charger lit la liste ; un fichier absent donne une liste vide. Version 1 : passkeys seules (toutes au
// propriétaire) ; version 2 (lot B) : passkeys rattachées à des membres, et les membres.
func Charger(chemin string) (*Liste, error) {
	l := &Liste{chemin: chemin}
	data, err := os.ReadFile(chemin)
	if errors.Is(err, os.ErrNotExist) {
		return l, nil
	}
	if err != nil {
		return nil, err
	}
	var f fichier
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, fmt.Errorf("liste de confiance illisible : %w", err)
	}
	if f.Version != 1 && f.Version != 2 {
		return nil, fmt.Errorf("liste de confiance : version %d inconnue", f.Version)
	}
	rpids := map[string]bool{}
	for _, rp := range f.RelyingParties {
		if f.Version < 2 || rpids[rp.RPID] {
			return nil, fmt.Errorf("liste de confiance : domaine %q invalide ou en double", rp.RPID)
		}
		if err := webauthn.ControlerRP(rp.RPID, rp.Origins); err != nil {
			return nil, fmt.Errorf("liste de confiance : %w", err)
		}
		rpids[rp.RPID] = true
	}
	vus := map[string]bool{}
	for _, c := range f.Keys {
		if _, err := c.ClePublique(); err != nil {
			return nil, fmt.Errorf("passkey %q : %w", c.Label, err)
		}
		if vus[c.ID] {
			return nil, fmt.Errorf("%w : %s", ErrDouble, c.ID)
		}
		if c.Member != "" && (f.Version < 2 || !reMembre.MatchString(c.Member)) {
			return nil, fmt.Errorf("passkey %q : membre %q invalide", c.Label, c.Member)
		}
		if c.RPID != "" && !rpids[c.RPID] {
			return nil, fmt.Errorf("passkey %q : %w (%s)", c.Label, ErrRPInconnu, c.RPID)
		}
		vus[c.ID] = true
	}
	ids := map[string]bool{}
	for _, m := range f.Members {
		if f.Version < 2 || !reMembre.MatchString(m.ID) || ids[m.ID] {
			return nil, fmt.Errorf("liste de confiance : membre %q invalide ou en double", m.ID)
		}
		ids[m.ID] = true
	}
	l.cles, l.membres, l.rps = f.Keys, f.Members, f.RelyingParties
	return l, nil
}

// Trouver renvoie la passkey d'identifiant `id`.
func (l *Liste) Trouver(id string) (webauthn.Cle, bool) {
	l.mu.RLock()
	defer l.mu.RUnlock()
	for _, c := range l.cles {
		if c.ID == id {
			return c, true
		}
	}
	return webauthn.Cle{}, false
}

// Chemin renvoie le fichier de la liste.
func (l *Liste) Chemin() string { return l.chemin }

// Taille renvoie le nombre de passkeys.
func (l *Liste) Taille() int {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return len(l.cles)
}

// Cles renvoie une copie de la liste.
func (l *Liste) Cles() []webauthn.Cle {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return append([]webauthn.Cle(nil), l.cles...)
}

// Membres renvoie une copie des membres (hors propriétaire).
func (l *Liste) Membres() []Membre {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return append([]Membre(nil), l.membres...)
}

// Resume : ce que l'agent annonce de sa liste dans l'inventaire (identifiants tronqués à 16 caractères,
// comme le journal du central ; jamais de clé publique).
func (l *Liste) Resume() map[string]any {
	l.mu.RLock()
	defer l.mu.RUnlock()
	cles := make([]map[string]string, 0, len(l.cles))
	for _, c := range l.cles {
		cles = append(cles, map[string]string{"id": c.ID[:min(16, len(c.ID))], "member": c.Member, "label": c.Label})
	}
	membres := append([]Membre{}, l.membres...)
	rps := make([]map[string]any, 0, len(l.rps))
	for _, rp := range l.rps {
		rps = append(rps, map[string]any{"rp_id": rp.RPID, "origins": rp.Origins})
	}
	for i, c := range l.cles {
		if c.RPID != "" {
			cles[i]["rp_id"] = c.RPID
		}
	}
	return map[string]any{"keys": cles, "members": membres, "relying_parties": rps}
}

// RPs renvoie une copie des relying parties supplémentaires.
func (l *Liste) RPs() []RP {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return append([]RP(nil), l.rps...)
}

// PolitiqueDe renvoie la politique contre laquelle vérifier une assertion de la passkey `c` : la politique
// principale (épinglée à l'enrôlement) pour une passkey sans RPID, sinon celle de son relying party, qui doit
// avoir été ajouté par ordre signé. Une passkey d'un domaine retiré ne signe plus rien.
func (l *Liste) PolitiqueDe(c webauthn.Cle, principale webauthn.Politique) (webauthn.Politique, error) {
	if c.RPID == "" {
		return principale, nil
	}
	l.mu.RLock()
	defer l.mu.RUnlock()
	for _, rp := range l.rps {
		if rp.RPID == c.RPID {
			return webauthn.Politique{RPID: rp.RPID, Origines: append([]string(nil), rp.Origins...), ExigerUV: true}, nil
		}
	}
	return webauthn.Politique{}, fmt.Errorf("%w : %s", ErrRPInconnu, c.RPID)
}

// ControlerAjoutRP vérifie, sans rien changer, qu'un relying party peut être ajouté : bien formé, différent
// du principal, pas déjà là.
func (l *Liste) ControlerAjoutRP(rp RP, principal string) error {
	if err := webauthn.ControlerRP(rp.RPID, rp.Origins); err != nil {
		return err
	}
	if rp.RPID == principal {
		return ErrRPPrincipal
	}
	l.mu.RLock()
	defer l.mu.RUnlock()
	for _, x := range l.rps {
		if x.RPID == rp.RPID {
			return ErrRPDouble
		}
	}
	return nil
}

// AjouterRP ajoute un relying party (ordre signé core.rp.add) et enregistre la liste.
func (l *Liste) AjouterRP(rp RP, principal string) error {
	if err := l.ControlerAjoutRP(rp, principal); err != nil {
		return err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	rps := append(append([]RP(nil), l.rps...), rp)
	if err := l.ecrire(l.cles, l.membres, rps); err != nil {
		return err
	}
	l.rps = rps
	return nil
}

func sansRP(cles []webauthn.Cle, membres []Membre, rps []RP, rpid string, envs []string) ([]webauthn.Cle, []RP, int, error) {
	autres := make([]RP, 0, len(rps))
	for _, x := range rps {
		if x.RPID != rpid {
			autres = append(autres, x)
		}
	}
	if len(autres) == len(rps) {
		return nil, nil, 0, ErrRPInconnu
	}
	reste := make([]webauthn.Cle, 0, len(cles))
	for _, c := range cles {
		if c.RPID != rpid {
			reste = append(reste, c)
		}
	}
	switch {
	case len(reste) == 0:
		return nil, nil, 0, ErrDerniere
	case !resteGouvernable(reste, membres, envs):
		return nil, nil, 0, ErrGouvernance
	}
	return reste, autres, len(cles) - len(reste), nil
}

// ControlerRetraitRP vérifie, sans rien changer, qu'un relying party peut être retiré (avec ses passkeys).
func (l *Liste) ControlerRetraitRP(rpid string, envs []string) error {
	l.mu.RLock()
	defer l.mu.RUnlock()
	_, _, _, err := sansRP(l.cles, l.membres, l.rps, rpid, envs)
	return err
}

// RetirerRP retire un relying party et TOUTES les passkeys créées sur lui (elles ne pourraient plus rien
// signer) ; jamais si la liste en restait vide ou ingouvernable. Renvoie le nombre de passkeys retirées.
func (l *Liste) RetirerRP(rpid string, envs []string) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	reste, autres, n, err := sansRP(l.cles, l.membres, l.rps, rpid, envs)
	if err != nil {
		return 0, err
	}
	if err := l.ecrire(reste, l.membres, autres); err != nil {
		return 0, err
	}
	l.cles, l.rps = reste, autres
	return n, nil
}

// Membre renvoie le membre d'identifiant `id`.
func (l *Liste) Membre(id string) (Membre, bool) {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return trouverMembre(l.membres, id)
}

func trouverMembre(membres []Membre, id string) (Membre, bool) {
	for _, m := range membres {
		if m.ID == id {
			return m, true
		}
	}
	return Membre{}, false
}

// gouverne : la passkey peut signer la confiance de l'agent (core.trust.*, core.member.*) : celle du
// propriétaire, ou celle d'un membre signataire dans TOUS les environnements du manifeste. Personne ne
// peut ainsi se donner un droit qu'il n'a pas déjà partout.
func gouverne(c webauthn.Cle, membres []Membre, envs []string) bool {
	if c.Member == "" {
		return true
	}
	m, ok := trouverMembre(membres, c.Member)
	if !ok {
		return false
	}
	for _, e := range envs {
		if !slices.Contains(m.Sign, e) {
			return false
		}
	}
	return true
}

// PeutSigner dit si la passkey `c` peut compter pour un ordre dans `env`. `gouvernance` : l'ordre touche
// la confiance de l'agent (il faut alors signer dans tous les environnements `envs`).
func (l *Liste) PeutSigner(c webauthn.Cle, env string, gouvernance bool, envs []string) error {
	l.mu.RLock()
	defer l.mu.RUnlock()
	if c.Member == "" {
		return nil
	}
	m, ok := trouverMembre(l.membres, c.Member)
	if !ok {
		return fmt.Errorf("%w : la passkey « %s » appartient à un membre sans rôle sur cet agent", ErrRole, c.Label)
	}
	if gouvernance {
		if !gouverne(c, l.membres, envs) {
			return fmt.Errorf("%w : « %s » ne signe pas dans tous les environnements, il ne peut pas signer la confiance de l'agent", ErrRole, m.Name)
		}
		return nil
	}
	if !slices.Contains(m.Sign, env) {
		return fmt.Errorf("%w : « %s » n'est pas signataire en %s", ErrRole, m.Name, env)
	}
	return nil
}

// resteGouvernable : il reste au moins une passkey capable de signer la confiance.
func resteGouvernable(cles []webauthn.Cle, membres []Membre, envs []string) bool {
	for _, c := range cles {
		if gouverne(c, membres, envs) {
			return true
		}
	}
	return false
}

// Ajouter ajoute une passkey et enregistre la liste.
func (l *Liste) Ajouter(c webauthn.Cle) error {
	if _, err := c.ClePublique(); err != nil {
		return err
	}
	if c.Member != "" && !reMembre.MatchString(c.Member) {
		return fmt.Errorf("membre %q invalide", c.Member)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if c.RPID != "" && !slices.ContainsFunc(l.rps, func(x RP) bool { return x.RPID == c.RPID }) {
		return fmt.Errorf("%w : %s", ErrRPInconnu, c.RPID)
	}
	for _, x := range l.cles {
		if x.ID == c.ID {
			return ErrDouble
		}
	}
	nouvelles := append(append([]webauthn.Cle(nil), l.cles...), c)
	if err := l.ecrire(nouvelles, l.membres, l.rps); err != nil {
		return err
	}
	l.cles = nouvelles
	return nil
}

// ControlerRetrait vérifie, sans rien changer, qu'une passkey peut être retirée : connue, pas la dernière,
// et la liste resterait gouvernable.
func (l *Liste) ControlerRetrait(id string, envs []string) error {
	l.mu.RLock()
	defer l.mu.RUnlock()
	_, err := sansCle(l.cles, l.membres, id, envs)
	return err
}

func sansCle(cles []webauthn.Cle, membres []Membre, id string, envs []string) ([]webauthn.Cle, error) {
	reste := make([]webauthn.Cle, 0, len(cles))
	for _, c := range cles {
		if c.ID != id {
			reste = append(reste, c)
		}
	}
	switch {
	case len(reste) == len(cles):
		return nil, ErrInconnue
	case len(reste) == 0:
		return nil, ErrDerniere
	case !resteGouvernable(reste, membres, envs):
		return nil, ErrGouvernance
	}
	return reste, nil
}

// Retirer retire une passkey ; la dernière ne peut jamais l'être, ni celle sans laquelle plus personne ne
// pourrait signer la confiance de l'agent.
func (l *Liste) Retirer(id string, envs []string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	reste, err := sansCle(l.cles, l.membres, id, envs)
	if err != nil {
		return err
	}
	if err := l.ecrire(reste, l.membres, l.rps); err != nil {
		return err
	}
	l.cles = reste
	return nil
}

func avecMembre(membres []Membre, m Membre) []Membre {
	sortie := make([]Membre, 0, len(membres)+1)
	remplace := false
	for _, x := range membres {
		if x.ID == m.ID {
			sortie, remplace = append(sortie, m), true
		} else {
			sortie = append(sortie, x)
		}
	}
	if !remplace {
		sortie = append(sortie, m)
	}
	return sortie
}

// ControlerMembre vérifie, sans rien changer, que le membre peut recevoir ces environnements.
func (l *Liste) ControlerMembre(m Membre, envs []string) error {
	if !reMembre.MatchString(m.ID) {
		return fmt.Errorf("membre %q invalide", m.ID)
	}
	l.mu.RLock()
	defer l.mu.RUnlock()
	if !resteGouvernable(l.cles, avecMembre(l.membres, m), envs) {
		return ErrGouvernance
	}
	return nil
}

// DefinirMembre crée ou remplace un membre (ses environnements de signature).
func (l *Liste) DefinirMembre(m Membre, envs []string) error {
	if !reMembre.MatchString(m.ID) {
		return fmt.Errorf("membre %q invalide", m.ID)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	membres := avecMembre(l.membres, m)
	if !resteGouvernable(l.cles, membres, envs) {
		return ErrGouvernance
	}
	if err := l.ecrire(l.cles, membres, l.rps); err != nil {
		return err
	}
	l.membres = membres
	return nil
}

func sansMembre(cles []webauthn.Cle, membres []Membre, id string, envs []string) ([]webauthn.Cle, []Membre, int, error) {
	reste := make([]webauthn.Cle, 0, len(cles))
	for _, c := range cles {
		if c.Member != id {
			reste = append(reste, c)
		}
	}
	autres := make([]Membre, 0, len(membres))
	for _, m := range membres {
		if m.ID != id {
			autres = append(autres, m)
		}
	}
	retirees := len(cles) - len(reste)
	switch {
	case id == "" || (retirees == 0 && len(autres) == len(membres)):
		return nil, nil, 0, ErrMembre
	case len(reste) == 0:
		return nil, nil, 0, ErrDerniere
	case !resteGouvernable(reste, autres, envs):
		return nil, nil, 0, ErrGouvernance
	}
	return reste, autres, retirees, nil
}

// ControlerRetraitMembre vérifie, sans rien changer, qu'un membre peut être retiré.
func (l *Liste) ControlerRetraitMembre(id string, envs []string) error {
	l.mu.RLock()
	defer l.mu.RUnlock()
	_, _, _, err := sansMembre(l.cles, l.membres, id, envs)
	return err
}

// RetirerMembre retire un membre et TOUTES ses passkeys ; renvoie le nombre de passkeys retirées.
func (l *Liste) RetirerMembre(id string, envs []string) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	reste, autres, n, err := sansMembre(l.cles, l.membres, id, envs)
	if err != nil {
		return 0, err
	}
	if err := l.ecrire(reste, autres, l.rps); err != nil {
		return 0, err
	}
	l.cles, l.membres = reste, autres
	return n, nil
}

// ecrire remplace le fichier de façon atomique (fichier temporaire + renommage). Une liste sans membre ni
// domaine personnalisé reste en version 1 : un agent plus ancien la relirait telle quelle.
func (l *Liste) ecrire(cles []webauthn.Cle, membres []Membre, rps []RP) error {
	f := fichier{Version: 1, Keys: cles, Members: membres, RelyingParties: rps}
	if len(rps) > 0 {
		f.Version = 2
	}
	for _, c := range cles {
		if c.Member != "" {
			f.Version = 2
		}
	}
	if len(membres) > 0 {
		f.Version = 2
	}
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(l.chemin), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(l.chemin), ".confiance-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), l.chemin)
}

// ── Retraits signés (D75, révisée le 2026-11-17) ─────────────────────────────

// Actions qui RETIRENT des passkeys de la liste : core.trust.remove (une passkey), core.member.remove (toutes celles
// d'un membre), core.rp.remove (toutes celles d'un domaine).
const (
	ActionRetraitCle    = "core.trust.remove"
	ActionRetraitMembre = "core.member.remove"
	ActionRetraitRP     = "core.rp.remove"
)

// Retrait : l'action retire des passkeys de la liste de confiance.
func Retrait(action string) bool {
	return action == ActionRetraitCle || action == ActionRetraitMembre || action == ActionRetraitRP
}

// ErrSignaturesRetrait : un retrait signé par trop peu de passkeys restantes, ou par une passkey qu'il retire.
var ErrSignaturesRetrait = errors.New("retrait de la liste de confiance")

// apresRetrait : la liste telle qu'elle serait après le retrait (passkeys et membres restants).
func (l *Liste) apresRetrait(action string, valeurs map[string]string, envs []string) ([]webauthn.Cle, []Membre, error) {
	switch action {
	case ActionRetraitCle:
		reste, err := sansCle(l.cles, l.membres, valeurs["credential_id"], envs)
		return reste, l.membres, err
	case ActionRetraitMembre:
		reste, autres, _, err := sansMembre(l.cles, l.membres, valeurs["member"], envs)
		return reste, autres, err
	case ActionRetraitRP:
		reste, _, _, err := sansRP(l.cles, l.membres, l.rps, valeurs["rp_id"], envs)
		return reste, l.membres, err
	}
	return nil, nil, fmt.Errorf("%q ne retire rien de la liste", action)
}

// signaturesRetrait : un retrait est signé par min(2, passkeys de gouvernance RESTANTES) passkeys distinctes, et
// jamais par une passkey qu'il retire. Une seule passkey de gouvernance ne peut ainsi ni évincer les autres
// (il faut un second appareil de confiance dès qu'il en reste deux), ni se garder seule la liste ; un appareil
// perdu se retire quand même quand il ne reste qu'une passkey capable de gouverner. Une cible inconnue (ou un
// retrait qui laisserait la liste vide ou ingouvernable) n'est pas jugée ici : elle est refusée avant le reçu.
func (l *Liste) signaturesRetrait(action string, valeurs map[string]string, signataires []string, envs []string) error {
	reste, membres, err := l.apresRetrait(action, valeurs, envs)
	if err != nil {
		return nil
	}
	gardes := map[string]bool{}
	gouvernent := 0
	for _, c := range reste {
		gardes[c.ID] = true
		if gouverne(c, membres, envs) {
			gouvernent++
		}
	}
	comptees := 0
	for _, id := range signataires {
		if !gardes[id] {
			if _, connue := trouverCle(l.cles, id); connue {
				return fmt.Errorf("%w : une passkey que cet ordre retire ne le signe pas", ErrSignaturesRetrait)
			}
			continue
		}
		c, _ := trouverCle(reste, id)
		if gouverne(c, membres, envs) {
			comptees++
		}
	}
	if requis := min(2, gouvernent); comptees < requis {
		return fmt.Errorf("%w : %d passkeys distinctes requises (deux dès qu'il reste deux passkeys capables de gouverner l'agent), %d", ErrSignaturesRetrait, requis, comptees)
	}
	return nil
}

func trouverCle(cles []webauthn.Cle, id string) (webauthn.Cle, bool) {
	for _, c := range cles {
		if c.ID == id {
			return c, true
		}
	}
	return webauthn.Cle{}, false
}

// ControlerSignaturesRetrait vérifie, sans rien changer, que les passkeys `signataires` suffisent à ce retrait.
func (l *Liste) ControlerSignaturesRetrait(action string, valeurs map[string]string, signataires []string, envs []string) error {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.signaturesRetrait(action, valeurs, signataires, envs)
}

// RetirerSigne exécute un retrait signé : la règle des signatures est rejugée sous le même verrou que l'écriture
// (une autre modification de la liste a pu passer entre la vérification et l'exécution). Renvoie le nombre de
// passkeys retirées.
func (l *Liste) RetirerSigne(action string, valeurs map[string]string, signataires []string, envs []string) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.signaturesRetrait(action, valeurs, signataires, envs); err != nil {
		return 0, err
	}
	reste, membres, err := l.apresRetrait(action, valeurs, envs)
	if err != nil {
		return 0, err
	}
	rps := l.rps
	if action == ActionRetraitRP {
		_, rps, _, _ = sansRP(l.cles, l.membres, l.rps, valeurs["rp_id"], envs)
	}
	if err := l.ecrire(reste, membres, rps); err != nil {
		return 0, err
	}
	n := len(l.cles) - len(reste)
	l.cles, l.membres, l.rps = reste, membres, rps
	return n, nil
}
