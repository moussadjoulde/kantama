// Package connecteurs : l'agent lit et pilote les plateformes déclarées dans kantama.yaml (lot 6) —
// Vercel, Cloudflare, Supabase, EAS (Expo) et GitHub — avec un jeton qu'il est seul à connaître.
//
// Le jeton arrive par les variables chiffrées de bout en bout (lot 5) : le central ne le voit jamais.
// Les appels partent de l'agent, en sortie, vers une adresse FIXE par fournisseur (BasesProduction) :
// aucune URL n'est lue dans le manifeste ni reçue du central. Les redirections ne sont jamais suivies
// (le jeton ne part jamais vers un autre hôte). Seuls les essais peuvent viser un serveur factice local
// (BasesEssai : boucle locale, et KANTAMA_ESSAI posé).
package connecteurs

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// BasesProduction : l'adresse de l'API de chaque fournisseur. Fixe, compilée dans l'agent.
var BasesProduction = map[string]string{
	manifeste.Vercel:     "https://api.vercel.com",
	manifeste.Cloudflare: "https://api.cloudflare.com/client/v4",
	manifeste.Supabase:   "https://api.supabase.com",
	manifeste.EAS:        "https://api.expo.dev",
	manifeste.GitHub:     "https://api.github.com",
	manifeste.Hetzner:    "https://api.hetzner.cloud/v1",
}

// VariableEssai : sans elle, l'agent refuse toute autre adresse que celles de BasesProduction.
const VariableEssai = "KANTAMA_ESSAI"

// BasesEssai : adresses d'un serveur factice local, pour les essais SEULEMENT. Refusé si KANTAMA_ESSAI
// n'est pas posé, ou si l'adresse n'est pas http://127.0.0.1, http://[::1] ou http://localhost (avec un
// port). Chaque fournisseur y a son préfixe : /vercel, /cloudflare/client/v4, /supabase, /eas, /github.
func BasesEssai(racine string) (map[string]string, error) {
	if os.Getenv(VariableEssai) == "" {
		return nil, fmt.Errorf("--essai-connecteurs est réservé aux essais (%s doit être posé)", VariableEssai)
	}
	u, err := url.Parse(racine)
	if err != nil || u.Scheme != "http" || u.User != nil || u.Port() == "" || (u.Path != "" && u.Path != "/") || u.RawQuery != "" {
		return nil, errors.New("--essai-connecteurs : adresse attendue http://127.0.0.1:PORT")
	}
	h := u.Hostname()
	if ip := net.ParseIP(h); (ip == nil || !ip.IsLoopback()) && h != "localhost" {
		return nil, errors.New("--essai-connecteurs : seule la boucle locale est permise (serveur factice)")
	}
	r := "http://" + u.Host
	return map[string]string{
		manifeste.Vercel:     r + "/vercel",
		manifeste.Cloudflare: r + "/cloudflare/client/v4",
		manifeste.Supabase:   r + "/supabase",
		manifeste.EAS:        r + "/eas",
		manifeste.GitHub:     r + "/github",
		manifeste.Hetzner:    r + "/hetzner",
	}, nil
}

// Client : appels HTTP vers les API des fournisseurs, avec reprise sur limite de débit.
type Client struct {
	HTTP       *http.Client      // nil : délai 20 s, redirections refusées
	Bases      map[string]string // nil : BasesProduction
	Essais     int               // tentatives par appel (défaut 3)
	AttenteMax time.Duration     // attente maximale avant une reprise (défaut 30 s) ; au-delà : échec
	Dormir     func(context.Context, time.Duration) error
	Version    string // pour l'en-tête User-Agent (exigé par GitHub)
}

// ErreurAPI : une réponse refusée par le fournisseur. Le message est court et ne contient ni jeton ni URL.
type ErreurAPI struct {
	Statut  int
	Message string
}

func (e *ErreurAPI) Error() string { return e.Message }

// Statut renvoie le code HTTP d'une ErreurAPI (0 sinon).
func Statut(err error) int {
	var e *ErreurAPI
	if errors.As(err, &e) {
		return e.Statut
	}
	return 0
}

func (c *Client) http() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return &http.Client{
		Timeout: 20 * time.Second,
		// Jamais de redirection : le jeton ne doit partir vers aucun autre hôte que celui du fournisseur.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

func (c *Client) base(fournisseur string) (string, error) {
	bases := c.Bases
	if bases == nil {
		bases = BasesProduction
	}
	b, ok := bases[fournisseur]
	if !ok {
		return "", fmt.Errorf("fournisseur %q inconnu", fournisseur)
	}
	return b, nil
}

func (c *Client) dormir(ctx context.Context, d time.Duration) error {
	if c.Dormir != nil {
		return c.Dormir(ctx, d)
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// Requete : une demande à l'API d'un fournisseur. `chemin` est construit par l'agent (segments échappés),
// jamais reçu de l'extérieur.
type Requete struct {
	Fournisseur string
	Jeton       string
	Methode     string
	Chemin      string     // ex. "/v7/deployments"
	Query       url.Values // facultatif
	Corps       any        // JSON (facultatif)
	TailleMax   int64      // octets lus au plus (défaut 4 Mio)
	// Lecture : requête sans effet même si elle n'est pas un GET (requête GraphQL de lecture chez Expo).
	// Seule une lecture est reprise après une erreur réseau ou une 5xx : un geste (POST) qui a peut-être
	// été exécuté n'est jamais renvoyé (pas de double déploiement). Une limite de débit (429) prouve au
	// contraire que rien n'a été fait : elle est reprise pour tous.
	Lecture bool
}

// Reponse : statut, en-têtes et corps (borné).
type Reponse struct {
	Statut int
	Entete http.Header
	Corps  []byte
}

// JSON décode le corps.
func (r *Reponse) JSON(v any) error {
	if err := json.Unmarshal(r.Corps, v); err != nil {
		return &ErreurAPI{Statut: r.Statut, Message: "réponse illisible du fournisseur"}
	}
	return nil
}

const tailleMaxDefaut = 4 << 20

// Appeler envoie la requête ; reprend sur 429 (et 403 de limite de débit chez GitHub), et sur erreur
// réseau ou 5xx pour une lecture seulement.
func (c *Client) Appeler(ctx context.Context, q Requete) (*Reponse, error) {
	base, err := c.base(q.Fournisseur)
	if err != nil {
		return nil, err
	}
	adresse := base + q.Chemin
	if len(q.Query) > 0 {
		adresse += "?" + q.Query.Encode()
	}
	var corps []byte
	if q.Corps != nil {
		if corps, err = json.Marshal(q.Corps); err != nil {
			return nil, err
		}
	}
	essais := c.Essais
	if essais <= 0 {
		essais = 3
	}
	attenteMax := c.AttenteMax
	if attenteMax <= 0 {
		attenteMax = 30 * time.Second
	}
	taille := q.TailleMax
	if taille <= 0 {
		taille = tailleMaxDefaut
	}
	var derniere error
	relire := q.Lecture || q.Methode == http.MethodGet
	for i := 0; i < essais; i++ {
		req, err := http.NewRequestWithContext(ctx, q.Methode, adresse, bytes.NewReader(corps))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+q.Jeton)
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "kantama-agent/"+c.Version)
		if corps != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if q.Fournisseur == manifeste.GitHub {
			req.Header.Set("Accept", "application/vnd.github+json")
			req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
		}
		rep, err := c.http().Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			// Erreur réseau : on ne recopie pas le message (il contient l'adresse).
			derniere = &ErreurAPI{Message: "fournisseur injoignable"}
			if !relire {
				return nil, &ErreurAPI{Message: "fournisseur injoignable : le geste n'a pas été renvoyé (vérifiez son effet chez le fournisseur)"}
			}
			if i+1 < essais {
				if err := c.dormir(ctx, time.Duration(i+1)*time.Second); err != nil {
					return nil, err
				}
			}
			continue
		}
		data, _ := io.ReadAll(io.LimitReader(rep.Body, taille+1))
		rep.Body.Close()
		r := &Reponse{Statut: rep.StatusCode, Entete: rep.Header, Corps: data}
		if int64(len(data)) > taille {
			return nil, &ErreurAPI{Statut: rep.StatusCode, Message: "réponse trop volumineuse"}
		}
		if limiteDebit(q.Fournisseur, rep) {
			attente := attenteReprise(rep.Header, time.Now())
			derniere = &ErreurAPI{Statut: rep.StatusCode, Message: fmt.Sprintf("limite de débit du fournisseur atteinte (%d)", rep.StatusCode)}
			if attente > attenteMax {
				return nil, &ErreurAPI{Statut: rep.StatusCode, Message: fmt.Sprintf("limite de débit du fournisseur atteinte : reprise possible dans %s", attente.Round(time.Second))}
			}
			if i+1 < essais {
				if err := c.dormir(ctx, attente); err != nil {
					return nil, err
				}
			}
			continue
		}
		if rep.StatusCode >= 500 {
			derniere = &ErreurAPI{Statut: rep.StatusCode, Message: fmt.Sprintf("erreur du fournisseur (%d)", rep.StatusCode)}
			if !relire {
				return nil, &ErreurAPI{Statut: rep.StatusCode, Message: fmt.Sprintf("erreur du fournisseur (%d) : le geste n'a pas été renvoyé (vérifiez son effet chez le fournisseur)", rep.StatusCode)}
			}
			if i+1 < essais {
				if err := c.dormir(ctx, time.Duration(i+1)*time.Second); err != nil {
					return nil, err
				}
			}
			continue
		}
		if rep.StatusCode >= 300 {
			return r, erreurStatut(q.Fournisseur, rep.StatusCode, data)
		}
		return r, nil
	}
	return nil, derniere
}

// limiteDebit : 429 partout ; chez GitHub, un 403 avec x-ratelimit-remaining: 0 ou retry-after aussi.
func limiteDebit(fournisseur string, r *http.Response) bool {
	if r.StatusCode == http.StatusTooManyRequests {
		return true
	}
	return fournisseur == manifeste.GitHub && r.StatusCode == http.StatusForbidden &&
		(r.Header.Get("X-Ratelimit-Remaining") == "0" || r.Header.Get("Retry-After") != "")
}

// attenteReprise : Retry-After (secondes), sinon X-RateLimit-Reset (secondes restantes chez Supabase,
// heure Unix chez GitHub), sinon 1 s.
func attenteReprise(h http.Header, maintenant time.Time) time.Duration {
	if v, err := strconv.Atoi(strings.TrimSpace(h.Get("Retry-After"))); err == nil && v >= 0 {
		return time.Duration(v) * time.Second
	}
	if v, err := strconv.ParseInt(strings.TrimSpace(h.Get("X-Ratelimit-Reset")), 10, 64); err == nil && v >= 0 {
		if v > 1_000_000_000 { // heure Unix
			d := time.Unix(v, 0).Sub(maintenant)
			if d < 0 {
				d = 0
			}
			return d + time.Second
		}
		return time.Duration(v) * time.Second
	}
	return time.Second
}

// erreurStatut : un message court et utile, sans recopier le corps (il pourrait contenir n'importe quoi).
func erreurStatut(fournisseur string, statut int, corps []byte) error {
	switch statut {
	case http.StatusUnauthorized:
		return &ErreurAPI{Statut: statut, Message: "jeton refusé (401) : remplacez-le dans les variables du connecteur"}
	case http.StatusForbidden:
		return &ErreurAPI{Statut: statut, Message: "accès refusé (403) : le jeton n'a pas les droits nécessaires"}
	case http.StatusNotFound:
		return &ErreurAPI{Statut: statut, Message: "introuvable (404) : vérifiez l'identifiant déclaré dans kantama.yaml"}
	case http.StatusConflict:
		return &ErreurAPI{Statut: statut, Message: "refusé par le fournisseur (409 : conflit)"}
	}
	return &ErreurAPI{Statut: statut, Message: fmt.Sprintf("refusé par le fournisseur (%d)", statut)}
}

// seg échappe un segment de chemin (identifiant déjà validé : ceinture et bretelles).
func seg(s string) string { return url.PathEscape(s) }
