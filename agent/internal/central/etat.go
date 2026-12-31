// Package central relie l'agent au serveur central (docs/protocole-central-agent.md) :
// enrôlement par code à usage unique, puis connexion WebSocket sortante qui reçoit
// les ordres signés et renvoie des reçus signés.
//
// Le central est aveugle : l'agent vérifie chaque ordre contre SA liste de
// confiance avant toute chose ; le central ne fait que transporter.
package central

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"kantama/agent/internal/webauthn"
)

// Politique WebAuthn remise par le central à l'approbation (rp_id, origines).
type Politique struct {
	RPID    string   `json:"rp_id"`
	Origins []string `json:"origins"`
}

// Webauthn convertit la politique pour le vérificateur ; l'UV est toujours exigé.
func (p Politique) Webauthn() webauthn.Politique {
	return webauthn.Politique{RPID: p.RPID, Origines: p.Origins, ExigerUV: true}
}

// Etat persisté dans central.json après l'enrôlement.
type Etat struct {
	Central string    `json:"central"`
	AgentID string    `json:"agent_id"`
	Policy  Politique `json:"policy"`
}

// ErrNonEnrole : pas de central.json, l'agent doit d'abord être enrôlé.
var ErrNonEnrole = errors.New("agent non enrôlé : lancez d'abord « kantama agent enroler »")

// FichierEtat et FichierConfiance : noms des fichiers dans le dossier d'état.
const (
	FichierEtat      = "central.json"
	FichierConfiance = "confiance.json"
)

// ChargerEtat lit central.json.
func ChargerEtat(dossier string) (*Etat, error) {
	data, err := os.ReadFile(filepath.Join(dossier, FichierEtat))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNonEnrole
	}
	if err != nil {
		return nil, err
	}
	var e Etat
	if err := json.Unmarshal(data, &e); err != nil {
		return nil, fmt.Errorf("central.json illisible : %w", err)
	}
	if e.AgentID == "" || e.Central == "" {
		return nil, errors.New("central.json incomplet")
	}
	return &e, nil
}

// EnregistrerEtat écrit central.json de façon atomique (0600).
func EnregistrerEtat(dossier string, e *Etat) error {
	data, err := json.MarshalIndent(e, "", "  ")
	if err != nil {
		return err
	}
	return ecrireAtomique(filepath.Join(dossier, FichierEtat), data)
}

func ecrireAtomique(chemin string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(chemin), 0o700); err != nil {
		return err
	}
	tmp := chemin + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, chemin)
}

// normaliser retire la barre finale d'une URL de central.
func normaliser(url string) string { return strings.TrimRight(url, "/") }
