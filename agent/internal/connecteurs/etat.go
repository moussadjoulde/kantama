package connecteurs

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
)

// Etat : ce que l'agent annonce d'un connecteur dans son inventaire (« connectors »). Uniquement ce que
// l'API du fournisseur a renvoyé : rien n'est deviné. Le jeton n'y figure jamais (seul son NOM).
type Etat struct {
	Name     string `json:"name"`
	Label    string `json:"label,omitempty"`
	Provider string `json:"provider"`
	Env      string `json:"env"`
	Token    string `json:"token"`     // nom de la variable qui porte le jeton
	TokenSet bool   `json:"token_set"` // la variable existe-t-elle sur l'agent ?
	Target   string `json:"target"`    // identifiant public chez le fournisseur (projet, dépôt, zones…)
	// Status : « ok », « alerte », « panne », ou "" (inconnu : pas de jeton, lecture impossible).
	Status   string    `json:"status"`
	Summary  string    `json:"summary,omitempty"`
	Error    string    `json:"error,omitempty"`
	ReadAt   int64     `json:"read_at,omitempty"`
	Sections []Section `json:"sections"`
	Costs    []Cout    `json:"costs"`
	// CostsMode : « api » (lu par l'API de facturation), "" (aucune API déclarée : saisie dans la console).
	CostsMode  string `json:"costs_mode,omitempty"`
	CostsError string `json:"costs_error,omitempty"`
	CostsAt    int64  `json:"costs_at,omitempty"`
}

// Section : une liste homogène (déploiements, domaines, zones, builds…).
type Section struct {
	Kind  string    `json:"kind"`
	Title string    `json:"title"`
	Total int       `json:"total"` // nombre annoncé par le fournisseur quand il le donne, sinon len(Items)
	Items []Element `json:"items"`
}

// Element : une ligne. Status : ok, alerte, panne ou "" ; State : la valeur brute du fournisseur.
type Element struct {
	ID      string            `json:"id"`
	Title   string            `json:"title"`
	Detail  string            `json:"detail,omitempty"`
	State   string            `json:"state,omitempty"`
	Status  string            `json:"status,omitempty"`
	At      int64             `json:"at,omitempty"`
	URL     string            `json:"url,omitempty"`
	Actions []ActionProposee  `json:"actions,omitempty"`
	Extra   map[string]string `json:"extra,omitempty"`
}

// ActionProposee : un geste de la liste fermée applicable à cette ligne, avec ses paramètres. La console
// en prépare l'ordre ; l'agent revérifie tout à la réception.
type ActionProposee struct {
	ID     string            `json:"id"`
	Label  string            `json:"label"`
	Params map[string]string `json:"params"`
}

// Cout : un montant mensuel lu par l'API du fournisseur, dans la devise qu'il donne ("" s'il n'en donne
// pas : la console l'affiche tel quel, sans en supposer une).
type Cout struct {
	Month    string  `json:"month"` // AAAA-MM (UTC)
	Amount   float64 `json:"amount"`
	Currency string  `json:"currency"`
	Source   string  `json:"source"` // « api »
	Detail   string  `json:"detail,omitempty"`
}

// Bilan : ce qu'une action a fait, joint au résultat signé (kantama/resultat/v1). Aucune donnée secrète.
type Bilan struct {
	Connector string `json:"connector"`
	Provider  string `json:"provider"`
	Target    string `json:"target"`         // ce qui a été visé (déploiement, zone, exécution, workflow)
	HTTP      int    `json:"http,omitempty"` // statut HTTP de la réponse du fournisseur
	Ref       string `json:"ref,omitempty"`  // identifiant renvoyé (nouveau déploiement, purge, exécution)
	URL       string `json:"url,omitempty"`
}

// Rapport : une ligne de déroulé (étape, texte).
type Rapport func(etape, ligne string)

// ErrJeton : la variable du jeton est absente.
var ErrJeton = errors.New("jeton absent")

// Gestionnaire : les connecteurs d'un agent, leur dernier état lu, et leurs gestes.
type Gestionnaire struct {
	Manifeste *manifeste.Manifeste
	Client    *Client
	// Jeton : valeur de la variable `nom` de la cible `connecteur` dans `env` (magasin des secrets).
	Jeton      func(env, connecteur, nom string) (string, bool)
	Maintenant func() time.Time
	// CoutsTous : intervalle minimal entre deux lectures des coûts (défaut 1 h ; une lecture forcée l'ignore).
	CoutsTous time.Duration

	mu     sync.Mutex
	etats  map[string]*Etat
	lecMu  sync.Mutex // une lecture à la fois
	actifs map[string]bool
}

func (g *Gestionnaire) maintenant() time.Time {
	if g.Maintenant != nil {
		return g.Maintenant()
	}
	return time.Now()
}

func cible(c *manifeste.Connector) string {
	switch c.Provider {
	case manifeste.Vercel, manifeste.Supabase:
		if c.Team != "" {
			return c.Project + " · " + c.Team
		}
		return c.Project
	case manifeste.Cloudflare:
		if len(c.Zones) == 0 {
			return "toutes les zones du jeton"
		}
		return strings.Join(c.Zones, ", ")
	case manifeste.EAS:
		return c.App
	case manifeste.GitHub:
		return c.Repo
	case manifeste.Hetzner:
		return "serveur " + c.Server
	}
	return ""
}

func (g *Gestionnaire) base(c *manifeste.Connector) *Etat {
	_, ok := g.jeton(c)
	e := &Etat{Name: c.Name, Label: c.Label, Provider: c.Provider, Env: c.Env, Token: c.Token, TokenSet: ok, Target: cible(c),
		Sections: []Section{}, Costs: []Cout{}}
	if c.Costs != "" {
		e.CostsMode = "api"
	}
	return e
}

func (g *Gestionnaire) jeton(c *manifeste.Connector) (string, bool) {
	if g.Jeton == nil {
		return "", false
	}
	v, ok := g.Jeton(c.Env, c.Name, c.Token)
	return v, ok && v != ""
}

// Inventorier : le dernier état connu de chaque connecteur, dans l'ordre du manifeste.
func (g *Gestionnaire) Inventorier() []Etat {
	g.mu.Lock()
	defer g.mu.Unlock()
	l := []Etat{}
	for _, c := range g.Manifeste.Connectors {
		if e := g.etats[c.Name]; e != nil {
			x := *e
			_, x.TokenSet = g.jeton(c)
			l = append(l, x)
		} else {
			l = append(l, *g.base(c))
		}
	}
	return l
}

// Lire relit chaque connecteur (forcer : les coûts aussi, même lus récemment). Les erreurs restent dans
// l'état de chaque connecteur : une plateforme en panne n'empêche pas de lire les autres.
func (g *Gestionnaire) Lire(ctx context.Context, forcer bool) {
	g.lecMu.Lock()
	defer g.lecMu.Unlock()
	for _, c := range g.Manifeste.Connectors {
		g.lireUn(ctx, c, forcer)
	}
}

// LireUn relit un seul connecteur (après un changement de jeton, ou une action).
func (g *Gestionnaire) LireUn(ctx context.Context, nom string, forcer bool) {
	c := g.Manifeste.ConnecteurNomme(nom)
	if c == nil {
		return
	}
	g.lecMu.Lock()
	defer g.lecMu.Unlock()
	g.lireUn(ctx, c, forcer)
}

func (g *Gestionnaire) lireUn(ctx context.Context, c *manifeste.Connector, forcer bool) {
	e := g.base(c)
	g.mu.Lock()
	ancien := g.etats[c.Name]
	g.mu.Unlock()
	jeton, ok := g.jeton(c)
	if !ok {
		e.Error = fmt.Sprintf("jeton absent : saisissez la variable %s du connecteur %s (page Variables, %s)", c.Token, c.Name, c.Env)
		g.ranger(e)
		return
	}
	ctx, annuler := context.WithTimeout(ctx, 90*time.Second)
	defer annuler()
	f := fournisseur(c.Provider)
	err := f.lire(ctx, g.Client, c, jeton, e)
	e.ReadAt = g.maintenant().Unix()
	if err != nil {
		e.Error, e.Status = messageErreur(err), ""
	}
	// Coûts : lus au plus une fois par heure (sauf lecture forcée), et gardés d'une lecture à l'autre.
	if c.Costs != "" {
		tous := g.CoutsTous
		if tous <= 0 {
			tous = time.Hour
		}
		if ancien != nil && !forcer && ancien.CostsAt > 0 && g.maintenant().Sub(time.Unix(ancien.CostsAt, 0)) < tous {
			e.Costs, e.CostsAt, e.CostsError = ancien.Costs, ancien.CostsAt, ancien.CostsError
		} else if err == nil || Statut(err) != 401 {
			couts, errC := f.couts(ctx, g.Client, c, jeton, g.maintenant().UTC())
			e.CostsAt = g.maintenant().Unix()
			if errC != nil {
				e.CostsError = messageErreur(errC)
			} else {
				sort.Slice(couts, func(i, j int) bool { return couts[i].Month > couts[j].Month })
				e.Costs = couts
			}
		}
	}
	g.ranger(e)
}

func (g *Gestionnaire) ranger(e *Etat) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.etats == nil {
		g.etats = map[string]*Etat{}
	}
	g.etats[e.Name] = e
}

func messageErreur(err error) string {
	var e *ErreurAPI
	if errors.As(err, &e) {
		return e.Message
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "délai de lecture dépassé"
	}
	return "lecture impossible"
}

// Tourner relit tous les connecteurs à chaque `intervalle` (la première fois tout de suite), puis appelle
// `apres` (nouvel inventaire).
func (g *Gestionnaire) Tourner(ctx context.Context, intervalle time.Duration, apres func()) {
	t := time.NewTicker(intervalle)
	defer t.Stop()
	for {
		g.Lire(ctx, false)
		if apres != nil && ctx.Err() == nil {
			apres()
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// ── Actions ──────────────────────────────────────────────────────────────────

// Fournisseur d'une action « core.<fournisseur>.<geste> ».
func FournisseurAction(action string) string {
	p := strings.Split(action, ".")
	if len(p) != 3 || p[0] != "core" {
		return ""
	}
	for _, f := range manifeste.Fournisseurs {
		if p[1] == f {
			return f
		}
	}
	return ""
}

// Reserver : vérifié AVANT le reçu. Le connecteur existe, l'ordre est signé dans SON environnement, son
// jeton est présent, et aucun geste n'est déjà en cours sur lui. Refus : reçu « refused », rien n'est fait.
func (g *Gestionnaire) Reserver(action, env string, valeurs map[string]string) error {
	c := g.Manifeste.ConnecteurNomme(valeurs["connector"])
	if c == nil || c.Provider != FournisseurAction(action) {
		return fmt.Errorf("connecteur %q inconnu pour %s", valeurs["connector"], action)
	}
	if c.Env != env {
		return fmt.Errorf("le connecteur %q se signe en %s, pas en %s", c.Name, c.Env, env)
	}
	if _, ok := g.jeton(c); !ok {
		return fmt.Errorf("jeton absent : la variable %s du connecteur %s n'a pas été saisie", c.Token, c.Name)
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.actifs == nil {
		g.actifs = map[string]bool{}
	}
	if g.actifs[c.Name] {
		return fmt.Errorf("un geste est déjà en cours sur le connecteur %s", c.Name)
	}
	g.actifs[c.Name] = true
	return nil
}

// Liberer rend la place réservée sur le connecteur.
func (g *Gestionnaire) Liberer(valeurs map[string]string) {
	g.mu.Lock()
	delete(g.actifs, valeurs["connector"])
	g.mu.Unlock()
}

// Agir exécute un geste de la liste fermée (action déjà vérifiée par l'agent : signatures, paramètres).
func (g *Gestionnaire) Agir(ctx context.Context, action string, valeurs map[string]string, rapport Rapport) (Bilan, error) {
	c := g.Manifeste.ConnecteurNomme(valeurs["connector"])
	if c == nil {
		return Bilan{}, fmt.Errorf("connecteur %q inconnu", valeurs["connector"])
	}
	b := Bilan{Connector: c.Name, Provider: c.Provider}
	jeton, ok := g.jeton(c)
	if !ok {
		return b, ErrJeton
	}
	ctx, annuler := context.WithTimeout(ctx, 2*time.Minute)
	defer annuler()
	err := fournisseur(c.Provider).agir(ctx, g.Client, c, jeton, action, valeurs, &b, rapport)
	if err != nil {
		return b, errors.New(messageErreur(err))
	}
	return b, nil
}

// ── Fournisseurs ─────────────────────────────────────────────────────────────

type lecteur interface {
	lire(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, e *Etat) error
	couts(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, maintenant time.Time) ([]Cout, error)
	agir(ctx context.Context, cl *Client, c *manifeste.Connector, jeton, action string, v map[string]string, b *Bilan, rapport Rapport) error
}

func fournisseur(p string) lecteur {
	switch p {
	case manifeste.Vercel:
		return vercel{}
	case manifeste.Cloudflare:
		return cloudflare{}
	case manifeste.Supabase:
		return supabase{}
	case manifeste.EAS:
		return eas{}
	case manifeste.GitHub:
		return github{}
	case manifeste.Hetzner:
		return hetzner{}
	}
	return aucun{}
}

type aucun struct{}

func (aucun) lire(context.Context, *Client, *manifeste.Connector, string, *Etat) error {
	return errors.New("fournisseur inconnu")
}
func (aucun) couts(context.Context, *Client, *manifeste.Connector, string, time.Time) ([]Cout, error) {
	return nil, nil
}
func (aucun) agir(context.Context, *Client, *manifeste.Connector, string, string, map[string]string, *Bilan, Rapport) error {
	return errors.New("fournisseur inconnu")
}

// sansCouts : fournisseur sans API de coûts prise en charge (la console propose la saisie).
type sansCouts struct{}

func (sansCouts) couts(context.Context, *Client, *manifeste.Connector, string, time.Time) ([]Cout, error) {
	return nil, nil
}

// sansActions : fournisseur en lecture seule.
type sansActions struct{}

func (sansActions) agir(_ context.Context, _ *Client, c *manifeste.Connector, _, action string, _ map[string]string, _ *Bilan, _ Rapport) error {
	return fmt.Errorf("%s : aucune action prise en charge pour %s", action, c.Provider)
}

// pire : la gravité la plus haute (panne > alerte > ok > "").
func pire(a, b string) string {
	rang := map[string]int{"": 0, "ok": 1, "alerte": 2, "panne": 3}
	if rang[b] > rang[a] {
		return b
	}
	return a
}

// httpsSeulement : un lien n'est gardé que s'il est en https (rien d'autre n'est rendu cliquable).
func httpsSeulement(u string) string {
	if strings.HasPrefix(u, "https://") && len(u) <= 500 && !strings.ContainsAny(u, " \"'<>") {
		return u
	}
	return ""
}

// court : coupe un texte venu du fournisseur (titres de commit, messages d'erreur).
func court(s string, n int) string {
	s = strings.TrimSpace(strings.SplitN(s, "\n", 2)[0])
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

// moisPrecedents : les `n` mois se terminant par celui de `t` (AAAA-MM), du plus ancien au plus récent.
func moisPrecedents(t time.Time, n int) []time.Time {
	debut := time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, time.UTC)
	l := make([]time.Time, n)
	for i := 0; i < n; i++ {
		l[n-1-i] = debut.AddDate(0, -i, 0)
	}
	return l
}
