package sauvegardes

import (
	"context"
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Copies hors site — docs/protocole-central-agent.md §11.7.
//
// Après chaque sauvegarde réussie déclarant `offsite`, l'agent relit sa copie locale (empreinte vérifiée), la
// déchiffre avec SA clé et la rechiffre au fil de l'eau pour la CLÉ DE SECOURS (même format .ksv, contexte
// « kantama/hors-site ‖ projet ‖ nom »), dans un fichier temporaire 0600, puis la dépose dans le bucket sous
// <prefix>/<projet>/<nom>/<id>.ksv et relit la taille déposée. Rien en clair ne touche le disque ni le réseau.
// La clé privée de secours n'est jamais sur le serveur : elle seule ouvre la copie (kantama secours dechiffrer).
// Un échec d'envoi ne fait pas échouer la sauvegarde : il est gardé, montré, et retenté toutes les heures.

// AgentSecours : champ « agent » du contexte de chiffrement des copies hors site (le fichier se déchiffre
// sans le serveur, donc sans l'empreinte de son agent).
const AgentSecours = "kantama/hors-site"

const (
	delaiEnvoi        = time.Hour
	reessaiHorsSite   = time.Hour
	extensionHorsSite = ".hs" + partiel
)

// Envoi : la copie hors site d'une sauvegarde (métadonnées).
type Envoi struct {
	Target     string `json:"target"`
	Key        string `json:"key,omitempty"`
	At         int64  `json:"at"`
	Size       int64  `json:"size,omitempty"`
	SHA256     string `json:"sha256,omitempty"` // empreinte du fichier déposé (chiffré pour la clé de secours)
	DurationMs int64  `json:"duration_ms"`
	Status     string `json:"status"` // succeeded, failed
	Error      string `json:"error,omitempty"`
	BackupID   string `json:"backup_id"`
}

// ContexteSecours : contexte de chiffrement d'une copie hors site.
func ContexteSecours(projet, nom string) Contexte {
	return Contexte{Agent: AgentSecours, Projet: projet, Nom: nom}
}

// CleSecours : la paire de secours, côté restauration (jamais sur le serveur de l'agent).
type CleSecours struct{ p *ecdh.PrivateKey }

// NouvelleCleSecours : une paire P-256 neuve (kantama secours generer).
func NouvelleCleSecours() (*CleSecours, error) {
	p, err := ecdh.P256().GenerateKey(nil)
	if err != nil {
		return nil, err
	}
	return &CleSecours{p: p}, nil
}

// LireCleSecours : clé privée (scalaire P-256, base64url) telle que la console la montre.
func LireCleSecours(s string) (*CleSecours, error) {
	s = strings.TrimRight(strings.TrimSpace(s), "=")
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, errors.New("clé de secours illisible (base64url attendu)")
	}
	p, err := ecdh.P256().NewPrivateKey(b)
	if err != nil {
		return nil, errors.New("clé de secours invalide (scalaire P-256 attendu)")
	}
	return &CleSecours{p: p}, nil
}

func (c *CleSecours) Publique() []byte { return c.p.PublicKey().Bytes() }

func (c *CleSecours) Partage(publique []byte) ([]byte, error) {
	pub, err := ecdh.P256().NewPublicKey(publique)
	if err != nil {
		return nil, err
	}
	return c.p.ECDH(pub)
}

// Privee / PubliqueTexte : formes base64url (sans remplissage) des deux moitiés.
func (c *CleSecours) Privee() string { return base64.RawURLEncoding.EncodeToString(c.p.Bytes()) }
func (c *CleSecours) PubliqueTexte() string {
	return base64.RawURLEncoding.EncodeToString(c.Publique())
}

// CleObjet : où la copie est rangée dans le bucket.
func CleObjet(h *manifeste.HorsSite, projet, nom, id string) string {
	return path.Join(h.Prefix, projet, nom, id+extension)
}

func (g *Gestionnaire) secret(h *manifeste.HorsSite) (string, bool) {
	if g.Secret == nil {
		return "", false
	}
	v, ok := g.Secret(h.Env, h.Name, h.Secret)
	return v, ok && v != ""
}

func (g *Gestionnaire) stockage(h *manifeste.HorsSite, secret string) *S3 {
	return &S3{Endpoint: h.Endpoint, Region: h.RegionOuDefaut(), Bucket: h.Bucket, AccessKey: h.AccessKeyID, Secret: secret,
		Client: g.ClientHTTP, Maintenant: g.Maintenant}
}

// copierHorsSite : rechiffre la copie locale pour la clé de secours et la dépose. Ne prend pas g.mu.
func (g *Gestionnaire) copierHorsSite(ctx context.Context, b *manifeste.Backup, c Copie, rapport Rapport) Envoi {
	h := g.Manifeste.HorsSiteNomme(b.Offsite)
	debut := g.maintenant()
	e := Envoi{Target: b.Offsite, At: debut.Unix(), Status: "succeeded", BackupID: c.ID}
	fin := func(err error) Envoi {
		e.DurationMs = g.maintenant().Sub(debut).Milliseconds()
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				err = fmt.Errorf("délai de l'envoi dépassé (%s)", delaiEnvoi)
			}
			e.Status, e.Error = "failed", g.masquer(err.Error())
			rapport("hors site", "copie hors site en échec : "+e.Error)
		}
		return e
	}
	if h == nil {
		return fin(fmt.Errorf("destination hors site %q inconnue", b.Offsite))
	}
	secret, ok := g.secret(h)
	if !ok {
		return fin(fmt.Errorf("clé secrète absente : saisissez la variable %s (page Variables, cible %s)", h.Secret, h.Name))
	}
	ctx, annuler := context.WithTimeout(ctx, delaiEnvoi)
	defer annuler()
	dir := g.DossierDe(b.Name)
	source := filepath.Join(dir, c.ID+extension)
	if emp, err := fichierEmpreinte(source); err != nil {
		return fin(fmt.Errorf("copie locale illisible : %w", err))
	} else if emp != c.SHA256 {
		return fin(errors.New("copie locale modifiée depuis la sauvegarde (empreinte différente) : rien n'est envoyé"))
	}
	tmp := filepath.Join(dir, c.ID+extensionHorsSite)
	defer os.Remove(tmp)
	taille, emp, err := g.rechiffrer(source, tmp, b.Name, h)
	if err != nil {
		return fin(err)
	}
	e.Key, e.Size, e.SHA256 = CleObjet(h, g.Manifeste.Project.Name, b.Name, c.ID), taille, emp
	f, err := os.Open(tmp)
	if err != nil {
		return fin(err)
	}
	defer f.Close()
	s := g.stockage(h, secret)
	if err := s.Deposer(ctx, e.Key, f, taille); err != nil {
		return fin(err)
	}
	if lu, err := s.TailleObjet(ctx, e.Key); err != nil {
		return fin(err)
	} else if lu != taille {
		return fin(fmt.Errorf("objet déposé incomplet : %d octets au lieu de %d", lu, taille))
	}
	rapport("hors site", fmt.Sprintf("copie déposée dans %s/%s · %s · chiffrée pour la clé de secours · sha256 %s…", h.Bucket, e.Key, Taille(taille), emp[:16]))
	return fin(nil)
}

// rechiffrer : copie locale (clé de l'agent) → fichier temporaire 0600 (clé de secours), au fil de l'eau.
func (g *Gestionnaire) rechiffrer(source, dest, nom string, h *manifeste.HorsSite) (int64, string, error) {
	in, err := os.Open(source)
	if err != nil {
		return 0, "", err
	}
	defer in.Close()
	d, err := NouveauDechiffreur(in, g.Cle, g.contexte(nom))
	if err != nil {
		return 0, "", err
	}
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return 0, "", err
	}
	defer out.Close()
	hs, n := sha256.New(), &compteur{}
	ch, err := NouveauChiffreur(io.MultiWriter(out, hs, n), h.CleSecours(), ContexteSecours(g.Manifeste.Project.Name, nom))
	if err != nil {
		return 0, "", err
	}
	if _, err := io.Copy(ch, d); err != nil {
		return 0, "", fmt.Errorf("rechiffrement : %w", err)
	}
	if err := ch.Close(); err != nil {
		return 0, "", err
	}
	if err := out.Sync(); err != nil {
		return 0, "", err
	}
	return n.n, hex.EncodeToString(hs.Sum(nil)), nil
}

// enregistrerEnvoi : garde le résultat sur la copie et, réussi, applique la rotation du bucket.
func (g *Gestionnaire) enregistrerEnvoi(ctx context.Context, b *manifeste.Backup, e Envoi, rapport Rapport) {
	g.mu.Lock()
	st := g.charger()[b.Name]
	st.DerniereTentativeHS = e.At
	for i := range st.Copies {
		if st.Copies[i].ID == e.BackupID {
			x := e
			st.Copies[i].Offsite = &x
		}
	}
	var aRetirer []Envoi
	if e.Status == "succeeded" {
		st.HorsSite = append(st.HorsSite, e)
		if h := g.Manifeste.HorsSiteNomme(b.Offsite); h != nil && len(st.HorsSite) > h.Garder() {
			aRetirer = append(aRetirer, st.HorsSite[:len(st.HorsSite)-h.Garder()]...)
		}
	}
	_ = g.enregistrer()
	g.mu.Unlock()
	if len(aRetirer) == 0 {
		return
	}
	h := g.Manifeste.HorsSiteNomme(b.Offsite)
	secret, ok := g.secret(h)
	if !ok {
		return
	}
	s := g.stockage(h, secret)
	retires := map[string]bool{}
	for _, x := range aRetirer {
		if x.Target != h.Name { // destination changée depuis : l'ancien bucket n'est plus le nôtre
			retires[x.Key+"\x00"+x.Target] = true
			continue
		}
		if err := s.Retirer(ctx, x.Key); err != nil {
			rapport("hors site", "rotation du bucket interrompue : "+g.masquer(err.Error()))
			break
		}
		retires[x.Key+"\x00"+x.Target] = true
	}
	g.mu.Lock()
	st = g.charger()[b.Name]
	gardees := st.HorsSite[:0]
	for _, x := range st.HorsSite {
		if !retires[x.Key+"\x00"+x.Target] {
			gardees = append(gardees, x)
		}
	}
	st.HorsSite = gardees
	_ = g.enregistrer()
	g.mu.Unlock()
	if n := len(retires); n > 0 {
		rapport("hors site", fmt.Sprintf("%d copie(s) hors site plus ancienne(s) retirée(s) du bucket", n))
	}
}

// aRecopier : la dernière copie locale n'a pas (encore) de copie hors site réussie, et le dernier essai date.
func (g *Gestionnaire) aRecopier(b *manifeste.Backup) (Copie, bool) {
	if b.Offsite == "" {
		return Copie{}, false
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	st := g.charger()[b.Name]
	if len(st.Copies) == 0 {
		return Copie{}, false
	}
	c := st.Copies[len(st.Copies)-1]
	if c.Offsite != nil && c.Offsite.Status == "succeeded" && c.Offsite.Target == b.Offsite {
		return Copie{}, false
	}
	if st.DerniereTentativeHS > 0 && g.maintenant().Sub(time.Unix(st.DerniereTentativeHS, 0)) < reessaiHorsSite {
		return Copie{}, false
	}
	return c, true
}

// RecopierHorsSite : envoie (ou renvoie) la dernière copie locale. La place doit être réservée.
func (g *Gestionnaire) RecopierHorsSite(ctx context.Context, nom string, rapport Rapport) (Envoi, error) {
	b := g.Manifeste.SauvegardeNommee(nom)
	if b == nil || b.Offsite == "" {
		return Envoi{}, fmt.Errorf("sauvegarde %q sans destination hors site", nom)
	}
	g.mu.Lock()
	st := g.charger()[nom]
	if len(st.Copies) == 0 {
		g.mu.Unlock()
		return Envoi{}, errors.New("aucune copie locale à envoyer")
	}
	c := st.Copies[len(st.Copies)-1]
	g.mu.Unlock()
	e := g.copierHorsSite(ctx, b, c, rapport)
	g.enregistrerEnvoi(ctx, b, e, rapport)
	if e.Status != "succeeded" {
		return e, errors.New(e.Error)
	}
	return e, nil
}

// VueHorsSite : la destination d'une sauvegarde telle que l'inventaire l'annonce (aucun secret).
type VueHorsSite struct {
	Target      string `json:"target"`
	Kind        string `json:"kind"`
	Endpoint    string `json:"endpoint"`
	Bucket      string `json:"bucket"`
	Prefix      string `json:"prefix,omitempty"`
	Keep        int    `json:"keep"`
	Kept        int    `json:"kept"`       // copies présentes dans le bucket (selon l'agent)
	SecretSet   bool   `json:"secret_set"` // la clé secrète est-elle saisie ?
	Secret      string `json:"secret"`     // nom de la variable
	Env         string `json:"env"`
	RecoveryKey string `json:"recovery_key"` // clé PUBLIQUE de secours
}
