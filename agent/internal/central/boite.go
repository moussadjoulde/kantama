package central

// ── File d'envoi (lot H, §46) ────────────────────────────────────────────────
//
// Les exécutions et les relevés durent plus longtemps qu'une connexion : leurs messages passent par cette
// file, vidée par la session en cours et conservée pendant une coupure.
//
// En mémoire (NouvelleBoite : `kantama agent appliquer`, essais) : comme avant le lot H.
//
// Sur le disque (OuvrirBoite, `kantama agent connecter`) : un fichier par élément dans
// <dossier d'état>/file-envoi/, écrit atomiquement (fichier temporaire, synchronisé pour ce qui est signé, puis
// renommé). Relue au démarrage, envoyée dans l'ordre, effacée seulement quand le central en accuse réception
// (« queue_ack ») — s'il l'annonce (« ready » porte `queue: 1`) ; un central plus ancien n'accuse rien : l'élément
// est alors effacé dès qu'il est écrit sur la connexion, comme avant.
//
// Chaque élément porte un numéro (époque de la file + rang croissant) : le central ignore un élément déjà
// traité (rejoué après une coupure entre l'envoi et l'accusé). Une file vide au démarrage prend une nouvelle
// époque : le central sait alors que les rangs repartent.
//
// Taille bornée, priorités (ce qui part en premier quand la place manque, jamais ce qui est signé) :
//   - signé (résultats d'exécution, avis des sauvegardes et des prévisualisations) : JAMAIS écarté ;
//   - dernière mesure des conteneurs et dernier relevé des certificats (un seul de chaque, remplacé) ;
//   - historique des sondes pendant la coupure (borné à MaxSondes, les plus anciennes partent d'abord) ;
//   - lignes du déroulé (les plus anciennes partent d'abord).
// Inventaire et réponses aux journaux ne sont jamais écrits : ils sont refaits à la reconnexion.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// DossierFile : sous-dossier du dossier d'état de l'agent.
const DossierFile = "file-envoi"

// Bornes par défaut (sur le disque comme en mémoire) : ce qui n'est pas signé.
const (
	lignesMax  = 5000     // éléments non signés
	octetsMax  = 32 << 20 // octets non signés
	sondesMax  = 2880     // relevés de sondes gardés pendant une coupure (24 h à 30 s)
	formatFile = "kantama/file-envoi/v1"
)

// Priorités : plus haut = gardé plus longtemps.
const (
	classeTransitoire = -1 // inventaire, journaux : en mémoire seulement, refaits à la reconnexion
	classeDeroule     = 0
	classeSondes      = 1
	classeMesure      = 2
	classeSigne       = 3
)

func classeDe(t any) int {
	switch t {
	case "result", "notice":
		return classeSigne
	case "metrics", "certificates", "security_report":
		return classeMesure
	case "probes":
		return classeSondes
	case "execution":
		return classeDeroule
	}
	return classeTransitoire
}

type element struct {
	n       int64 // 0 : en mémoire seulement (transitoire, ou file en mémoire)
	epoque  string
	classe  int
	msg     map[string]any
	taille  int
	poste   int64 // date du dépôt (secondes)
	envoye  bool  // écrit sur la connexion en cours, en attente d'accusé
	fichier string
}

// EtatFile : ce que la file annonce au central à chaque battement (console : « File d'envoi »).
type EtatFile struct {
	Persistante bool   `json:"persistent"`
	Attente     int    `json:"pending"`
	Signes      int    `json:"signed"`
	Octets      int    `json:"bytes"`
	PlusAncien  int64  `json:"oldest,omitempty"`
	Ecartes     int    `json:"dropped"`
	Erreur      string `json:"error,omitempty"`
}

// Boite : file des messages à envoyer au central.
type Boite struct {
	mu      sync.Mutex
	file    []*element
	signal  chan struct{}
	dossier string // "" : en mémoire
	epoque  string
	suivant int64
	accuse  bool // le central de la session en cours accuse réception
	ecartes int
	erreur  string
	// Bornes (réglables par les essais).
	MaxElements int
	MaxOctets   int
	MaxSondes   int
	Maintenant  func() time.Time
}

// NouvelleBoite crée une file vide, en mémoire.
func NouvelleBoite() *Boite {
	return &Boite{signal: make(chan struct{}, 1), MaxElements: lignesMax, MaxOctets: octetsMax, MaxSondes: sondesMax}
}

type fichierElement struct {
	Format string         `json:"format"`
	Epoque string         `json:"epoch"`
	N      int64          `json:"n"`
	Poste  int64          `json:"posted_at"`
	Msg    map[string]any `json:"message"`
}

// OuvrirBoite ouvre (ou crée) la file écrite dans `dossier` et relit ce qui y attend, dans l'ordre. Un
// élément illisible (écriture interrompue avant le renommage : impossible ; disque abîmé) est mis de côté
// sous le suffixe .illisible, jamais envoyé.
func OuvrirBoite(dossier string) (*Boite, error) {
	b := NouvelleBoite()
	b.dossier = dossier
	if err := os.MkdirAll(dossier, 0o700); err != nil {
		return nil, err
	}
	entrees, err := os.ReadDir(dossier)
	if err != nil {
		return nil, err
	}
	noms := []string{}
	for _, e := range entrees {
		nom := e.Name()
		switch {
		case e.IsDir():
		case strings.HasSuffix(nom, ".tmp"):
			_ = os.Remove(filepath.Join(dossier, nom)) // écriture interrompue : jamais renommée, donc jamais promise
		case strings.HasSuffix(nom, ".json"):
			noms = append(noms, nom)
		}
	}
	sort.Strings(noms)
	for _, nom := range noms {
		c := filepath.Join(dossier, nom)
		data, err := os.ReadFile(c)
		var f fichierElement
		if err != nil || json.Unmarshal(data, &f) != nil || f.Format != formatFile || f.N <= 0 || f.Epoque == "" || f.Msg == nil {
			_ = os.Rename(c, c+".illisible")
			continue
		}
		b.file = append(b.file, &element{n: f.N, epoque: f.Epoque, classe: classeDe(f.Msg["type"]), msg: f.Msg, taille: len(data), poste: f.Poste, fichier: c})
		if f.N >= b.suivant {
			b.suivant = f.N + 1
		}
		b.epoque = f.Epoque
	}
	if len(b.file) == 0 {
		b.epoque, b.suivant = nouvelleEpoque(), 1
	}
	return b, nil
}

func nouvelleEpoque() string {
	x := make([]byte, 8)
	_, _ = rand.Read(x)
	return hex.EncodeToString(x)
}

func (b *Boite) maintenant() time.Time {
	if b.Maintenant != nil {
		return b.Maintenant()
	}
	return time.Now()
}

// Persistante : la file est écrite sur le disque.
func (b *Boite) Persistante() bool { return b.dossier != "" }

// Poster ajoute un message et réveille la session.
func (b *Boite) Poster(m map[string]any) {
	b.mu.Lock()
	b.poster(m)
	b.mu.Unlock()
	select {
	case b.signal <- struct{}{}:
	default:
	}
}

func (b *Boite) poster(m map[string]any) {
	t := m["type"]
	classe := classeDe(t)
	// Mesures et relevés : seul le plus récent attend (une mesure périmée n'apprend rien). Les sondes aussi, sauf
	// sur le disque où leur historique pendant la coupure est gardé (borné) ; un élément déjà parti et en attente
	// d'accusé n'est pas remplacé (il a peut-être été traité).
	if classe == classeMesure || (classe == classeSondes && !b.Persistante()) {
		for i, x := range b.file {
			if x.msg["type"] == t && !x.envoye {
				b.retirer(i)
				break
			}
		}
	}
	e := &element{classe: classe, msg: m, poste: b.maintenant().Unix()}
	if data, err := json.Marshal(m); err == nil {
		e.taille = len(data)
	}
	if b.Persistante() && classe != classeTransitoire {
		e.n, e.epoque = b.suivant, b.epoque
		b.suivant++
		if err := b.ecrire(e); err != nil {
			// Disque plein ou illisible : l'élément reste en mémoire (il partira si l'agent ne redémarre pas).
			b.erreur = err.Error()
			e.fichier = ""
		} else {
			b.erreur = ""
		}
	}
	b.file = append(b.file, e)
	b.borner()
}

// ecrire : fichier temporaire, synchronisé (pour ce qui est signé : il ne doit jamais se perdre), puis renommé.
func (b *Boite) ecrire(e *element) error {
	data, err := json.Marshal(fichierElement{Format: formatFile, Epoque: e.epoque, N: e.n, Poste: e.poste, Msg: e.msg})
	if err != nil {
		return err
	}
	c := filepath.Join(b.dossier, fmt.Sprintf("%020d.json", e.n))
	tmp := c + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if e.classe == classeSigne {
		if err := f.Sync(); err != nil {
			f.Close()
			_ = os.Remove(tmp)
			return err
		}
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, c); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	e.fichier, e.taille = c, len(data)
	return nil
}

// borner applique la politique « file pleine » : jamais ce qui est signé ; d'abord le déroulé le plus ancien,
// puis l'historique des sondes le plus ancien, puis les mesures. Un élément parti et en attente d'accusé n'est
// pas écarté (il a peut-être déjà été traité).
func (b *Boite) borner() {
	sondes := 0
	for _, x := range b.file {
		if x.classe == classeSondes {
			sondes++
		}
	}
	for sondes > b.MaxSondes {
		if !b.ecarter(classeSondes) {
			break
		}
		sondes--
	}
	for {
		n, octets := 0, 0
		for _, x := range b.file {
			if x.classe != classeSigne {
				n++
				octets += x.taille
			}
		}
		if n <= b.MaxElements && octets <= b.MaxOctets {
			return
		}
		if !b.ecarter(classeDeroule) && !b.ecarter(classeSondes) && !b.ecarter(classeMesure) && !b.ecarter(classeTransitoire) {
			return
		}
	}
}

func (b *Boite) ecarter(classe int) bool {
	for i, x := range b.file {
		if x.classe == classe && !x.envoye {
			b.retirer(i)
			b.ecartes++
			return true
		}
	}
	return false
}

func (b *Boite) retirer(i int) {
	if c := b.file[i].fichier; c != "" {
		_ = os.Remove(c)
	}
	b.file = append(b.file[:i], b.file[i+1:]...)
}

// prendre vide la file et renvoie ses messages (exécution par fichier, essais).
func (b *Boite) prendre() []map[string]any {
	b.mu.Lock()
	defer b.mu.Unlock()
	var f []map[string]any
	for _, x := range b.file {
		f = append(f, x.msg)
		if x.fichier != "" {
			_ = os.Remove(x.fichier)
		}
	}
	b.file = nil
	return f
}

// Session : nouvelle connexion. Tout ce qui n'a pas été accusé repart, dans l'ordre ; `accuse` dit si ce central
// accuse réception (sinon un élément est effacé dès qu'il est écrit, comme avant le lot H).
func (b *Boite) Session(accuse bool) {
	b.mu.Lock()
	b.accuse = accuse && b.Persistante()
	for _, x := range b.file {
		x.envoye = false
	}
	b.mu.Unlock()
	select {
	case b.signal <- struct{}{}:
	default:
	}
}

// suivantAEnvoyer : le premier élément pas encore écrit sur cette connexion, et le message à écrire.
func (b *Boite) suivantAEnvoyer() (*element, map[string]any) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, x := range b.file {
		if x.envoye {
			continue
		}
		x.envoye = true
		if x.n == 0 || !b.accuse {
			return x, x.msg
		}
		m := make(map[string]any, len(x.msg)+1)
		for k, v := range x.msg {
			m[k] = v
		}
		m["queue"] = map[string]any{"e": x.epoque, "n": x.n}
		return x, m
	}
	return nil, nil
}

// vider envoie tout ce qui attend ; renvoie l'erreur d'écriture éventuelle (l'élément reste alors à envoyer).
func (b *Boite) vider(ctx context.Context, ecrire func(context.Context, any) error) error {
	for {
		x, m := b.suivantAEnvoyer()
		if x == nil {
			return nil
		}
		if err := ecrire(ctx, m); err != nil {
			b.mu.Lock()
			x.envoye = false
			b.mu.Unlock()
			return err
		}
		b.mu.Lock()
		if x.n == 0 || !b.accuse {
			// Transitoire, ou central sans accusé : parti, effacé.
			for i, y := range b.file {
				if y == x {
					b.retirer(i)
					break
				}
			}
		}
		b.mu.Unlock()
	}
}

// Acquitter : le central a traité (ou reconnu comme déjà traités) les éléments de l'époque `epoque` jusqu'au rang
// `n` compris. Ils sont effacés du disque. Un accusé d'une autre époque ou d'un élément non envoyé est ignoré.
func (b *Boite) Acquitter(epoque string, n int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for i := 0; i < len(b.file); {
		x := b.file[i]
		if x.n > 0 && x.n <= n && x.epoque == epoque && x.envoye {
			b.retirer(i)
			continue
		}
		i++
	}
}

// Etat : éléments en attente (transitoires exclus), signés, octets, date du plus ancien, écartés depuis le démarrage.
func (b *Boite) Etat() EtatFile {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := EtatFile{Persistante: b.Persistante(), Ecartes: b.ecartes, Erreur: b.erreur}
	for _, x := range b.file {
		if x.classe == classeTransitoire {
			continue
		}
		e.Attente++
		e.Octets += x.taille
		if x.classe == classeSigne {
			e.Signes++
		}
		if e.PlusAncien == 0 || x.poste < e.PlusAncien {
			e.PlusAncien = x.poste
		}
	}
	return e
}
