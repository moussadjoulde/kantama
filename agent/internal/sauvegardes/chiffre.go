package sauvegardes

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"strings"
)

// Format d'une sauvegarde chiffrée (fichier « .ksv ») — docs/protocole-central-agent.md §11.3.
//
//	en-tête (77 octets, en clair, authentifié) : "KSV" ‖ 0x01 ‖ clé publique éphémère P-256 (65) ‖ préfixe de nonce (8)
//	puis des blocs : longueur du chiffré (u32, gros-boutiste) ‖ AES-256-GCM(bloc de 64 Kio au plus)
//
//	secret partagé = ECDH(éphémère, clé de chiffrement de l'agent)        — la clé du lot « secrets »
//	clé AES        = HKDF-SHA256(secret, sel = éphémère ‖ clé de l'agent,
//	                             info = "kantama/sauvegarde/v1" ‖ 0 ‖ agent ‖ 0 ‖ projet ‖ 0 ‖ nom, 32 octets)
//	nonce du bloc i = préfixe (8) ‖ i (u32)
//	données associées du bloc i = en-tête ‖ i (u64) ‖ 1 si c'est le dernier bloc, 0 sinon
//
// Une paire éphémère par sauvegarde : aucune clé de fichier n'est stockée. Le numéro de bloc et le
// marqueur « dernier » empêchent de réordonner, de dupliquer ou de tronquer un fichier sans que la
// lecture échoue ; l'en-tête est authentifié par chaque bloc ; le contexte (agent, projet, nom) empêche
// de présenter le fichier d'une sauvegarde comme celui d'une autre.
const (
	DomaineSauvegarde = "kantama/sauvegarde/v1"
	tailleBloc        = 64 << 10
	tailleEnTete      = 4 + 65 + 8
	tailleEtiquette   = 16
)

var magique = []byte{'K', 'S', 'V', 0x01}

// ErrIllisible : fichier altéré, tronqué, ou chiffré pour une autre clé ou une autre sauvegarde.
var ErrIllisible = errors.New("sauvegarde illisible")

// Cle : la paire d'échange de l'agent (secrets.Cle). La clé privée ne quitte jamais le serveur.
type Cle interface {
	Publique() []byte
	Partage(publique []byte) ([]byte, error)
}

// Contexte : à quoi un fichier est attaché.
type Contexte struct{ Agent, Projet, Nom string }

func (c Contexte) info() []byte {
	return []byte(strings.Join([]string{DomaineSauvegarde, c.Agent, c.Projet, c.Nom}, "\x00"))
}

func aead(partage, eph, agent []byte, ctx Contexte) (cipher.AEAD, error) {
	k, err := hkdf.Key(sha256.New, partage, append(append([]byte{}, eph...), agent...), string(ctx.info()), 32)
	if err != nil {
		return nil, err
	}
	b, err := aes.NewCipher(k)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(b)
}

// Chiffreur : io.WriteCloser qui chiffre ce qu'on lui écrit, bloc par bloc ; Close écrit le dernier bloc.
type Chiffreur struct {
	dst    io.Writer
	gcm    cipher.AEAD
	entete []byte
	tampon []byte
	n      uint32
	ferme  bool
}

// NouveauChiffreur écrit l'en-tête dans dst et renvoie le chiffreur, pour la clé publique `agent`.
func NouveauChiffreur(dst io.Writer, agent []byte, ctx Contexte) (*Chiffreur, error) {
	pubAgent, err := ecdh.P256().NewPublicKey(agent)
	if err != nil {
		return nil, err
	}
	eph, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	partage, err := eph.ECDH(pubAgent)
	if err != nil {
		return nil, err
	}
	eb := eph.PublicKey().Bytes()
	gcm, err := aead(partage, eb, agent, ctx)
	if err != nil {
		return nil, err
	}
	entete := append(append(append([]byte{}, magique...), eb...), make([]byte, 8)...)
	if _, err := rand.Read(entete[4+65:]); err != nil {
		return nil, err
	}
	if _, err := dst.Write(entete); err != nil {
		return nil, err
	}
	return &Chiffreur{dst: dst, gcm: gcm, entete: entete, tampon: make([]byte, 0, tailleBloc)}, nil
}

func nonceDe(entete []byte, n uint32) []byte {
	nonce := make([]byte, 12)
	copy(nonce, entete[4+65:])
	binary.BigEndian.PutUint32(nonce[8:], n)
	return nonce
}

func associees(entete []byte, n uint32, dernier bool) []byte {
	a := make([]byte, 0, len(entete)+9)
	a = append(a, entete...)
	a = binary.BigEndian.AppendUint64(a, uint64(n))
	if dernier {
		return append(a, 1)
	}
	return append(a, 0)
}

func (c *Chiffreur) bloc(dernier bool) error {
	if c.n == ^uint32(0) {
		return errors.New("sauvegarde trop grande")
	}
	scelle := c.gcm.Seal(nil, nonceDe(c.entete, c.n), c.tampon, associees(c.entete, c.n, dernier))
	var l [4]byte
	binary.BigEndian.PutUint32(l[:], uint32(len(scelle)))
	if _, err := c.dst.Write(l[:]); err != nil {
		return err
	}
	if _, err := c.dst.Write(scelle); err != nil {
		return err
	}
	clear(c.tampon) // le clair ne reste pas en mémoire plus que nécessaire
	c.tampon = c.tampon[:0]
	c.n++
	return nil
}

// Write : un bloc plein n'est scellé qu'à l'arrivée de la suite (il n'est peut-être pas le dernier).
func (c *Chiffreur) Write(p []byte) (int, error) {
	if c.ferme {
		return 0, errors.New("chiffreur fermé")
	}
	n := len(p)
	for len(p) > 0 {
		if len(c.tampon) == tailleBloc {
			if err := c.bloc(false); err != nil {
				return n - len(p), err
			}
		}
		k := min(tailleBloc-len(c.tampon), len(p))
		c.tampon = append(c.tampon, p[:k]...)
		p = p[k:]
	}
	return n, nil
}

// Close scelle le dernier bloc (éventuellement vide). Ne ferme pas dst.
func (c *Chiffreur) Close() error {
	if c.ferme {
		return nil
	}
	c.ferme = true
	return c.bloc(true)
}

// Dechiffreur : io.Reader du clair d'un fichier chiffré ; toute altération donne ErrIllisible.
type Dechiffreur struct {
	src     io.Reader
	gcm     cipher.AEAD
	entete  []byte
	n       uint32
	clair   []byte
	fini    bool
	err     error
	lecture []byte
}

// NouveauDechiffreur lit l'en-tête de src et prépare la lecture avec la clé de l'agent.
func NouveauDechiffreur(src io.Reader, cle Cle, ctx Contexte) (*Dechiffreur, error) {
	entete := make([]byte, tailleEnTete)
	if _, err := io.ReadFull(src, entete); err != nil || !bytes.Equal(entete[:4], magique) {
		return nil, fmt.Errorf("%w : en-tête", ErrIllisible)
	}
	partage, err := cle.Partage(entete[4 : 4+65])
	if err != nil {
		return nil, fmt.Errorf("%w : clé éphémère", ErrIllisible)
	}
	gcm, err := aead(partage, entete[4:4+65], cle.Publique(), ctx)
	if err != nil {
		return nil, err
	}
	return &Dechiffreur{src: src, gcm: gcm, entete: entete, lecture: make([]byte, tailleBloc+tailleEtiquette)}, nil
}

func (d *Dechiffreur) suivant() error {
	var l [4]byte
	if _, err := io.ReadFull(d.src, l[:]); err != nil {
		return fmt.Errorf("%w : fichier tronqué (bloc %d)", ErrIllisible, d.n)
	}
	t := binary.BigEndian.Uint32(l[:])
	if t < tailleEtiquette || t > tailleBloc+tailleEtiquette {
		return fmt.Errorf("%w : bloc %d de taille invalide", ErrIllisible, d.n)
	}
	b := d.lecture[:t]
	if _, err := io.ReadFull(d.src, b); err != nil {
		return fmt.Errorf("%w : fichier tronqué (bloc %d)", ErrIllisible, d.n)
	}
	nonce := nonceDe(d.entete, d.n)
	// Un bloc s'ouvre soit comme « dernier », soit comme « pas dernier » : le marqueur est authentifié.
	if clair, err := d.gcm.Open(d.clair[:0], nonce, b, associees(d.entete, d.n, false)); err == nil {
		d.clair = clair
	} else if clair, err := d.gcm.Open(d.clair[:0], nonce, b, associees(d.entete, d.n, true)); err == nil {
		d.clair, d.fini = clair, true
		var x [1]byte
		if k, _ := d.src.Read(x[:]); k > 0 {
			return fmt.Errorf("%w : données après le dernier bloc", ErrIllisible)
		}
	} else {
		return fmt.Errorf("%w : bloc %d altéré", ErrIllisible, d.n)
	}
	d.n++
	return nil
}

// Read renvoie le clair au fil des blocs ; io.EOF seulement après le dernier bloc authentifié.
func (d *Dechiffreur) Read(p []byte) (int, error) {
	for len(d.clair) == 0 {
		if d.err != nil {
			return 0, d.err
		}
		if d.fini {
			return 0, io.EOF
		}
		if err := d.suivant(); err != nil {
			d.err = err
			return 0, err
		}
	}
	k := copy(p, d.clair)
	d.clair = d.clair[k:]
	return k, nil
}
