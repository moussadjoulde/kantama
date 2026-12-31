package manifeste

import (
	"net"
	"net/netip"
	"regexp"
	"slices"
	"strings"
)

// Lot N10 (docs/protocole-central-agent.md §62) : enregistrements DNS attendus. L'agent résout lui-même, depuis le serveur,
// les SEULS noms déclarés ici et compare la réponse à l'attente déclarée ; un écart ouvre une alerte au central.
//
//	dns:
//	  resolver: 1.1.1.1            # facultatif : sinon, le résolveur du serveur
//	  records:
//	    - {name: kaloumshop.example, type: MX, expect: [route1.mx.cloudflare.net, route2.mx.cloudflare.net, route3.mx.cloudflare.net]}
//	    - {name: kaloumshop.example, type: TXT, contains: "v=spf1 include:_spf.mx.cloudflare.net"}
//	    - {name: kaloumshop.example, type: A, within: [188.114.96.0/20, 104.16.0.0/13]}

// Types d'enregistrement pris en charge.
var TypesDNS = []string{"A", "AAAA", "CNAME", "MX", "TXT", "NS"}

const (
	enregistrementsMax = 50
	valeursMax         = 20
)

var reNomDNS = regexp.MustCompile(`^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]\.?$`)

// DNSAttendus : le bloc dns.
type DNSAttendus struct {
	Resolver string               `yaml:"resolver"`
	Records  []*EnregistrementDNS `yaml:"records"`
}

// EnregistrementDNS : un nom, un type et UNE attente (expect, within ou contains).
type EnregistrementDNS struct {
	Name     string   `yaml:"name"`
	Type     string   `yaml:"type"`
	Expect   []string `yaml:"expect"`
	Within   []string `yaml:"within"`
	Contains string   `yaml:"contains"`

	plages []netip.Prefix
}

// Plages : les plages CIDR de within, analysées au chargement.
func (e *EnregistrementDNS) Plages() []netip.Prefix { return e.plages }

// Mode : « expect », « within » ou « contains ».
func (e *EnregistrementDNS) Mode() string {
	switch {
	case len(e.Within) > 0:
		return "within"
	case e.Contains != "":
		return "contains"
	}
	return "expect"
}

// NomNormal : minuscules, sans point final.
func NomNormal(s string) string {
	return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(s)), ".")
}

func (d *DNSAttendus) valider() error {
	if d == nil {
		return nil
	}
	if d.Resolver != "" {
		hote := d.Resolver
		if h, p, err := net.SplitHostPort(d.Resolver); err == nil {
			if p == "" {
				return echec("dns.resolver %q : port vide", d.Resolver)
			}
			hote = h
		}
		if _, err := netip.ParseAddr(hote); err != nil {
			return echec("dns.resolver %q : une adresse IP (avec ou sans port), jamais un nom", d.Resolver)
		}
	}
	if len(d.Records) == 0 || len(d.Records) > enregistrementsMax {
		return echec("dns.records : de 1 à %d enregistrements", enregistrementsMax)
	}
	vus := map[string]bool{}
	for _, e := range d.Records {
		if e == nil {
			return echec("dns.records : enregistrement vide")
		}
		e.Name, e.Type = NomNormal(e.Name), strings.ToUpper(e.Type)
		if len(e.Name) > 253 || !reNomDNS.MatchString(e.Name) {
			return echec("dns : nom %q invalide", e.Name)
		}
		if !slices.Contains(TypesDNS, e.Type) {
			return echec("dns %s : type %q (A, AAAA, CNAME, MX, TXT, NS)", e.Name, e.Type)
		}
		cle := e.Name + " " + e.Type
		if vus[cle] {
			return echec("dns : %s %s déclaré deux fois", e.Name, e.Type)
		}
		vus[cle] = true
		attentes := 0
		for _, ok := range []bool{len(e.Expect) > 0, len(e.Within) > 0, e.Contains != ""} {
			if ok {
				attentes++
			}
		}
		if attentes != 1 {
			return echec("dns %s %s : une attente, et une seule : expect, within ou contains", e.Name, e.Type)
		}
		if len(e.Expect) > valeursMax || len(e.Within) > valeursMax || len(e.Contains) > 255 {
			return echec("dns %s %s : %d valeurs au plus, 255 caractères", e.Name, e.Type, valeursMax)
		}
		for i, v := range e.Expect {
			if strings.TrimSpace(v) == "" || len(v) > 255 || strings.ContainsAny(v, "\x00\n\r") {
				return echec("dns %s %s : valeur attendue vide ou trop longue", e.Name, e.Type)
			}
			switch e.Type {
			case "A", "AAAA":
				a, err := netip.ParseAddr(strings.TrimSpace(v))
				if err != nil || (e.Type == "A") != a.Is4() {
					return echec("dns %s %s : %q n'est pas une adresse %s", e.Name, e.Type, v, map[bool]string{true: "IPv4", false: "IPv6"}[e.Type == "A"])
				}
			case "CNAME", "MX", "NS":
				e.Expect[i] = NomNormal(v)
			}
		}
		if len(e.Within) > 0 {
			if e.Type != "A" && e.Type != "AAAA" {
				return echec("dns %s %s : within est réservé à A et AAAA", e.Name, e.Type)
			}
			for _, w := range e.Within {
				p, err := netip.ParsePrefix(strings.TrimSpace(w))
				if err != nil || (e.Type == "A") != p.Addr().Is4() {
					return echec("dns %s %s : plage %q invalide", e.Name, e.Type, w)
				}
				e.plages = append(e.plages, p.Masked())
			}
		}
		if e.Contains != "" && e.Type != "TXT" {
			return echec("dns %s %s : contains est réservé à TXT", e.Name, e.Type)
		}
	}
	return nil
}
