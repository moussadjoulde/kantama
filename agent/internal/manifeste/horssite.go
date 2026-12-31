package manifeste

import (
	"crypto/ecdh"
	"encoding/base64"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

// Copies hors site des sauvegardes : après chaque sauvegarde réussie, l'agent la RECHIFFRE pour une clé de
// secours (dont la clé privée n'est jamais sur le serveur) et l'envoie vers un stockage compatible S3
// (Cloudflare R2, Hetzner Object Storage, Backblaze B2, Scaleway, MinIO…). Si le serveur disparaît, sa clé
// d'agent disparaît avec lui : seule la clé de secours rend la copie lisible (kantama secours dechiffrer).
//
//	offsite:
//	  - name: r2
//	    kind: s3
//	    endpoint: https://<compte>.r2.cloudflarestorage.com
//	    region: auto                       # facultatif (défaut auto ; us-east-1, eu-central… selon le fournisseur)
//	    bucket: kantama-sauvegardes
//	    prefix: serveur-kantama            # facultatif : dossier dans le bucket
//	    access_key_id: 3f1c…               # identifiant de la clé d'accès (pas secret)
//	    secret: R2_SECRET_ACCESS_KEY       # nom de la variable Kantama (page Variables, cible « r2 ») : la clé secrète
//	    recovery_key: BE3k…                # clé PUBLIQUE de secours (P-256, base64url), créée dans la console
//	    keep: 30                           # copies gardées par sauvegarde dans le bucket (défaut 30)
//	backups:
//	  - name: base
//	    offsite: r2
type HorsSite struct {
	Name        string `yaml:"name"`
	Kind        string `yaml:"kind"`
	Endpoint    string `yaml:"endpoint"`
	Region      string `yaml:"region"`
	Bucket      string `yaml:"bucket"`
	Prefix      string `yaml:"prefix"`
	AccessKeyID string `yaml:"access_key_id"`
	Secret      string `yaml:"secret"`
	RecoveryKey string `yaml:"recovery_key"`
	Keep        int    `yaml:"keep"`
	// Env : environnement où vit la clé secrète (page Variables). Défaut : le premier environnement.
	Env string `yaml:"env"`

	cleSecours []byte
}

const (
	// KindHorsSite : genre de la cible de variables d'une destination hors site.
	KindHorsSite = "offsite"
	// HorsSiteS3 : stockage compatible S3 (signature AWS v4).
	HorsSiteS3       = "s3"
	horsSiteKeepDef  = 30
	horsSiteKeepMax  = 1000
	horsSiteMaxDests = 4
)

var (
	reNomHorsSite = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
	reBucket      = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)
	rePrefixe     = regexp.MustCompile(`^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$`)
	reRegion      = regexp.MustCompile(`^[a-z0-9-]{1,32}$`)
	reCleAcces    = regexp.MustCompile(`^[A-Za-z0-9+/=_.-]{8,128}$`)
)

// HorsSiteNomme : la destination hors site de ce nom (nil sinon).
func (m *Manifeste) HorsSiteNomme(nom string) *HorsSite {
	if m == nil {
		return nil
	}
	for _, h := range m.Offsite {
		if h.Name == nom {
			return h
		}
	}
	return nil
}

// CleSecours : la clé publique de secours décodée (point P-256 non compressé, 65 octets).
func (h *HorsSite) CleSecours() []byte { return h.cleSecours }

// Garder : copies gardées par sauvegarde dans le bucket.
func (h *HorsSite) Garder() int {
	if h.Keep <= 0 {
		return horsSiteKeepDef
	}
	return h.Keep
}

// RegionOuDefaut : région de la signature (auto, comme le demandent R2 et la plupart des fournisseurs).
func (h *HorsSite) RegionOuDefaut() string {
	if h.Region == "" {
		return "auto"
	}
	return h.Region
}

// DecoderCleSecours : clé publique de secours (base64url, avec ou sans remplissage) → point P-256 non compressé.
func DecoderCleSecours(s string) ([]byte, error) {
	s = strings.TrimRight(strings.TrimSpace(s), "=")
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, err
	}
	if _, err := ecdh.P256().NewPublicKey(b); err != nil {
		return nil, err
	}
	return b, nil
}

func (m *Manifeste) validerHorsSite() error {
	if len(m.Offsite) > horsSiteMaxDests {
		return echec("offsite : %d destinations au plus", horsSiteMaxDests)
	}
	vus := map[string]bool{}
	for _, h := range m.Offsite {
		if h == nil {
			return echec("offsite : entrée vide")
		}
		if !reNomHorsSite.MatchString(h.Name) {
			return echec("offsite : nom %q invalide (minuscules, chiffres, tirets ; 32 caractères au plus)", h.Name)
		}
		if vus[h.Name] {
			return echec("offsite : nom %q en double", h.Name)
		}
		vus[h.Name] = true
		// Le nom est une cible de variables : il ne doit pas se confondre avec une autre.
		if m.ServiceNomme(h.Name) != nil || m.ConnecteurNomme(h.Name) != nil || m.SourceSuiviNommee(h.Name) != nil || h.Name == CibleAssistant {
			return echec("offsite %q : nom déjà pris par un service, un connecteur, une source de suivi ou l'assistant", h.Name)
		}
		if h.Kind == "" {
			h.Kind = HorsSiteS3
		}
		if h.Kind != HorsSiteS3 {
			return echec("offsite %q : kind %q non pris en charge (s3)", h.Name, h.Kind)
		}
		u, err := url.Parse(h.Endpoint)
		if err != nil || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
			return echec("offsite %q : endpoint doit être une adresse https://hôte, sans chemin ni identifiants", h.Name)
		}
		local := u.Hostname() == "127.0.0.1" || u.Hostname() == "localhost" || u.Hostname() == "::1"
		if u.Scheme != "https" && !(u.Scheme == "http" && local) {
			return echec("offsite %q : endpoint en https (http seulement vers 127.0.0.1)", h.Name)
		}
		h.Endpoint = u.Scheme + "://" + u.Host
		if !reBucket.MatchString(h.Bucket) || strings.Contains(h.Bucket, "..") {
			return echec("offsite %q : bucket %q invalide", h.Name, h.Bucket)
		}
		h.Prefix = strings.Trim(h.Prefix, "/")
		if h.Prefix != "" && (!rePrefixe.MatchString(h.Prefix) || len(h.Prefix) > 200 || slices.Contains(strings.Split(h.Prefix, "/"), "..")) {
			return echec("offsite %q : prefix %q invalide (lettres, chiffres, . _ - et /)", h.Name, h.Prefix)
		}
		if h.Region != "" && !reRegion.MatchString(h.Region) {
			return echec("offsite %q : region %q invalide", h.Name, h.Region)
		}
		if !reCleAcces.MatchString(h.AccessKeyID) {
			return echec("offsite %q : access_key_id manquant ou invalide (identifiant de la clé d'accès, pas la clé secrète)", h.Name)
		}
		if h.Secret == "" || !reNomVariable.MatchString(h.Secret) || strings.HasPrefix(strings.ToUpper(h.Secret), "KANTAMA_") {
			return echec("offsite %q : secret = nom de la variable Kantama qui porte la clé secrète (ex. R2_SECRET_ACCESS_KEY)", h.Name)
		}
		if h.cleSecours, err = DecoderCleSecours(h.RecoveryKey); err != nil {
			return echec("offsite %q : recovery_key n'est pas une clé publique P-256 en base64url (créez la paire avec « kantama agent secours generer »)", h.Name)
		}
		if h.Keep < 0 || h.Keep > horsSiteKeepMax {
			return echec("offsite %q : keep entre 1 et %d", h.Name, horsSiteKeepMax)
		}
		if h.Env == "" && len(m.Environments) > 0 {
			h.Env = m.Environments[0]
		}
		if !slices.Contains(m.Environments, h.Env) {
			return echec("offsite %q : env %q n'est pas un environnement déclaré", h.Name, h.Env)
		}
	}
	for _, b := range m.Backups {
		if b.Offsite != "" && m.HorsSiteNomme(b.Offsite) == nil {
			return echec("sauvegarde %q : offsite %q n'est pas déclaré dans le bloc offsite", b.Name, b.Offsite)
		}
	}
	return nil
}
