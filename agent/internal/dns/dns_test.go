package dns

import (
	"bytes"
	"context"
	"net"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"

	"kantama/agent/internal/manifeste"
)

// faux : un résolveur dont les réponses sont écrites par l'essai (aucune requête réseau).
type faux struct {
	ip    map[string][]net.IP
	cname map[string]string
	mx    map[string][]*net.MX
	txt   map[string][]string
	ns    map[string][]*net.NS
	vus   []string
}

var introuvable = &net.DNSError{Err: "no such host", IsNotFound: true}

func (f *faux) LookupIP(_ context.Context, network, host string) ([]net.IP, error) {
	f.vus = append(f.vus, host)
	if x, ok := f.ip[network+" "+host]; ok {
		return x, nil
	}
	return nil, introuvable
}
func (f *faux) LookupCNAME(_ context.Context, host string) (string, error) {
	f.vus = append(f.vus, host)
	if x, ok := f.cname[host]; ok {
		return x, nil
	}
	return "", introuvable
}
func (f *faux) LookupMX(_ context.Context, name string) ([]*net.MX, error) {
	f.vus = append(f.vus, name)
	if x, ok := f.mx[name]; ok {
		return x, nil
	}
	return nil, introuvable
}
func (f *faux) LookupTXT(_ context.Context, name string) ([]string, error) {
	f.vus = append(f.vus, name)
	if x, ok := f.txt[name]; ok {
		return x, nil
	}
	return nil, introuvable
}
func (f *faux) LookupNS(_ context.Context, name string) ([]*net.NS, error) {
	f.vus = append(f.vus, name)
	if x, ok := f.ns[name]; ok {
		return x, nil
	}
	return nil, introuvable
}

// Les valeurs ci-dessous sont celles que le DNS public renvoyait pour kaloumshop.example le 18 novembre 2026.
const manifesteDNS = `version: 1
project: {name: kaloum-shop}
environments: [production]
dns:
  records:
    - {name: kaloumshop.example, type: A, within: [188.114.96.0/20, 104.16.0.0/13]}
    - {name: kaloumshop.example, type: AAAA, within: ["2a06:98c0::/29"]}
    - {name: kaloumshop.example, type: MX, expect: [route1.mx.cloudflare.net, route2.mx.cloudflare.net., ROUTE3.mx.cloudflare.net]}
    - {name: kaloumshop.example, type: TXT, contains: "v=spf1 include:_spf.mx.cloudflare.net"}
    - {name: kaloumshop.example, type: NS, expect: [braelyn.ns.cloudflare.com, kanye.ns.cloudflare.com]}
    - {name: www.kaloumshop.example, type: CNAME, expect: [kaloumshop.example]}
`

func reel() *faux {
	return &faux{
		ip: map[string][]net.IP{
			"ip4 kaloumshop.example": {net.ParseIP("188.114.97.2"), net.ParseIP("188.114.96.2")},
			"ip6 kaloumshop.example": {net.ParseIP("2a06:98c1:3121::2"), net.ParseIP("2a06:98c1:3120::2")},
		},
		mx:    map[string][]*net.MX{"kaloumshop.example": {{Host: "route3.mx.cloudflare.net.", Pref: 36}, {Host: "route1.mx.cloudflare.net.", Pref: 59}, {Host: "route2.mx.cloudflare.net.", Pref: 76}}},
		txt:   map[string][]string{"kaloumshop.example": {"v=spf1 include:_spf.mx.cloudflare.net include:_spf.google.com include:spf.brevo.com ~all", "google-site-verification=x"}},
		ns:    map[string][]*net.NS{"kaloumshop.example": {{Host: "kanye.ns.cloudflare.com."}, {Host: "braelyn.ns.cloudflare.com."}}},
		cname: map[string]string{"www.kaloumshop.example": "kaloumshop.example."},
	}
}

func TestConformeEtEcarts(t *testing.T) {
	m, err := manifeste.Analyser([]byte(manifesteDNS))
	if err != nil {
		t.Fatal(err)
	}
	f := reel()
	r := (&Verificateur{Manifeste: m, Resolveur: f}).Verifier(context.Background())
	if r.Resolver != "système" || len(r.Records) != 6 {
		t.Fatalf("relevé : %+v", r)
	}
	for _, x := range r.Records {
		if !x.OK {
			t.Fatalf("%s %s devrait être conforme : %+v", x.Name, x.Type, x)
		}
	}
	if strings.Join(r.Records[2].Values, ",") != "36 route3.mx.cloudflare.net,59 route1.mx.cloudflare.net,76 route2.mx.cloudflare.net" {
		t.Fatalf("MX : %v", r.Records[2].Values)
	}
	// Écarts : domaine sorti de Cloudflare, un MX en moins, SPF modifié, CNAME absent.
	f.ip["ip4 kaloumshop.example"] = []net.IP{net.ParseIP("5.75.1.2")}
	f.mx["kaloumshop.example"] = f.mx["kaloumshop.example"][:2]
	f.txt["kaloumshop.example"] = []string{"v=spf1 -all"}
	delete(f.cname, "www.kaloumshop.example")
	r = (&Verificateur{Manifeste: m, Resolveur: f}).Verifier(context.Background())
	a, mx, txt, cn := r.Records[0], r.Records[2], r.Records[3], r.Records[5]
	if a.OK || strings.Join(a.Extra, ",") != "5.75.1.2" {
		t.Fatalf("A hors des plages : %+v", a)
	}
	if mx.OK || strings.Join(mx.Missing, ",") != "route2.mx.cloudflare.net" {
		t.Fatalf("MX manquant : %+v", mx)
	}
	if txt.OK || cn.OK || !strings.Contains(cn.Error, "NXDOMAIN") {
		t.Fatalf("TXT et CNAME : %+v %+v", txt, cn)
	}
	// Seuls les noms déclarés sont résolus.
	for _, n := range f.vus {
		if n != "kaloumshop.example" && n != "www.kaloumshop.example" {
			t.Fatalf("nom non déclaré résolu : %s", n)
		}
	}
}

func TestBlocRefuse(t *testing.T) {
	r := func(a, b string) string { return strings.Replace(manifesteDNS, a, b, 1) }
	cas := map[string]string{
		"deux attentes":      r("type: A, within:", "type: A, expect: [1.2.3.4], within:"),
		"within sur MX":      r("type: MX, expect: [route1.mx.cloudflare.net, route2.mx.cloudflare.net., ROUTE3.mx.cloudflare.net]", "type: MX, within: [10.0.0.0/8]"),
		"contains sur A":     r("type: TXT, contains:", "type: A, contains:"),
		"type inconnu":       r("type: NS,", "type: SRV,"),
		"plage IPv6 pour A":  r("within: [188.114.96.0/20, 104.16.0.0/13]", "within: [\"2a06:98c0::/29\"]"),
		"nom invalide":       r("name: www.kaloumshop.example", "name: \"www kaloumshop.example\""),
		"résolveur par nom":  r("dns:\n", "dns:\n  resolver: dns.google\n"),
		"en double":          r("name: www.kaloumshop.example, type: CNAME", "name: kaloumshop.example, type: NS"),
		"adresse A attendue": r("type: A, within: [188.114.96.0/20, 104.16.0.0/13]", "type: A, expect: [\"2a06::1\"]"),
	}
	for nom, y := range cas {
		if _, err := manifeste.Analyser([]byte(y)); err == nil {
			t.Fatalf("%s : accepté", nom)
		}
	}
	if m, err := manifeste.Analyser([]byte(r("dns:\n", "dns:\n  resolver: 1.1.1.1\n"))); err != nil || m.DNS.Resolver != "1.1.1.1" {
		t.Fatalf("résolveur par adresse : %v", err)
	}
}

// Un agent d'avant ce lot décode kantama.yaml strictement : il REFUSE un manifeste qui déclare dns.
func TestAncienAgentRefuseLeBlocDNS(t *testing.T) {
	type avant struct {
		Version      int                        `yaml:"version"`
		Project      manifeste.Projet           `yaml:"project"`
		Environments []string                   `yaml:"environments"`
		ConfigFiles  []*manifeste.FichierConfig `yaml:"config_files"`
	}
	dec := yaml.NewDecoder(bytes.NewReader([]byte(manifesteDNS)))
	dec.KnownFields(true)
	var m avant
	if err := dec.Decode(&m); err == nil || !strings.Contains(err.Error(), "field dns not found") {
		t.Fatalf("un agent ancien aurait lu dns : %v", err)
	}
}

// Résolution réelle (résolveur du système) : « localhost » en A, dans 127.0.0.0/8.
func TestLocalhostReel(t *testing.T) {
	vals, err := Resoudre(context.Background(), net.DefaultResolver, "localhost", "A")
	if err != nil || len(vals) == 0 || !strings.HasPrefix(vals[0], "127.") {
		t.Fatalf("localhost : %v %v", vals, err)
	}
	e := &manifeste.EnregistrementDNS{Name: "localhost", Type: "A", Expect: []string{"127.0.0.1"}}
	if r := Comparer(e, vals); !r.OK {
		t.Fatalf("localhost devrait valoir 127.0.0.1 : %+v", r)
	}
}
