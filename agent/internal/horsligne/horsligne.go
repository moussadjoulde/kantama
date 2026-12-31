// Package horsligne : transport des ordres signés PAR FICHIER, quand le serveur ne joint pas le central
// (lot G, formule Entreprise ; protocole central ↔ agent §45).
//
// La console télécharge un ordre dont toutes les signatures sont réunies (fichier `.kantama-ordre`) ;
// sur le serveur, `kantama agent appliquer FICHIER` le vérifie exactement comme un ordre reçu par la
// connexion, l'exécute, et écrit un rapport signé (reçu, résultat, déroulé) :
//   - à côté du fichier, pour l'exploitant (`FICHIER.recu.json`) ;
//   - dans la boîte « à remonter » du dossier d'état, que la connexion envoie au central à son retour et
//     efface à l'accusé de réception.
//
// Rien de ce fichier n'est cru sur parole : seule l'enveloppe compte (octets signés + assertions WebAuthn),
// les autres champs ne servent qu'à l'affichage. Le rapport est signé par l'identité de l'agent (domaines
// « reçu » et « résultat ») : le central ne peut ni le fabriquer ni le modifier.
package horsligne

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
)

// Formats.
const (
	FormatOrdre   = "kantama/ordre-hors-ligne/v1"
	FormatRapport = "kantama/recu-hors-ligne/v1"
	// Extension conseillée du fichier téléchargé depuis la console.
	Extension = ".kantama-ordre"
	// DossierBoite : sous-dossier du dossier d'état, rapports à remonter au central.
	DossierBoite = "hors-ligne"
	tailleMax    = 256 << 10
)

var reID = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// Fichier : le contenu d'un fichier `.kantama-ordre`.
type Fichier struct {
	Format   string          `json:"format"`
	Envelope json.RawMessage `json:"envelope"`
	// Informatif (non signé) : pour que l'exploitant sache ce qu'il remet avant de le remettre.
	OrderID    string `json:"order_id"`
	Agent      string `json:"agent"`
	Project    string `json:"project"`
	Env        string `json:"env"`
	Action     string `json:"action"`
	ExpiresAt  int64  `json:"expires_at"`
	ExportedAt int64  `json:"exported_at"`
}

// Lire décode un fichier `.kantama-ordre` (JSON strict : champ inconnu refusé).
func Lire(chemin string) (*Fichier, error) {
	data, err := os.ReadFile(chemin)
	if err != nil {
		return nil, err
	}
	if len(data) > tailleMax {
		return nil, errors.New("fichier trop grand pour un ordre")
	}
	var f Fichier
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&f); err != nil {
		return nil, fmt.Errorf("fichier d'ordre illisible : %w", err)
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errors.New("fichier d'ordre illisible : données après l'objet")
	}
	if f.Format != FormatOrdre {
		return nil, fmt.Errorf("format %q inconnu (attendu %s)", f.Format, FormatOrdre)
	}
	if len(f.Envelope) == 0 {
		return nil, errors.New("fichier d'ordre sans enveloppe")
	}
	return &f, nil
}

// Ligne : une ligne du déroulé (informative, non signée, comme par la connexion).
type Ligne struct {
	Seq  int    `json:"seq"`
	At   int64  `json:"at"`
	Step string `json:"step"`
	Line string `json:"line"`
}

// Rapport : ce que l'agent a fait d'un ordre remis par fichier. Reçu et résultat sont les octets signés
// par l'agent (base64url) avec leur signature Ed25519, exactement comme par la connexion, avec « via: file ».
type Rapport struct {
	Format           string  `json:"format"`
	OrderID          string  `json:"order_id"`
	Receipt          string  `json:"receipt"`
	ReceiptSignature string  `json:"receipt_signature"`
	Result           string  `json:"result,omitempty"`
	ResultSignature  string  `json:"result_signature,omitempty"`
	Lines            []Ligne `json:"lines,omitempty"`
}

// Boite : rapports à remonter, un fichier par ordre.
type Boite struct {
	Dossier string
}

// NouvelleBoite : <dossier d'état>/hors-ligne.
func NouvelleBoite(dossierEtat string) *Boite {
	return &Boite{Dossier: filepath.Join(dossierEtat, DossierBoite)}
}

func (b *Boite) chemin(id string) (string, error) {
	if !reID.MatchString(id) {
		return "", errors.New("identifiant d'ordre invalide")
	}
	return filepath.Join(b.Dossier, id+".json"), nil
}

// Deposer écrit le rapport (atomiquement). Un rapport déjà présent pour cet ordre est gardé : le premier
// fait foi (un second passage du même fichier n'est qu'un refus « déjà exécuté », remonté sous un autre nom).
func (b *Boite) Deposer(r Rapport) error {
	if err := os.MkdirAll(b.Dossier, 0o700); err != nil {
		return err
	}
	nom := r.OrderID
	c, err := b.chemin(nom)
	if err != nil {
		return err
	}
	if _, err := os.Stat(c); err == nil {
		// Rapport suivant du même ordre (refus) : suffixe numéroté, borné.
		for i := 2; i < 100; i++ {
			c = filepath.Join(b.Dossier, fmt.Sprintf("%s.%d.json", nom, i))
			if _, err := os.Stat(c); errors.Is(err, os.ErrNotExist) {
				break
			}
		}
	}
	data, _ := json.MarshalIndent(r, "", "  ")
	tmp := c + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, c)
}

// Lister : rapports en attente, dans l'ordre des noms (illisibles ignorés).
func (b *Boite) Lister() []Rapport {
	entrees, err := os.ReadDir(b.Dossier)
	if err != nil {
		return nil
	}
	noms := []string{}
	for _, e := range entrees {
		if !e.IsDir() && filepath.Ext(e.Name()) == ".json" {
			noms = append(noms, e.Name())
		}
	}
	sort.Strings(noms)
	var sortie []Rapport
	for _, n := range noms {
		data, err := os.ReadFile(filepath.Join(b.Dossier, n))
		if err != nil {
			continue
		}
		var r Rapport
		if json.Unmarshal(data, &r) == nil && r.Format == FormatRapport && reID.MatchString(r.OrderID) {
			sortie = append(sortie, r)
		}
	}
	return sortie
}

// Retirer efface le rapport d'un ordre dont le central accuse réception : celui dont le reçu a pour
// SHA-256 `recuSHA256` (hexadécimal). Les autres rapports du même ordre restent à remonter.
func (b *Boite) Retirer(id, recuSHA256 string) {
	if !reID.MatchString(id) {
		return
	}
	candidats, _ := filepath.Glob(filepath.Join(b.Dossier, id+"*.json"))
	for _, c := range candidats {
		base := filepath.Base(c)
		if base != id+".json" && !regexp.MustCompile(`^`+regexp.QuoteMeta(id)+`\.[0-9]+\.json$`).MatchString(base) {
			continue
		}
		data, err := os.ReadFile(c)
		if err != nil {
			continue
		}
		var r Rapport
		if json.Unmarshal(data, &r) != nil || r.OrderID != id {
			continue
		}
		if octets, err := base64.RawURLEncoding.DecodeString(r.Receipt); err == nil {
			h := sha256.Sum256(octets)
			if hex.EncodeToString(h[:]) == recuSHA256 {
				_ = os.Remove(c)
			}
		}
	}
}

// Ecrire enregistre le rapport pour l'exploitant, à côté du fichier remis (indenté, lisible).
func Ecrire(chemin string, r Rapport) error {
	data, _ := json.MarshalIndent(r, "", "  ")
	return os.WriteFile(chemin, append(data, '\n'), 0o600)
}
