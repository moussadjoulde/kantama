package observation

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// MesureConteneur : un relevé `docker stats` (processeur en %, mémoire en octets).
type MesureConteneur struct {
	Service   string  `json:"service"`
	Env       string  `json:"env"`
	Nom       string  `json:"name"`
	CPU       float64 `json:"cpu"`
	Memoire   int64   `json:"mem"`
	MemLimite int64   `json:"mem_limit"`
}

// Route : requêtes d'une route pendant l'intervalle.
type Route struct {
	Route  string `json:"route"`
	Nombre int    `json:"count"`
}

// Requetes : requêtes d'un service « app » vues par kamal-proxy pendant l'intervalle.
type Requetes struct {
	Service string  `json:"service"`
	Env     string  `json:"env"`
	Nombre  int     `json:"count"`
	Erreurs int     `json:"errors"` // réponses 5xx
	P50     float64 `json:"p50_ms"`
	P95     float64 `json:"p95_ms"`
	P99     float64 `json:"p99_ms"`
	Routes  []Route `json:"routes"`
}

type ligneStats struct {
	ID       string `json:"ID"`
	Name     string `json:"Name"`
	CPUPerc  string `json:"CPUPerc"`
	MemUsage string `json:"MemUsage"`
}

var unites = map[string]float64{"b": 1, "kb": 1e3, "mb": 1e6, "gb": 1e9, "tb": 1e12, "kib": 1 << 10, "mib": 1 << 20, "gib": 1 << 30, "tib": 1 << 40}

// octets lit « 12.5MiB », « 1.9GiB », « 512kB », « 0B ».
func octets(s string) int64 {
	s = strings.TrimSpace(s)
	i := strings.IndexFunc(s, func(r rune) bool { return (r < '0' || r > '9') && r != '.' })
	if i <= 0 {
		return 0
	}
	v, err := strconv.ParseFloat(s[:i], 64)
	if err != nil {
		return 0
	}
	return int64(v * unites[strings.ToLower(strings.TrimSpace(s[i:]))])
}

func analyserStats(sortie []byte, conteneurs []Conteneur) []MesureConteneur {
	par := map[string]Conteneur{}
	for _, c := range conteneurs {
		par[c.ID] = c
		if len(c.ID) >= 12 {
			par[c.ID[:12]] = c
		}
		par[c.Nom] = c
	}
	var mesures []MesureConteneur
	sc := bufio.NewScanner(bytes.NewReader(sortie))
	for sc.Scan() {
		var l ligneStats
		if json.Unmarshal(sc.Bytes(), &l) != nil {
			continue
		}
		c, ok := par[l.ID]
		if !ok {
			if c, ok = par[l.Name]; !ok {
				continue
			}
		}
		cpu, _ := strconv.ParseFloat(strings.TrimSuffix(strings.TrimSpace(l.CPUPerc), "%"), 64)
		utilise, limite, _ := strings.Cut(l.MemUsage, "/")
		mesures = append(mesures, MesureConteneur{Service: c.Service, Env: c.Env, Nom: c.Nom, CPU: math.Round(cpu*100) / 100, Memoire: octets(utilise), MemLimite: octets(limite)})
	}
	return mesures
}

// requeteProxy : une ligne « Request » des journaux de kamal-proxy (JSON, durée en nanosecondes).
type requeteProxy struct {
	Msg      string `json:"msg"`
	Service  string `json:"service"`
	Path     string `json:"path"`
	Method   string `json:"method"`
	Status   int    `json:"status"`
	Duration int64  `json:"duration"`
	Agent    string `json:"user_agent"`
}

var segmentVariable = regexp.MustCompile(`^(?:[0-9]+|[0-9a-fA-F-]{16,}|[A-Za-z]+-[0-9]+)$`)

// normaliserRoute : « GET /v1/commandes/8812 » → « GET /v1/commandes/:id » (une route, pas une URL).
func normaliserRoute(methode, chemin string) string {
	chemin, _, _ = strings.Cut(chemin, "?")
	parties := strings.Split(chemin, "/")
	for i, p := range parties {
		if segmentVariable.MatchString(p) {
			parties[i] = ":id"
		}
	}
	return methode + " " + strings.Join(parties, "/")
}

func centile(v []float64, p float64) float64 {
	if len(v) == 0 {
		return 0
	}
	i := int(math.Ceil(p*float64(len(v)))) - 1
	if i < 0 {
		i = 0
	}
	return math.Round(v[i]*10) / 10
}

// analyserProxy agrège les requêtes par service kamal-proxy (« projet-env-service »). Les sondes de
// l'agent lui-même (user-agent kantama-agent/sonde) ne comptent pas comme du trafic.
func analyserProxy(sortie []byte, services map[string][2]string) []Requetes {
	type acc struct {
		r      Requetes
		durees []float64
		routes map[string]int
	}
	par := map[string]*acc{}
	sc := bufio.NewScanner(bytes.NewReader(sortie))
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		ligne := sc.Bytes()
		if i := bytes.IndexByte(ligne, '{'); i > 0 {
			ligne = ligne[i:]
		}
		var q requeteProxy
		if json.Unmarshal(ligne, &q) != nil || q.Msg != "Request" || strings.HasPrefix(q.Agent, "kantama-agent/") {
			continue
		}
		cible, ok := services[q.Service]
		if !ok {
			continue
		}
		a := par[q.Service]
		if a == nil {
			a = &acc{r: Requetes{Env: cible[0], Service: cible[1]}, routes: map[string]int{}}
			par[q.Service] = a
		}
		a.r.Nombre++
		if q.Status >= 500 {
			a.r.Erreurs++
		}
		a.durees = append(a.durees, float64(q.Duration)/1e6)
		a.routes[normaliserRoute(q.Method, q.Path)]++
	}
	liste := []Requetes{}
	for _, a := range par {
		sort.Float64s(a.durees)
		a.r.P50, a.r.P95, a.r.P99 = centile(a.durees, .5), centile(a.durees, .95), centile(a.durees, .99)
		for r, n := range a.routes {
			a.r.Routes = append(a.r.Routes, Route{Route: r, Nombre: n})
		}
		sort.Slice(a.r.Routes, func(i, j int) bool {
			if a.r.Routes[i].Nombre != a.r.Routes[j].Nombre {
				return a.r.Routes[i].Nombre > a.r.Routes[j].Nombre
			}
			return a.r.Routes[i].Route < a.r.Routes[j].Route
		})
		if len(a.r.Routes) > 8 {
			a.r.Routes = a.r.Routes[:8]
		}
		liste = append(liste, a.r)
	}
	sort.Slice(liste, func(i, j int) bool { return liste[i].Env+liste[i].Service < liste[j].Env+liste[j].Service })
	return liste
}

// Relever : le message « metrics » de l'intervalle écoulé.
func (o *Observateur) Relever(ctx context.Context, intervalle time.Duration) map[string]any {
	t := o.maintenant()
	conteneurs := o.Conteneurs(ctx)
	mesures := []MesureConteneur{}
	if len(conteneurs) > 0 {
		args := []string{"stats", "--no-stream", "--format", "{{json .}}"}
		for _, c := range conteneurs {
			args = append(args, c.ID)
		}
		cs, annuler := context.WithTimeout(ctx, 20*time.Second)
		if so, _, err := o.Docker.Lancer(cs, args...); err == nil {
			mesures = analyserStats(so, conteneurs)
		}
		annuler()
	}
	requetes := []Requetes{}
	if o.Proxy != "" && o.Manifeste != nil {
		services := map[string][2]string{}
		for _, nom := range o.Manifeste.ServicesDeployables() {
			for _, env := range o.Manifeste.Environments {
				services[o.Manifeste.Project.Name+"-"+env+"-"+nom] = [2]string{env, nom}
			}
		}
		depuis := o.depuisProxy
		if depuis.IsZero() {
			depuis = t.Add(-intervalle)
		}
		cs, annuler := context.WithTimeout(ctx, 20*time.Second)
		so, se, err := o.Docker.Lancer(cs, "logs", "--since", strconv.FormatFloat(float64(depuis.UnixNano())/1e9, 'f', 3, 64),
			"--until", strconv.FormatFloat(float64(t.UnixNano())/1e9, 'f', 3, 64), o.Proxy)
		annuler()
		if err == nil {
			requetes = analyserProxy(append(so, se...), services)
			o.depuisProxy = t
		}
	}
	m := map[string]any{"type": "metrics", "at": t.Unix(), "interval": int(intervalle.Seconds()),
		"containers": mesures, "requests": requetes}
	if o.Hote != nil {
		m["host"] = o.Hote.Relever()
	}
	return m
}

// Tourner relève toutes les `intervalle` et poste le message (même file que les sondes).
func (o *Observateur) Tourner(ctx context.Context, intervalle time.Duration) {
	if intervalle <= 0 || o.Envoyer == nil {
		return
	}
	o.depuisProxy = o.maintenant()
	if o.Hote != nil {
		o.Hote.Relever() // première lecture : les taux (processeur, réseau) du premier message en dépendent
	}
	t := time.NewTicker(intervalle)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			o.Envoyer(o.Relever(ctx, intervalle))
		}
	}
}
