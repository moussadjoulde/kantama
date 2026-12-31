package secrets

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
)

// Lot : les octets exacts préparés par la console (JSON compact). L'ordre signé n'en porte que
// l'empreinte SHA-256 (paramètre « batch ») : le central ne peut ni le modifier ni en substituer un autre.
type Lot struct {
	V       int          `json:"v"`
	Agent   string       `json:"agent"`
	Project string       `json:"project"`
	Env     string       `json:"env"`
	Service string       `json:"service"`
	KeyID   string       `json:"key_id"`
	Base    int          `json:"base"` // révision du fichier que la console a vue : l'agent refuse le lot si elle a changé
	Changes []Changement `json:"changes"`
}

// Changement : « set » (ajout ou remplacement, valeur scellée) ou « unset » (suppression, sans valeur).
type Changement struct {
	Name  string `json:"name"`
	Op    string `json:"op"`
	Value string `json:"value,omitempty"`
}

const (
	// LotMax : octets d'un lot (le central refuse au-delà ; la connexion de l'agent lit 256 Kio par message).
	LotMax = 128 << 10
	// ChangementsMax : changements d'un lot.
	ChangementsMax = 100
)

// MotifNom : nom de variable accepté (lettres ASCII, chiffres, « _ », pas de chiffre en tête).
// Les noms en KANTAMA_ sont réservés à l'agent (KANTAMA_ORDRE marque les commandes, lot 4).
var reNom = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)

// ValiderNom contrôle un nom de variable.
func ValiderNom(n string) error {
	if !reNom.MatchString(n) {
		return fmt.Errorf("nom de variable %q invalide (lettres, chiffres, _ ; 128 caractères au plus)", n)
	}
	if strings.HasPrefix(strings.ToUpper(n), "KANTAMA_") {
		return fmt.Errorf("nom de variable %q réservé (préfixe KANTAMA_)", n)
	}
	return nil
}

// EmpreinteLot : SHA-256 hexadécimal des octets exacts du lot (ce que l'ordre signe).
func EmpreinteLot(octets []byte) string {
	h := sha256.Sum256(octets)
	return hex.EncodeToString(h[:])
}

// ErrLot : lot refusé (avant le reçu : rien n'est écrit).
var ErrLot = errors.New("lot de variables refusé")

// Attendu : ce que l'ordre signé et l'agent imposent au lot.
type Attendu struct {
	Empreinte string // paramètre « batch » de l'ordre signé
	Agent     string // empreinte de cet agent
	Projet    string
	Env       string
	Service   string
	KeyID     string // clé de chiffrement de cet agent
	Revision  int    // révision actuelle du fichier du service
}

// AnalyserLot vérifie les octets reçus contre l'ordre signé, puis leur forme. Il ne déchiffre rien.
func AnalyserLot(octets []byte, a Attendu) (*Lot, error) {
	if len(octets) == 0 {
		return nil, fmt.Errorf("%w : le lot chiffré n'a pas été transmis avec l'ordre", ErrLot)
	}
	if len(octets) > LotMax {
		return nil, fmt.Errorf("%w : plus de %d octets", ErrLot, LotMax)
	}
	// 1. Ces octets sont-ils CEUX que l'ordre signe ? (sinon : substitution par le central)
	if EmpreinteLot(octets) != a.Empreinte {
		return nil, fmt.Errorf("%w : son empreinte diffère de celle de l'ordre signé", ErrLot)
	}
	var l Lot
	if err := ordre.DecoderStrict(octets, &l); err != nil {
		return nil, fmt.Errorf("%w : %v", ErrLot, err)
	}
	switch {
	case l.V != 1:
		return nil, fmt.Errorf("%w : version %d", ErrLot, l.V)
	case l.Agent != a.Agent || l.Project != a.Projet || l.Env != a.Env || l.Service != a.Service:
		return nil, fmt.Errorf("%w : agent, projet, environnement ou service différents de l'ordre", ErrLot)
	case l.KeyID != a.KeyID:
		return nil, fmt.Errorf("%w : chiffré pour la clé %s, celle de cet agent est %s (préparez-le à nouveau)", ErrLot, l.KeyID, a.KeyID)
	case l.Base != a.Revision:
		return nil, fmt.Errorf("%w : les variables ont changé depuis sa préparation (révision %d, lot préparé sur la %d)", ErrLot, a.Revision, l.Base)
	case len(l.Changes) == 0 || len(l.Changes) > ChangementsMax:
		return nil, fmt.Errorf("%w : de 1 à %d changements", ErrLot, ChangementsMax)
	}
	vus := map[string]bool{}
	for _, c := range l.Changes {
		if err := ValiderNom(c.Name); err != nil {
			return nil, fmt.Errorf("%w : %v", ErrLot, err)
		}
		if vus[c.Name] {
			return nil, fmt.Errorf("%w : %s apparaît deux fois", ErrLot, c.Name)
		}
		vus[c.Name] = true
		switch c.Op {
		case "set":
			if c.Value == "" {
				return nil, fmt.Errorf("%w : %s sans valeur", ErrLot, c.Name)
			}
		case "unset":
			if c.Value != "" {
				return nil, fmt.Errorf("%w : suppression de %s avec une valeur", ErrLot, c.Name)
			}
		default:
			return nil, fmt.Errorf("%w : opération %q", ErrLot, c.Op)
		}
	}
	return &l, nil
}

// Prepare : un lot vérifié ET déchiffré, gardé en mémoire entre le reçu et l'écriture.
type Prepare struct {
	Env, Service string
	Base         int
	Valeurs      map[string]string // set
	Retraits     []string          // unset
}

// Noms : variables écrites, triées.
func (p *Prepare) Noms() []string {
	n := make([]string, 0, len(p.Valeurs))
	for k := range p.Valeurs {
		n = append(n, k)
	}
	sort.Strings(n)
	return n
}

// Dechiffrer ouvre chaque valeur du lot avec la clé de l'agent. Une seule valeur indéchiffrable ou
// invalide fait refuser tout le lot : rien n'est appliqué à moitié.
func (c *Cle) Dechiffrer(l *Lot) (*Prepare, error) {
	p := &Prepare{Env: l.Env, Service: l.Service, Base: l.Base, Valeurs: map[string]string{}}
	for _, ch := range l.Changes {
		if ch.Op == "unset" {
			p.Retraits = append(p.Retraits, ch.Name)
			continue
		}
		scelle, err := webauthn.Decoder64(ch.Value)
		if err != nil {
			return nil, fmt.Errorf("%w : valeur de %s illisible", ErrLot, ch.Name)
		}
		clair, err := c.Ouvrir(Contexte{Agent: l.Agent, Projet: l.Project, Env: l.Env, Service: l.Service, Nom: ch.Name}, scelle)
		if err != nil {
			return nil, fmt.Errorf("%w : valeur de %s indéchiffrable (autre clé, autre variable, ou octets modifiés)", ErrLot, ch.Name)
		}
		if err := ValiderValeur(clair); err != nil {
			return nil, fmt.Errorf("%w : valeur de %s : %v", ErrLot, ch.Name, err)
		}
		p.Valeurs[ch.Name] = string(clair)
	}
	sort.Strings(p.Retraits)
	return p, nil
}

// Coffre : la clé et le magasin d'un agent, réunis pour préparer un lot.
type Coffre struct {
	Cle     *Cle
	Magasin *Magasin
	Agent   string // empreinte de l'agent
}

// Preparer vérifie un lot reçu avec un ordre core.secrets.apply accepté (empreinte signée, agent,
// projet, environnement, service, clé, révision) puis le déchiffre. Appelé AVANT le reçu : un lot
// refusé donne un reçu « refused », et rien n'est écrit.
func (c *Coffre) Preparer(octets []byte, empreinte, projet, env, service string) (*Prepare, error) {
	rev, err := c.Magasin.Revision(env, service)
	if err != nil {
		return nil, err
	}
	l, err := AnalyserLot(octets, Attendu{Empreinte: empreinte, Agent: c.Agent, Projet: projet, Env: env, Service: service, KeyID: c.Cle.ID(), Revision: rev})
	if err != nil {
		return nil, err
	}
	return c.Cle.Dechiffrer(l)
}
