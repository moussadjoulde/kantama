// Package sauvegardes : sauvegardes chiffrées faites SUR le serveur par l'agent, gardées sur place avec
// rotation, et restaurations d'essai dans un conteneur jetable (lot 5).
//
//   - kind « postgres » : pg_dump (format custom) lancé DANS le conteneur du service (docker compose exec
//     ou docker exec, argv sans shell), sa sortie chiffrée au fil de l'eau : aucun octet en clair n'est
//     écrit sur le disque du serveur ;
//   - kind « files » : archive tar.gz d'un dossier du serveur, ou d'un volume Docker lu par un conteneur
//     busybox en lecture seule, chiffrée de même.
//
// Le chiffrement reprend la clé d'échange P-256 de l'agent (lot « secrets ») sous un domaine à part
// (chiffre.go) : la clé privée ne quitte jamais le serveur. Le central ne reçoit que des métadonnées
// (taille, empreinte du fichier chiffré, durée, état, nombre de tables) — docs/protocole-central-agent.md §11.
package sauvegardes

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
)

// Déclencheurs.
const (
	ParOrdre      = "order"    // ordre signé core.backup.run / core.backup.test
	ParPlanning   = "schedule" // planning déclaré dans kantama.yaml (avis signé)
	extension     = ".ksv"
	partiel       = ".partiel"
	delaiSauveg   = 2 * time.Hour
	delaiEssai    = time.Hour
	fichierEtat   = "etat.json"
	SousDossier   = "sauvegardes"
	ImageOutilDef = "busybox:1.37.0"
)

// Copie : une sauvegarde gardée sur le serveur (métadonnées, aucun contenu).
type Copie struct {
	ID         string `json:"id"`
	At         int64  `json:"at"`
	Size       int64  `json:"size"`   // octets du fichier chiffré
	SHA256     string `json:"sha256"` // empreinte du fichier chiffré
	DurationMs int64  `json:"duration_ms"`
	Trigger    string `json:"trigger"`
	OrderID    string `json:"order_id,omitempty"`
	PGVersion  string `json:"pg_version,omitempty"` // version majeure de pg_dump (restauration d'essai)
	Image      string `json:"image,omitempty"`      // image du conteneur de la base (conteneur jetable de l'essai)
	Tables     *int   `json:"tables,omitempty"`     // tables de la base au moment de la sauvegarde
	// Roles : rôles non système de l'instance au moment de la sauvegarde. L'essai de restauration les recrée
	// (sans connexion) avant pg_restore : des politiques RLS « TO rôle » ou des propriétaires les citent.
	Roles []string `json:"roles,omitempty"`
	Files *int     `json:"files,omitempty"` // fichiers archivés
	Bytes *int64   `json:"bytes,omitempty"` // octets en clair des fichiers archivés
	// Offsite : la copie hors site de cette sauvegarde (dernier envoi), si la sauvegarde en déclare une.
	Offsite *Envoi `json:"offsite,omitempty"`
}

// Essai : une restauration d'essai.
type Essai struct {
	At             int64  `json:"at"`
	Status         string `json:"status"` // succeeded, failed
	Reason         string `json:"reason,omitempty"`
	BackupID       string `json:"backup_id,omitempty"`
	BackupSHA256   string `json:"backup_sha256,omitempty"`
	Image          string `json:"image,omitempty"`
	Tables         *int   `json:"tables,omitempty"`
	ExpectedTables *int   `json:"expected_tables,omitempty"`
	Rows           *int64 `json:"rows,omitempty"`
	Files          *int   `json:"files,omitempty"`
	Bytes          *int64 `json:"bytes,omitempty"`
	Check          string `json:"check,omitempty"`
	CheckValue     string `json:"check_value,omitempty"`
	DurationMs     int64  `json:"duration_ms"`
	Trigger        string `json:"trigger"`
	OrderID        string `json:"order_id,omitempty"`
}

// Echec : la dernière tentative de sauvegarde ratée.
type Echec struct {
	At      int64  `json:"at"`
	Reason  string `json:"reason"`
	Trigger string `json:"trigger"`
}

// Bilan : ce qui entre dans le résultat signé (ordre) ou dans l'avis signé (planning).
type Bilan struct {
	Name    string   `json:"name"`
	Kind    string   `json:"kind"`
	Trigger string   `json:"trigger"`
	Copy    *Copie   `json:"copy,omitempty"`    // sauvegarde faite
	Kept    int      `json:"kept,omitempty"`    // sauvegardes gardées après rotation
	Removed []string `json:"removed,omitempty"` // retirées par la rotation
	Test    *Essai   `json:"test,omitempty"`    // restauration d'essai
	Offsite *Envoi   `json:"offsite,omitempty"` // copie hors site faite après la sauvegarde
}

type etatNom struct {
	Copies            []Copie `json:"copies"`
	DernierEssai      *Essai  `json:"dernier_essai,omitempty"`
	DerniereErreur    *Echec  `json:"derniere_erreur,omitempty"`
	DerniereTentative int64   `json:"derniere_tentative,omitempty"`
	// HorsSite : copies déposées dans le bucket et pas encore retirées par la rotation (la plus ancienne d'abord).
	HorsSite            []Envoi `json:"hors_site,omitempty"`
	DerniereTentativeHS int64   `json:"derniere_tentative_hs,omitempty"`
}

// Gestionnaire : un par agent.
type Gestionnaire struct {
	Dossier    string // dossier d'état de l'agent : les sauvegardes vont dans <Dossier>/sauvegardes/<nom>/
	Manifeste  *manifeste.Manifeste
	Base       string // dossier de kantama.yaml (chemins compose relatifs)
	Cle        Cle
	Agent      string // empreinte de l'agent (contexte du chiffrement, étiquette des conteneurs jetables)
	Cmd        Lanceur
	EnLigne    func(env, service string) string // conteneur en ligne d'un service « app »
	Masquer    func(string) string              // masquage des lignes et raisons (valeurs des secrets, motifs)
	Maintenant func() time.Time
	ImageOutil string // busybox pour lire un volume (défaut busybox:1.37.0)
	// Secret : valeur d'une variable Kantama (env, cible, nom) — la clé secrète du stockage hors site.
	Secret func(env, cible, nom string) (string, bool)
	// ClientHTTP : client du stockage hors site (défaut : client standard, 30 min).
	ClientHTTP *http.Client
	// Change : appelé quand l'état change hors d'un ordre ou d'un avis (nouvel envoi hors site), pour renvoyer l'inventaire.
	Change func()

	mu      sync.Mutex
	occupes map[string]bool
	etat    map[string]*etatNom
	essai   sync.Mutex // une restauration d'essai à la fois : mémoire, et nettoyage des restes sans risque
}

func (g *Gestionnaire) maintenant() time.Time {
	if g.Maintenant != nil {
		return g.Maintenant()
	}
	return time.Now()
}

func (g *Gestionnaire) masquer(s string) string {
	if g.Masquer != nil {
		return g.Masquer(s)
	}
	return s
}

func (g *Gestionnaire) racine() string { return filepath.Join(g.Dossier, SousDossier) }

// DossierDe : où sont gardés les fichiers d'une sauvegarde.
func (g *Gestionnaire) DossierDe(nom string) string { return filepath.Join(g.racine(), nom) }

// Reserver : une seule opération (sauvegarde ou essai) à la fois par sauvegarde déclarée, que
// l'ordre vienne d'une signature ou du planning. Un ordre arrivé pendant ce temps est refusé.
func (g *Gestionnaire) Reserver(nom string) error {
	if g.Manifeste.SauvegardeNommee(nom) == nil {
		return fmt.Errorf("sauvegarde %q inconnue", nom)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.occupes == nil {
		g.occupes = map[string]bool{}
	}
	if g.occupes[nom] {
		return fmt.Errorf("une sauvegarde ou un essai de %q est déjà en cours", nom)
	}
	g.occupes[nom] = true
	return nil
}

// Liberer rend la place réservée.
func (g *Gestionnaire) Liberer(nom string) {
	g.mu.Lock()
	delete(g.occupes, nom)
	g.mu.Unlock()
}

func (g *Gestionnaire) occupe(nom string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.occupes[nom]
}

// charger lit l'état (une fois) et le réconcilie avec le disque : fichiers partiels retirés (une
// sauvegarde interrompue n'est jamais gardée), copies dont le fichier a disparu oubliées.
func (g *Gestionnaire) charger() map[string]*etatNom {
	if g.etat != nil {
		return g.etat
	}
	g.etat = map[string]*etatNom{}
	if data, err := os.ReadFile(filepath.Join(g.racine(), fichierEtat)); err == nil {
		_ = json.Unmarshal(data, &g.etat)
	}
	for _, b := range g.Manifeste.Backups {
		e := g.etat[b.Name]
		if e == nil {
			e = &etatNom{}
			g.etat[b.Name] = e
		}
		dir := g.DossierDe(b.Name)
		if restes, _ := filepath.Glob(filepath.Join(dir, "*"+partiel)); len(restes) > 0 {
			for _, r := range restes {
				_ = os.Remove(r)
			}
		}
		gardees := e.Copies[:0]
		for _, c := range e.Copies {
			if _, err := os.Stat(filepath.Join(dir, c.ID+extension)); err == nil {
				gardees = append(gardees, c)
			}
		}
		e.Copies = gardees
	}
	return g.etat
}

// enregistrer : écriture atomique de l'état (0600). À appeler sous g.mu.
func (g *Gestionnaire) enregistrer() error {
	if err := os.MkdirAll(g.racine(), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(g.etat, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(g.racine(), fichierEtat+".tmp")
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(g.racine(), fichierEtat))
}

func (g *Gestionnaire) etatDe(nom string) *etatNom {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.charger()[nom]
}

func nouvelID(t time.Time) string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return t.UTC().Format("20060102T150405Z") + "-" + hex.EncodeToString(b[:])
}

// compteur : octets écrits.
type compteur struct{ n int64 }

func (c *compteur) Write(p []byte) (int, error) { c.n += int64(len(p)); return len(p), nil }

// Rapport reçoit le déroulé (étape, ligne).
type Rapport func(etape, ligne string)

func (g *Gestionnaire) contexte(nom string) Contexte {
	return Contexte{Agent: g.Agent, Projet: g.Manifeste.Project.Name, Nom: nom}
}

// Sauvegarder fait une sauvegarde (la place doit être réservée par Reserver), puis sa copie hors site si la
// sauvegarde en déclare une. Un échec de la copie hors site ne fait pas échouer la sauvegarde (il est gardé).
func (g *Gestionnaire) Sauvegarder(ctx context.Context, nom, trigger, ordre string, rapport Rapport) (Bilan, error) {
	bilan, err := g.sauvegarderLocal(ctx, nom, trigger, ordre, rapport)
	b := g.Manifeste.SauvegardeNommee(nom)
	if err != nil || bilan.Copy == nil || b == nil || b.Offsite == "" {
		return bilan, err
	}
	e := g.copierHorsSite(ctx, b, *bilan.Copy, rapport)
	g.enregistrerEnvoi(ctx, b, e, rapport)
	bilan.Offsite = &e
	c := *bilan.Copy
	c.Offsite = &e
	bilan.Copy = &c
	return bilan, nil
}

func (g *Gestionnaire) sauvegarderLocal(ctx context.Context, nom, trigger, ordre string, rapport Rapport) (Bilan, error) {
	b := g.Manifeste.SauvegardeNommee(nom)
	if b == nil {
		return Bilan{}, fmt.Errorf("sauvegarde %q inconnue", nom)
	}
	bilan := Bilan{Name: nom, Kind: b.Kind, Trigger: trigger}
	ctx, annuler := context.WithTimeout(ctx, delaiSauveg)
	defer annuler()
	debut := g.maintenant()
	copie, err := g.faire(ctx, b, debut, rapport)
	g.mu.Lock()
	defer g.mu.Unlock()
	e := g.charger()[nom]
	e.DerniereTentative = debut.Unix()
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			err = fmt.Errorf("délai de la sauvegarde dépassé (%s)", delaiSauveg)
		}
		e.DerniereErreur = &Echec{At: debut.Unix(), Reason: g.masquer(err.Error()), Trigger: trigger}
		_ = g.enregistrer()
		return bilan, err
	}
	copie.Trigger, copie.OrderID = trigger, ordre
	copie.DurationMs = g.maintenant().Sub(debut).Milliseconds()
	e.Copies = append(e.Copies, copie)
	e.DerniereErreur = nil
	// Rotation : les `keep` plus récentes restent ; les autres sont effacées du disque.
	slices.SortFunc(e.Copies, func(a, c Copie) int { return int(a.At - c.At) })
	for len(e.Copies) > b.Keep {
		vieille := e.Copies[0]
		e.Copies = e.Copies[1:]
		if err := os.Remove(filepath.Join(g.DossierDe(nom), vieille.ID+extension)); err == nil || errors.Is(err, os.ErrNotExist) {
			bilan.Removed = append(bilan.Removed, vieille.ID)
		}
	}
	if err := g.enregistrer(); err != nil {
		return bilan, fmt.Errorf("sauvegarde faite, état non enregistré : %w", err)
	}
	if len(bilan.Removed) > 0 {
		rapport("rotation", fmt.Sprintf("%d sauvegarde(s) plus ancienne(s) retirée(s) : %s", len(bilan.Removed), strings.Join(bilan.Removed, ", ")))
	}
	bilan.Copy, bilan.Kept = &copie, len(e.Copies)
	return bilan, nil
}

// faire : écrit <id>.ksv.partiel (0600) au fil du chiffrement, puis le renomme. Rien en clair sur le disque.
func (g *Gestionnaire) faire(ctx context.Context, b *manifeste.Backup, debut time.Time, rapport Rapport) (Copie, error) {
	dir := g.DossierDe(b.Name)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return Copie{}, err
	}
	id := nouvelID(debut)
	chemin := filepath.Join(dir, id+extension)
	f, err := os.OpenFile(chemin+partiel, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return Copie{}, err
	}
	garde := false
	defer func() {
		_ = f.Close()
		if !garde {
			_ = os.Remove(chemin + partiel)
		}
	}()
	h, n := sha256.New(), &compteur{}
	ch, err := NouveauChiffreur(io.MultiWriter(f, h, n), g.Cle.Publique(), g.contexte(b.Name))
	if err != nil {
		return Copie{}, err
	}
	c := Copie{ID: id, At: debut.Unix()}
	switch b.Kind {
	case manifeste.SauvegardePostgres:
		err = g.dumpPostgres(ctx, b, ch, &c, rapport)
	case manifeste.SauvegardeFichiers:
		err = g.archiver(ctx, b, ch, &c, rapport)
	default:
		err = fmt.Errorf("kind %q non pris en charge", b.Kind)
	}
	if err != nil {
		return Copie{}, err
	}
	if err := ch.Close(); err != nil {
		return Copie{}, err
	}
	if err := f.Sync(); err != nil {
		return Copie{}, err
	}
	if err := f.Close(); err != nil {
		return Copie{}, err
	}
	if err := os.Rename(chemin+partiel, chemin); err != nil {
		return Copie{}, err
	}
	garde = true
	c.Size, c.SHA256 = n.n, hex.EncodeToString(h.Sum(nil))
	rapport("chiffrement", fmt.Sprintf("%s chiffrée pour la clé de l'agent · %s · sha256 %s…", id, Taille(c.Size), c.SHA256[:16]))
	return c, nil
}

// Taille lisible : « 14,2 Mo ».
func Taille(n int64) string {
	switch {
	case n >= 1<<30:
		return strings.Replace(fmt.Sprintf("%.1f Go", float64(n)/(1<<30)), ".", ",", 1)
	case n >= 1<<20:
		return strings.Replace(fmt.Sprintf("%.1f Mo", float64(n)/(1<<20)), ".", ",", 1)
	case n >= 1<<10:
		return strings.Replace(fmt.Sprintf("%.1f Kio", float64(n)/(1<<10)), ".", ",", 1)
	}
	return fmt.Sprintf("%d o", n)
}

// fichierEmpreinte : SHA-256 d'un fichier.
func fichierEmpreinte(chemin string) (string, error) {
	f, err := os.Open(chemin)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// lecteurSuivi garde l'erreur de lecture (déchiffrement) pour la préférer à celle de la commande qui lit.
type lecteurSuivi struct {
	r   io.Reader
	err error
}

func (l *lecteurSuivi) Read(p []byte) (int, error) {
	n, err := l.r.Read(p)
	if err != nil && err != io.EOF && l.err == nil {
		l.err = err
	}
	return n, err
}

// Essayer restaure une sauvegarde (la dernière si `id` est vide) hors de la production et la vérifie.
// La place doit être réservée par Reserver. L'essai, réussi ou non, est gardé et renvoyé dans le bilan.
func (g *Gestionnaire) Essayer(ctx context.Context, nom, id, trigger, ordre string, rapport Rapport) (Bilan, error) {
	b := g.Manifeste.SauvegardeNommee(nom)
	if b == nil {
		return Bilan{}, fmt.Errorf("sauvegarde %q inconnue", nom)
	}
	bilan := Bilan{Name: nom, Kind: b.Kind, Trigger: trigger}
	ctx, annuler := context.WithTimeout(ctx, delaiEssai)
	defer annuler()
	g.essai.Lock()
	defer g.essai.Unlock()
	debut := g.maintenant()
	e := g.etatDe(nom)
	var copie *Copie
	g.mu.Lock()
	for i := len(e.Copies) - 1; i >= 0; i-- {
		if id == "" || e.Copies[i].ID == id {
			c := e.Copies[i]
			copie = &c
			break
		}
	}
	g.mu.Unlock()
	essai := &Essai{At: debut.Unix(), Status: "succeeded", Trigger: trigger, OrderID: ordre}
	var err error
	if copie == nil {
		err = errors.New("aucune sauvegarde à essayer")
		if id != "" {
			err = fmt.Errorf("sauvegarde %s introuvable sur le serveur", id)
		}
	} else {
		essai.BackupID, essai.BackupSHA256 = copie.ID, copie.SHA256
		err = g.essayer(ctx, b, copie, essai, rapport)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		err = fmt.Errorf("délai de l'essai dépassé (%s)", delaiEssai)
	}
	essai.DurationMs = g.maintenant().Sub(debut).Milliseconds()
	if err != nil {
		essai.Status, essai.Reason = "failed", g.masquer(err.Error())
	}
	g.mu.Lock()
	g.charger()[nom].DernierEssai = essai
	_ = g.enregistrer()
	g.mu.Unlock()
	bilan.Test = essai
	return bilan, err
}

func (g *Gestionnaire) essayer(ctx context.Context, b *manifeste.Backup, c *Copie, essai *Essai, rapport Rapport) error {
	chemin := filepath.Join(g.DossierDe(b.Name), c.ID+extension)
	// 1. Le fichier est-il celui que l'agent a écrit ? (empreinte relevée à la sauvegarde, connue du central)
	h, err := fichierEmpreinte(chemin)
	if err != nil {
		return fmt.Errorf("fichier de la sauvegarde illisible : %w", err)
	}
	if h != c.SHA256 {
		return fmt.Errorf("empreinte du fichier différente de celle relevée à la sauvegarde (%s… au lieu de %s…) : fichier modifié ou corrompu", h[:12], c.SHA256[:12])
	}
	rapport("empreinte", fmt.Sprintf("%s · %s · sha256 %s… identique à celle relevée à la sauvegarde", c.ID, Taille(c.Size), h[:16]))
	f, err := os.Open(chemin)
	if err != nil {
		return err
	}
	defer f.Close()
	d, err := NouveauDechiffreur(f, g.Cle, g.contexte(b.Name))
	if err != nil {
		return err
	}
	switch b.Kind {
	case manifeste.SauvegardePostgres:
		return g.essaiPostgres(ctx, b, c, d, essai, rapport)
	case manifeste.SauvegardeFichiers:
		return g.essaiFichiers(c, d, essai, rapport)
	}
	return fmt.Errorf("kind %q non pris en charge", b.Kind)
}

// Vue : une sauvegarde déclarée, telle que l'agent l'annonce au central (inventaire « backups »).
type Vue struct {
	Name       string       `json:"name"`
	Kind       string       `json:"kind"`
	Service    string       `json:"service,omitempty"`
	Database   string       `json:"database,omitempty"`
	Path       string       `json:"path,omitempty"`
	Volume     string       `json:"volume,omitempty"`
	Env        string       `json:"env"`
	Every      int64        `json:"every"` // secondes
	At         string       `json:"at,omitempty"`
	Keep       int          `json:"keep"`
	TestEvery  int64        `json:"test_every,omitempty"`
	Check      string       `json:"check,omitempty"`
	Offsite    *VueHorsSite `json:"offsite,omitempty"`
	Dir        string       `json:"dir"`
	NextAt     int64        `json:"next_at"`
	NextTestAt int64        `json:"next_test_at,omitempty"`
	Running    bool         `json:"running"`
	Copies     []Copie      `json:"copies"` // la plus récente d'abord
	LastTest   *Essai       `json:"last_test,omitempty"`
	LastError  *Echec       `json:"last_error,omitempty"`
}

func (g *Gestionnaire) prochaines(b *manifeste.Backup, e *etatNom) (time.Time, time.Time) {
	var reussie, copie, essai time.Time
	if n := len(e.Copies); n > 0 {
		copie = time.Unix(e.Copies[n-1].At, 0)
		reussie = copie
	}
	if e.DernierEssai != nil {
		essai = time.Unix(e.DernierEssai.At, 0)
	}
	tentative := time.Time{}
	if e.DerniereTentative > 0 {
		tentative = time.Unix(e.DerniereTentative, 0)
	}
	return Prochaine(reussie, tentative, b.Frequence(), b.Heure(), g.maintenant()), ProchainEssai(essai, copie, b.FrequenceEssai())
}

// Inventorier : l'état de chaque sauvegarde déclarée (métadonnées seulement).
func (g *Gestionnaire) Inventorier() []Vue {
	g.mu.Lock()
	defer g.mu.Unlock()
	etats := g.charger()
	vues := []Vue{}
	for _, b := range g.Manifeste.Backups {
		e := etats[b.Name]
		p, pe := g.prochaines(b, e)
		v := Vue{Name: b.Name, Kind: b.Kind, Service: b.Service, Database: b.Database, Path: b.Path, Volume: b.Volume, Env: b.Env,
			Every: int64(b.Frequence().Seconds()), At: b.At, Keep: b.Keep, TestEvery: int64(b.FrequenceEssai().Seconds()), Check: b.Check,
			Dir: g.DossierDe(b.Name), NextAt: p.Unix(), Running: g.occupes[b.Name], Copies: []Copie{}, LastTest: e.DernierEssai, LastError: e.DerniereErreur}
		if !pe.IsZero() {
			v.NextTestAt = pe.Unix()
		}
		if h := g.Manifeste.HorsSiteNomme(b.Offsite); h != nil {
			_, cle := g.secret(h)
			v.Offsite = &VueHorsSite{Target: h.Name, Kind: h.Kind, Endpoint: h.Endpoint, Bucket: h.Bucket, Prefix: h.Prefix, Keep: h.Garder(),
				Kept: len(e.HorsSite), SecretSet: cle, Secret: h.Secret, Env: h.Env, RecoveryKey: h.RecoveryKey}
		}
		for i := len(e.Copies) - 1; i >= 0; i-- {
			v.Copies = append(v.Copies, e.Copies[i])
		}
		vues = append(vues, v)
	}
	return vues
}

// Avis : fin d'une opération planifiée (« backup.run » ou « backup.test »), à signaler au central.
type Avis func(kind string, b Bilan, err error)

// Tourner : planning des sauvegardes et des essais, vérifié tous les `pas`, jusqu'à l'annulation de ctx.
// Les opérations planifiées passent une par une ; une sauvegarde occupée par un ordre est sautée.
func (g *Gestionnaire) Tourner(ctx context.Context, pas time.Duration, avis Avis) {
	if pas <= 0 {
		pas = 30 * time.Second
	}
	t := time.NewTicker(pas)
	defer t.Stop()
	for {
		g.Passe(ctx, avis)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// Passe : un passage du planning.
func (g *Gestionnaire) Passe(ctx context.Context, avis Avis) {
	rien := func(string, string) {}
	for _, b := range g.Manifeste.Backups {
		if ctx.Err() != nil {
			return
		}
		g.mu.Lock()
		p, pe := g.prochaines(b, g.charger()[b.Name])
		g.mu.Unlock()
		t := g.maintenant()
		if !p.After(t) && g.Reserver(b.Name) == nil {
			bilan, err := g.Sauvegarder(ctx, b.Name, ParPlanning, "", rien)
			g.Liberer(b.Name)
			if avis != nil {
				avis("backup.run", bilan, err)
			}
			g.mu.Lock()
			_, pe = g.prochaines(b, g.charger()[b.Name])
			g.mu.Unlock()
		}
		if !pe.IsZero() && !pe.After(g.maintenant()) && g.Reserver(b.Name) == nil {
			bilan, err := g.Essayer(ctx, b.Name, "", ParPlanning, "", rien)
			g.Liberer(b.Name)
			if avis != nil {
				avis("backup.test", bilan, err)
			}
		}
		// Copie hors site manquée (stockage injoignable, clé pas encore saisie) : retentée toutes les heures.
		if _, ok := g.aRecopier(b); ok && g.Reserver(b.Name) == nil {
			_, _ = g.RecopierHorsSite(ctx, b.Name, rien)
			g.Liberer(b.Name)
			if g.Change != nil {
				g.Change()
			}
		}
	}
}
