// Package suivi branche l'agent sur la pile de suivi EXISTANTE du serveur (lot N2, docs/protocole-central-agent.md §54) :
// Prometheus (requêtes PromQL déclarées), Loki (recherche à la demande dans un flux déclaré), GlitchTip (problèmes non
// résolus), Uptime Kuma (moniteurs d'une page de statut) et Umami (visiteurs sur 24 h).
//
// Garanties, tenues ICI (le central ne fait que relayer) :
//   - adresses locales seulement : l'URL du manifeste est vérifiée au chargement, et CHAQUE connexion est revérifiée
//     après résolution (boucle locale, réseau privé, lien local) ; aucune redirection suivie ;
//   - seules les requêtes PromQL et les sélecteurs Loki du manifeste partent ; la console ne choisit qu'un flux déclaré
//     et un texte, échappé comme une chaîne LogQL ;
//   - le jeton est lu dans le magasin de l'agent, jamais envoyé au central ;
//   - les lignes de journaux, titres d'erreurs et messages des moniteurs sont masqués avant de partir ; réponses bornées.
package suivi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"kantama/agent/internal/manifeste"
)

// Lanceur : `docker inspect` d'un conteneur nommé dans une URL, quand l'agent tourne sur l'hôte (le nom ne s'y résout pas).
type Lanceur interface {
	Lancer(ctx context.Context, args ...string) (sortie, erreur []byte, err error)
}

// Lecteur lit les sources déclarées et poste le message « observability ».
type Lecteur struct {
	Manifeste  *manifeste.Manifeste
	Jeton      func(env, cible, nom string) (string, bool)
	Masquer    func(string) string
	Docker     Lanceur
	Envoyer    func(map[string]any)
	Maintenant func() time.Time
	// Resoudre : résolution DNS (remplacée dans les essais).
	Resoudre func(ctx context.Context, hote string) ([]net.IP, error)

	once     sync.Once
	client   *http.Client
	mu       sync.Mutex
	etats    map[string]map[string]any
	lus      map[string]time.Time
	cacheIPs map[string]cacheIP
	lecture  sync.Mutex
}

type cacheIP struct {
	ips []net.IP
	le  time.Time
}

const (
	TailleMax     = 2 << 20 // réponse lue au plus
	DelaiAppel    = 10 * time.Second
	LignesLokiMax = 1000
	TexteMax      = 4000
	SeriesMax     = 10
	IssuesMax     = 20
	MoniteursMax  = 50
	pas           = 15 * time.Second
)

// ErrAdresse : la connexion visait une adresse qui n'est pas locale.
var ErrAdresse = errors.New("adresse non locale refusée")

func (l *Lecteur) maintenant() time.Time {
	if l.Maintenant != nil {
		return l.Maintenant()
	}
	return time.Now()
}

func (l *Lecteur) masquer(s string) string {
	if len(s) > TexteMax {
		s = s[:TexteMax]
	}
	if l.Masquer != nil {
		return l.Masquer(s)
	}
	return s
}

func (l *Lecteur) init() {
	l.once.Do(func() {
		l.etats, l.lus, l.cacheIPs = map[string]map[string]any{}, map[string]time.Time{}, map[string]cacheIP{}
		tr := &http.Transport{DialContext: l.composer, Proxy: nil, MaxIdleConns: 4, IdleConnTimeout: 30 * time.Second, ResponseHeaderTimeout: DelaiAppel}
		l.client = &http.Client{Transport: tr, Timeout: DelaiAppel,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	})
}

// adresses : IP du nom (DNS), ou, pour un nom de conteneur qui ne se résout pas, celles que donne `docker inspect`.
func (l *Lecteur) adresses(ctx context.Context, hote string) ([]net.IP, error) {
	if ip := net.ParseIP(strings.Trim(hote, "[]")); ip != nil {
		return []net.IP{ip}, nil
	}
	l.mu.Lock()
	c, ok := l.cacheIPs[hote]
	l.mu.Unlock()
	if ok && l.maintenant().Sub(c.le) < 5*time.Minute {
		return c.ips, nil
	}
	resoudre := l.Resoudre
	if resoudre == nil {
		resoudre = func(ctx context.Context, h string) ([]net.IP, error) {
			return net.DefaultResolver.LookupIP(ctx, "ip", h)
		}
	}
	ips, err := resoudre(ctx, hote)
	if (err != nil || len(ips) == 0) && l.Docker != nil && manifeste.HoteLocal(hote) && !strings.EqualFold(hote, "localhost") {
		cs, annuler := context.WithTimeout(ctx, 5*time.Second)
		so, _, e := l.Docker.Lancer(cs, "inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", hote)
		annuler()
		if e == nil {
			ips, err = nil, nil
			for _, x := range strings.Fields(string(so)) {
				if ip := net.ParseIP(x); ip != nil {
					ips = append(ips, ip)
				}
			}
		}
	}
	if err != nil {
		return nil, err
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("%s : aucune adresse", hote)
	}
	l.mu.Lock()
	l.cacheIPs[hote] = cacheIP{ips: ips, le: l.maintenant()}
	l.mu.Unlock()
	return ips, nil
}

// composer : la seule porte de sortie réseau du paquet. Chaque adresse est revérifiée APRÈS résolution : un nom qui
// pointerait (ou se mettrait à pointer) vers une adresse publique est refusé.
func (l *Lecteur) composer(ctx context.Context, reseau, adresse string) (net.Conn, error) {
	hote, port, err := net.SplitHostPort(adresse)
	if err != nil {
		return nil, err
	}
	ips, err := l.adresses(ctx, hote)
	if err != nil {
		return nil, err
	}
	var d net.Dialer
	var dernier error = ErrAdresse
	for _, ip := range ips {
		if !manifeste.AdresseLocale(ip) {
			dernier = fmt.Errorf("%w : %s", ErrAdresse, ip)
			continue
		}
		c, err := d.DialContext(ctx, reseau, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return c, nil
		}
		dernier = err
	}
	return nil, dernier
}

// appel : GET <base><chemin>, JSON décodé dans v ; jeton en Bearer s'il y en a un.
func (l *Lecteur) appel(ctx context.Context, src *manifeste.SourceSuivi, jeton, chemin string, v any) error {
	l.init()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimSuffix(src.URL, "/")+chemin, nil)
	if err != nil {
		return err
	}
	// Un nom de conteneur avec un tiret bas (suivi_glitchtip) n'est pas un nom d'hôte valable (RFC 1123) : Django
	// (GlitchTip) répond 400 à ce Host. La connexion va toujours à l'adresse résolue ; seul l'en-tête change.
	if strings.Contains(req.URL.Host, "_") {
		req.Host = strings.ReplaceAll(req.URL.Host, "_", "-")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "kantama-agent/suivi")
	// Bearer pour tous, Umami compris : Umami auto-hébergé (3.x) lit sa clé d'API (« umami_… ») comme son jeton de
	// connexion dans Authorization ; « x-umami-api-key » ne vaut que pour Umami Cloud.
	if jeton != "" {
		req.Header.Set("Authorization", "Bearer "+jeton)
	}
	rep, err := l.client.Do(req)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return fmt.Errorf("injoignable : %v", err)
	}
	defer rep.Body.Close()
	corps, err := io.ReadAll(io.LimitReader(rep.Body, TailleMax+1))
	if err != nil {
		return fmt.Errorf("réponse illisible : %v", err)
	}
	if len(corps) > TailleMax {
		return errors.New("réponse trop grande (plus de 2 Mio)")
	}
	if rep.StatusCode == http.StatusUnauthorized || rep.StatusCode == http.StatusForbidden {
		return fmt.Errorf("HTTP %d : jeton refusé", rep.StatusCode)
	}
	if rep.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d", rep.StatusCode)
	}
	if v == nil {
		return nil
	}
	if err := json.Unmarshal(corps, v); err != nil {
		return errors.New("réponse JSON illisible")
	}
	return nil
}

func (l *Lecteur) jeton(src *manifeste.SourceSuivi) (string, error) {
	if src.Token == "" {
		return "", nil
	}
	if l.Jeton != nil {
		if v, ok := l.Jeton(src.Env, src.Name, src.Token); ok && v != "" {
			return v, nil
		}
	}
	return "", fmt.Errorf("jeton %s non saisi (page Variables, cible %s, %s)", src.Token, src.Name, src.Env)
}

// ── Prometheus ──────────────────────────────────────────────────────────────

type reponseProm struct {
	Status string `json:"status"`
	Error  string `json:"error"`
	Data   struct {
		ResultType string          `json:"resultType"`
		Result     json.RawMessage `json:"result"`
	} `json:"data"`
}

func valeurProm(v []any) *float64 {
	if len(v) != 2 {
		return nil
	}
	s, ok := v[1].(string)
	if !ok {
		return nil
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	f = math.Round(f*1e6) / 1e6
	return &f
}

func (l *Lecteur) etiquettes(m map[string]string) string {
	cles := make([]string, 0, len(m))
	for k := range m {
		if k != "__name__" {
			cles = append(cles, k)
		}
	}
	sort.Strings(cles)
	parts := make([]string, 0, len(cles))
	for _, k := range cles {
		parts = append(parts, k+"="+m[k])
	}
	return l.masquer(strings.Join(parts, ","))
}

// AnalyserProm : valeur d'une requête instantanée (vecteur : la première série, et jusqu'à 10 séries ; scalaire).
func (l *Lecteur) AnalyserProm(r reponseProm) (*float64, []map[string]any, error) {
	if r.Status != "success" {
		return nil, nil, fmt.Errorf("Prometheus : %s", l.masquer(r.Error))
	}
	series := []map[string]any{}
	switch r.Data.ResultType {
	case "scalar":
		var v []any
		if json.Unmarshal(r.Data.Result, &v) != nil {
			return nil, series, errors.New("résultat scalaire illisible")
		}
		return valeurProm(v), series, nil
	case "vector":
		var vs []struct {
			Metric map[string]string `json:"metric"`
			Value  []any             `json:"value"`
		}
		if json.Unmarshal(r.Data.Result, &vs) != nil {
			return nil, series, errors.New("vecteur illisible")
		}
		var premiere *float64
		for i, x := range vs {
			v := valeurProm(x.Value)
			if i == 0 {
				premiere = v
			}
			if i < SeriesMax {
				series = append(series, map[string]any{"labels": l.etiquettes(x.Metric), "value": v})
			}
		}
		return premiere, series, nil
	}
	return nil, series, fmt.Errorf("résultat %q non pris en charge (requête instantanée attendue)", r.Data.ResultType)
}

func (l *Lecteur) lirePrometheus(ctx context.Context, src *manifeste.SourceSuivi, jeton string) map[string]any {
	requetes := []map[string]any{}
	echecs := 0
	for _, q := range src.Queries {
		x := map[string]any{"id": q.ID, "label": q.Label, "unit": q.Unit, "warn": q.Warn, "critical": q.Critical, "below": q.Below, "value": nil}
		var r reponseProm
		err := l.appel(ctx, src, jeton, "/api/v1/query?query="+url.QueryEscape(q.PromQL), &r)
		if err == nil {
			var v *float64
			var series []map[string]any
			v, series, err = l.AnalyserProm(r)
			x["value"], x["series"] = v, series
		}
		if err != nil {
			x["error"] = err.Error()
			echecs++
		}
		requetes = append(requetes, x)
	}
	m := map[string]any{"queries": requetes}
	if echecs == len(src.Queries) {
		m["error"] = requetes[0]["error"]
	}
	return m
}

// ── Uptime Kuma (API publique d'une page de statut) ─────────────────────────

var etatsKuma = map[int]string{0: "down", 1: "up", 2: "pending", 3: "maintenance"}

func (l *Lecteur) lireKuma(ctx context.Context, src *manifeste.SourceSuivi, jeton string) map[string]any {
	var page struct {
		PublicGroupList []struct {
			MonitorList []struct {
				ID   int    `json:"id"`
				Name string `json:"name"`
			} `json:"monitorList"`
		} `json:"publicGroupList"`
	}
	var battements struct {
		HeartbeatList map[string][]struct {
			Status int      `json:"status"`
			Time   string   `json:"time"`
			Msg    string   `json:"msg"`
			Ping   *float64 `json:"ping"`
		} `json:"heartbeatList"`
		UptimeList map[string]float64 `json:"uptimeList"`
	}
	slug := url.PathEscape(src.StatusPage)
	if err := l.appel(ctx, src, jeton, "/api/status-page/"+slug, &page); err != nil {
		return map[string]any{"error": err.Error(), "monitors": []any{}}
	}
	if err := l.appel(ctx, src, jeton, "/api/status-page/heartbeat/"+slug, &battements); err != nil {
		return map[string]any{"error": err.Error(), "monitors": []any{}}
	}
	moniteurs := []map[string]any{}
	for _, g := range page.PublicGroupList {
		for _, mo := range g.MonitorList {
			if len(moniteurs) >= MoniteursMax {
				break
			}
			x := map[string]any{"id": mo.ID, "name": l.masquer(mo.Name), "status": "inconnu", "ping": nil, "uptime_24h": nil, "msg": ""}
			if hb := battements.HeartbeatList[strconv.Itoa(mo.ID)]; len(hb) > 0 {
				d := hb[len(hb)-1]
				if e, ok := etatsKuma[d.Status]; ok {
					x["status"] = e
				}
				x["ping"], x["msg"], x["time"] = d.Ping, l.masquer(d.Msg), d.Time
			}
			if u, ok := battements.UptimeList[strconv.Itoa(mo.ID)+"_24"]; ok {
				x["uptime_24h"] = math.Round(u*1e5) / 1e5
			}
			moniteurs = append(moniteurs, x)
		}
	}
	return map[string]any{"monitors": moniteurs}
}

// ── GlitchTip (API compatible Sentry) ───────────────────────────────────────

func (l *Lecteur) lireGlitchTip(ctx context.Context, src *manifeste.SourceSuivi, jeton string) map[string]any {
	var issues []struct {
		ID        string `json:"id"`
		ShortID   string `json:"shortId"`
		Title     string `json:"title"`
		Culprit   string `json:"culprit"`
		Count     any    `json:"count"`
		UserCount any    `json:"userCount"`
		Level     string `json:"level"`
		FirstSeen string `json:"firstSeen"`
		LastSeen  string `json:"lastSeen"`
		Project   struct {
			Slug string `json:"slug"`
		} `json:"project"`
	}
	chemin := "/api/0/organizations/" + url.PathEscape(src.Organization) + "/issues/?query=" + url.QueryEscape("is:unresolved") + "&limit=" + strconv.Itoa(IssuesMax)
	if err := l.appel(ctx, src, jeton, chemin, &issues); err != nil {
		return map[string]any{"error": err.Error(), "issues": []any{}}
	}
	nombre := func(v any) int64 {
		switch x := v.(type) {
		case float64:
			return int64(x)
		case string:
			n, _ := strconv.ParseInt(x, 10, 64)
			return n
		}
		return 0
	}
	liste := []map[string]any{}
	for _, i := range issues {
		if src.Project != "" && i.Project.Slug != src.Project {
			continue
		}
		if len(liste) >= IssuesMax {
			break
		}
		liste = append(liste, map[string]any{"id": i.ID, "short_id": i.ShortID, "title": l.masquer(i.Title), "culprit": l.masquer(i.Culprit),
			"count": nombre(i.Count), "users": nombre(i.UserCount), "level": i.Level, "first_seen": i.FirstSeen, "last_seen": i.LastSeen, "project": i.Project.Slug})
	}
	return map[string]any{"issues": liste}
}

// ── Umami ───────────────────────────────────────────────────────────────────

// nombreUmami : Umami 2 rend {"value": n, "prev": m}, les versions récentes un nombre.
func nombreUmami(v any) *float64 {
	switch x := v.(type) {
	case float64:
		return &x
	case map[string]any:
		if f, ok := x["value"].(float64); ok {
			return &f
		}
	}
	return nil
}

func (l *Lecteur) lireUmami(ctx context.Context, src *manifeste.SourceSuivi, jeton string) map[string]any {
	fin := l.maintenant()
	debut := fin.Add(-24 * time.Hour)
	var stats map[string]any
	chemin := fmt.Sprintf("/api/websites/%s/stats?startAt=%d&endAt=%d", src.Website, debut.UnixMilli(), fin.UnixMilli())
	if err := l.appel(ctx, src, jeton, chemin, &stats); err != nil {
		return map[string]any{"error": err.Error()}
	}
	m := map[string]any{"window_s": 86400}
	for _, k := range []string{"pageviews", "visitors", "visits", "bounces", "totaltime"} {
		m[k] = nombreUmami(stats[k])
	}
	var actifs any
	if l.appel(ctx, src, jeton, "/api/websites/"+src.Website+"/active", &actifs) == nil {
		switch x := actifs.(type) {
		case map[string]any:
			for _, k := range []string{"visitors", "x"} {
				if f, ok := x[k].(float64); ok {
					m["active"] = f
				}
			}
		case []any:
			if len(x) > 0 {
				if o, ok := x[0].(map[string]any); ok {
					m["active"] = o["x"]
				}
			}
		}
	}
	return m
}

// ── Loki ────────────────────────────────────────────────────────────────────

func (l *Lecteur) lireLoki(ctx context.Context, src *manifeste.SourceSuivi, jeton string) map[string]any {
	// Lecture périodique : l'état seulement (la recherche se fait à la demande).
	if err := l.appel(ctx, src, jeton, "/ready", nil); err != nil {
		return map[string]any{"error": err.Error(), "streams": src.Streams}
	}
	return map[string]any{"streams": src.Streams}
}

// ChaineLogQL : un texte cherché, échappé comme une chaîne LogQL entre guillemets (aucune injection d'opérateur).
func ChaineLogQL(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// Demande : recherche à la demande dans un flux déclaré (message « loki_request »).
type Demande struct {
	ID     string `json:"id"`
	Source string `json:"source"`
	Stream int    `json:"stream"`
	Text   string `json:"text"`
	Since  int64  `json:"since"` // ms
	Until  int64  `json:"until"` // ms
	Limit  int    `json:"limit"`
}

// Chercher : la réponse « loki » à une demande ; ne lit que le flux déclaré choisi, masque chaque ligne.
func (l *Lecteur) Chercher(ctx context.Context, d Demande) map[string]any {
	r := map[string]any{"type": "loki", "id": d.ID, "lines": []any{}}
	echec := func(e string) map[string]any { r["error"] = e; return r }
	src := l.Manifeste.SourceSuiviNommee(d.Source)
	if src == nil || src.Kind != manifeste.SuiviLoki {
		return echec("source Loki non déclarée")
	}
	if d.Stream < 0 || d.Stream >= len(src.Streams) {
		return echec("flux non déclaré")
	}
	if len(d.Text) > 200 || strings.ContainsAny(d.Text, "\x00\n\r") {
		return echec("texte cherché : 200 caractères au plus, sur une ligne")
	}
	if d.Limit <= 0 || d.Limit > LignesLokiMax {
		d.Limit = 200
	}
	maint := l.maintenant().UnixMilli()
	if d.Until <= 0 || d.Until > maint {
		d.Until = maint
	}
	if d.Since <= 0 || d.Since >= d.Until || d.Until-d.Since > 7*86400*1000 {
		d.Since = d.Until - 3600*1000
	}
	jeton, err := l.jeton(src)
	if err != nil {
		return echec(err.Error())
	}
	q := src.Streams[d.Stream]
	if d.Text != "" {
		q += " |= " + ChaineLogQL(d.Text)
	}
	var rep struct {
		Status string `json:"status"`
		Data   struct {
			Result []struct {
				Stream map[string]string `json:"stream"`
				Values [][2]string       `json:"values"`
			} `json:"result"`
		} `json:"data"`
	}
	chemin := fmt.Sprintf("/loki/api/v1/query_range?query=%s&start=%d&end=%d&limit=%d&direction=backward", url.QueryEscape(q), d.Since*1e6, d.Until*1e6, d.Limit)
	if err := l.appel(ctx, src, jeton, chemin, &rep); err != nil {
		return echec(err.Error())
	}
	type ligne struct {
		at     int64
		labels string
		text   string
	}
	var lignes []ligne
	for _, s := range rep.Data.Result {
		etq := l.etiquettes(s.Stream)
		for _, v := range s.Values {
			ns, err := strconv.ParseInt(v[0], 10, 64)
			if err != nil {
				continue
			}
			lignes = append(lignes, ligne{at: ns / 1e6, labels: etq, text: l.masquer(v[1])})
		}
	}
	sort.SliceStable(lignes, func(i, j int) bool { return lignes[i].at > lignes[j].at })
	tronque := len(lignes) > d.Limit
	if tronque {
		lignes = lignes[:d.Limit]
	}
	sortie := make([]any, 0, len(lignes))
	for _, x := range lignes {
		sortie = append(sortie, map[string]any{"at": x.at, "labels": x.labels, "text": x.text})
	}
	r["lines"], r["total"], r["truncated"], r["since"], r["until"], r["query"] = sortie, len(sortie), tronque, d.Since, d.Until, l.masquer(q)
	return r
}

// ── Lecture périodique ──────────────────────────────────────────────────────

func (l *Lecteur) lire(ctx context.Context, src *manifeste.SourceSuivi) map[string]any {
	t0 := l.maintenant()
	x := map[string]any{"name": src.Name, "label": src.Label, "kind": src.Kind, "url": src.URL, "env": src.Env,
		"every": int(src.Intervalle().Seconds()), "at": t0.Unix(), "token": src.Token}
	jeton, err := l.jeton(src)
	if err != nil {
		x["ok"], x["error"] = false, err.Error()
		return x
	}
	cs, annuler := context.WithTimeout(ctx, 30*time.Second)
	defer annuler()
	var d map[string]any
	switch src.Kind {
	case manifeste.SuiviPrometheus:
		d = l.lirePrometheus(cs, src, jeton)
	case manifeste.SuiviKuma:
		d = l.lireKuma(cs, src, jeton)
	case manifeste.SuiviGlitchTip:
		d = l.lireGlitchTip(cs, src, jeton)
	case manifeste.SuiviUmami:
		d = l.lireUmami(cs, src, jeton)
	case manifeste.SuiviLoki:
		d = l.lireLoki(cs, src, jeton)
	}
	x[src.Kind] = d
	e, _ := d["error"].(string)
	x["ok"], x["latency_ms"] = e == "", l.maintenant().Sub(t0).Milliseconds()
	if e != "" {
		x["error"] = e
	}
	return x
}

// Relever : lit les sources dues (toutes si `tout`) et renvoie le message « observability » (toutes les sources, la
// dernière lecture de chacune), ou nil si rien n'a été lu.
func (l *Lecteur) Relever(ctx context.Context, tout bool) map[string]any {
	l.init()
	l.lecture.Lock()
	defer l.lecture.Unlock()
	if l.Manifeste == nil || len(l.Manifeste.Observability) == 0 {
		return nil
	}
	t := l.maintenant()
	lu := false
	for _, src := range l.Manifeste.Observability {
		l.mu.Lock()
		dernier, deja := l.lus[src.Name]
		l.mu.Unlock()
		periode := src.Intervalle()
		if periode == 0 {
			periode = time.Minute // Loki : état toutes les minutes
		}
		if !tout && deja && t.Sub(dernier) < periode {
			continue
		}
		x := l.lire(ctx, src)
		l.mu.Lock()
		l.lus[src.Name], l.etats[src.Name] = t, x
		l.mu.Unlock()
		lu = true
	}
	if !lu {
		return nil
	}
	sources := []any{}
	l.mu.Lock()
	for _, src := range l.Manifeste.Observability {
		if x, ok := l.etats[src.Name]; ok {
			sources = append(sources, x)
		}
	}
	l.mu.Unlock()
	return map[string]any{"type": "observability", "at": t.Unix(), "sources": sources}
}

// Actualiser : tout relire maintenant et poster (après un nouveau jeton, ou sur demande de la console).
func (l *Lecteur) Actualiser(ctx context.Context) {
	if m := l.Relever(ctx, true); m != nil && l.Envoyer != nil {
		l.Envoyer(m)
	}
}

// Tourner : lecture au démarrage, puis toutes les 15 s des sources dues.
func (l *Lecteur) Tourner(ctx context.Context) {
	if l.Envoyer == nil || l.Manifeste == nil || len(l.Manifeste.Observability) == 0 {
		return
	}
	l.Actualiser(ctx)
	t := time.NewTicker(pas)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if m := l.Relever(ctx, false); m != nil {
				l.Envoyer(m)
			}
		}
	}
}
