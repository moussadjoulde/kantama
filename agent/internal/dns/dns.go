// Package dns : lot N10 (docs/protocole-central-agent.md §62), enregistrements DNS attendus. L'agent résout lui-même, depuis
// le serveur (son résolveur, ou celui déclaré), les SEULS noms du bloc dns de kantama.yaml, et compare la réponse à l'attente :
//
//   - expect : ensemble exact (ordre et casse indifférents ; MX et NS comparés sur le nom d'hôte, sans la préférence) ;
//   - within : chaque adresse A ou AAAA dans l'une des plages CIDR ;
//   - contains : au moins un enregistrement TXT contient ce texte.
//
// Le relevé (message « dns_report », non signé) dit, par enregistrement, ce qui a été résolu (20 valeurs de 255 caractères
// au plus) et si cela correspond ; une résolution impossible le dit aussi, avec sa raison.
package dns

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"sort"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Resolveur : ce que l'agent demande au DNS (net.Resolver en production ; un faux dans les essais).
type Resolveur interface {
	LookupIP(ctx context.Context, network, host string) ([]net.IP, error)
	LookupCNAME(ctx context.Context, host string) (string, error)
	LookupMX(ctx context.Context, name string) ([]*net.MX, error)
	LookupTXT(ctx context.Context, name string) ([]string, error)
	LookupNS(ctx context.Context, name string) ([]*net.NS, error)
}

// Resultat : un enregistrement déclaré, tel que le serveur le résout.
type Resultat struct {
	Name     string   `json:"name"`
	Type     string   `json:"type"`
	Mode     string   `json:"mode"`     // expect, within, contains
	Expected []string `json:"expected"` // valeurs, plages ou texte attendus
	Values   []string `json:"values"`   // ce qui a été résolu
	OK       bool     `json:"ok"`
	Error    string   `json:"error,omitempty"`
	Missing  []string `json:"missing,omitempty"` // attendues et absentes (expect)
	Extra    []string `json:"extra,omitempty"`   // résolues et non attendues (expect), ou hors des plages (within)
}

// Releve : tous les enregistrements déclarés.
type Releve struct {
	At       int64      `json:"at"`
	Resolver string     `json:"resolver"` // « système » ou l'adresse déclarée
	Records  []Resultat `json:"records"`
}

// Verificateur : un par agent.
type Verificateur struct {
	Manifeste  *manifeste.Manifeste
	Resolveur  Resolveur // nil : celui du serveur, ou celui déclaré
	Maintenant func() time.Time
	Delai      time.Duration // par enregistrement (défaut 5 s)
}

// ResolveurDeclare : le résolveur du serveur, ou un résolveur DNS précis (adresse IP, port 53 par défaut).
func ResolveurDeclare(adresse string) Resolveur {
	if adresse == "" {
		return net.DefaultResolver
	}
	if _, _, err := net.SplitHostPort(adresse); err != nil {
		adresse = net.JoinHostPort(adresse, "53")
	}
	d := net.Dialer{Timeout: 5 * time.Second}
	return &net.Resolver{PreferGo: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
		return d.DialContext(ctx, network, adresse)
	}}
}

func borne(l []string) []string {
	sort.Strings(l)
	l = slices.Compact(l)
	if len(l) > 20 {
		l = l[:20]
	}
	for i, v := range l {
		if len(v) > 255 {
			l[i] = v[:255]
		}
	}
	return l
}

func raison(err error) string {
	var de *net.DNSError
	if errors.As(err, &de) {
		switch {
		case de.IsNotFound:
			return "aucun enregistrement de ce type, ou domaine introuvable (NXDOMAIN)"
		case de.IsTimeout:
			return "le résolveur n'a pas répondu à temps"
		}
		return "résolution impossible : " + de.Err
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "le résolveur n'a pas répondu à temps"
	}
	return "résolution impossible : " + err.Error()
}

// Resoudre : les valeurs d'un enregistrement, normalisées (minuscules, sans point final pour les noms).
func Resoudre(ctx context.Context, r Resolveur, nom, typ string) ([]string, error) {
	var vals []string
	switch typ {
	case "A", "AAAA":
		reseau := map[string]string{"A": "ip4", "AAAA": "ip6"}[typ]
		ips, err := r.LookupIP(ctx, reseau, nom)
		if err != nil {
			return nil, err
		}
		for _, ip := range ips {
			if a, ok := netip.AddrFromSlice(ip); ok {
				vals = append(vals, a.Unmap().String())
			}
		}
	case "CNAME":
		c, err := r.LookupCNAME(ctx, nom)
		if err != nil {
			return nil, err
		}
		vals = append(vals, manifeste.NomNormal(c))
	case "MX":
		mx, err := r.LookupMX(ctx, nom)
		if err != nil {
			return nil, err
		}
		for _, m := range mx {
			vals = append(vals, fmt.Sprintf("%d %s", m.Pref, manifeste.NomNormal(m.Host)))
		}
	case "TXT":
		t, err := r.LookupTXT(ctx, nom)
		if err != nil {
			return nil, err
		}
		vals = append(vals, t...)
	case "NS":
		ns, err := r.LookupNS(ctx, nom)
		if err != nil {
			return nil, err
		}
		for _, n := range ns {
			vals = append(vals, manifeste.NomNormal(n.Host))
		}
	default:
		return nil, fmt.Errorf("type %q non pris en charge", typ)
	}
	return borne(vals), nil
}

// hoteMX : « 10 mx.exemple.com » → « mx.exemple.com ».
func hoteMX(v string) string {
	if _, h, ok := strings.Cut(v, " "); ok {
		return h
	}
	return v
}

// Comparer : l'attente déclarée contre les valeurs résolues.
func Comparer(e *manifeste.EnregistrementDNS, vals []string) Resultat {
	r := Resultat{Name: e.Name, Type: e.Type, Mode: e.Mode(), Values: vals, Missing: []string{}, Extra: []string{}}
	switch r.Mode {
	case "within":
		r.Expected = append([]string{}, e.Within...)
		for _, v := range vals {
			a, err := netip.ParseAddr(v)
			dedans := err == nil && slices.ContainsFunc(e.Plages(), func(p netip.Prefix) bool { return p.Contains(a) })
			if !dedans {
				r.Extra = append(r.Extra, v)
			}
		}
		r.OK = len(vals) > 0 && len(r.Extra) == 0
	case "contains":
		r.Expected = []string{e.Contains}
		r.OK = slices.ContainsFunc(vals, func(v string) bool { return strings.Contains(v, e.Contains) })
	default:
		r.Expected = append([]string{}, e.Expect...)
		norme := func(v string) string {
			switch e.Type {
			case "MX":
				return hoteMX(v)
			case "TXT":
				return v
			}
			return strings.ToLower(v)
		}
		attendus, vus := map[string]bool{}, map[string]bool{}
		for _, x := range e.Expect {
			x = strings.TrimSpace(x)
			if e.Type == "A" || e.Type == "AAAA" {
				if a, err := netip.ParseAddr(x); err == nil {
					x = a.String()
				}
			}
			attendus[norme(x)] = true
		}
		for _, v := range vals {
			vus[norme(v)] = true
			if !attendus[norme(v)] {
				r.Extra = append(r.Extra, v)
			}
		}
		for x := range attendus {
			if !vus[x] {
				r.Missing = append(r.Missing, x)
			}
		}
		sort.Strings(r.Missing)
		r.OK = len(r.Missing) == 0 && len(r.Extra) == 0
	}
	return r
}

// Verifier : un relevé de tous les enregistrements déclarés.
func (v *Verificateur) Verifier(ctx context.Context) Releve {
	t := time.Now()
	if v.Maintenant != nil {
		t = v.Maintenant()
	}
	rel := Releve{At: t.Unix(), Resolver: "système", Records: []Resultat{}}
	d := v.Manifeste.DNS
	if d == nil {
		return rel
	}
	if d.Resolver != "" {
		rel.Resolver = d.Resolver
	}
	r := v.Resolveur
	if r == nil {
		r = ResolveurDeclare(d.Resolver)
	}
	delai := v.Delai
	if delai == 0 {
		delai = 5 * time.Second
	}
	for _, e := range d.Records {
		c, annuler := context.WithTimeout(ctx, delai)
		vals, err := Resoudre(c, r, e.Name, e.Type)
		annuler()
		if err != nil {
			x := Comparer(e, []string{})
			x.OK, x.Error = false, raison(err)
			rel.Records = append(rel.Records, x)
			continue
		}
		rel.Records = append(rel.Records, Comparer(e, vals))
	}
	return rel
}
