package sondes

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// serveur : un vrai serveur HTTP local qu'on peut faire tomber puis revenir SUR LE MÊME PORT.
type serveur struct {
	t       *testing.T
	adr     string
	code    atomic.Int32
	attente atomic.Int64 // ms
	mu      sync.Mutex
	srv     *http.Server
}

func nouveauServeur(t *testing.T) *serveur {
	s := &serveur{t: t}
	s.code.Store(200)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	s.adr = l.Addr().String()
	s.servir(l)
	t.Cleanup(s.tomber)
	return s
}

func (s *serveur) servir(l net.Listener) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.srv = &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if ms := s.attente.Load(); ms > 0 {
			time.Sleep(time.Duration(ms) * time.Millisecond)
		}
		w.Header().Set("X-Host-Recu", r.Host)
		w.WriteHeader(int(s.code.Load()))
		_, _ = w.Write([]byte("ok"))
	})}
	go func() { _ = s.srv.Serve(l) }()
}

func (s *serveur) tomber() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.srv != nil {
		_ = s.srv.Close()
		s.srv = nil
	}
}

func (s *serveur) revenir() {
	var l net.Listener
	var err error
	for i := 0; i < 50; i++ { // le port vient d'être rendu : quelques essais suffisent
		if l, err = net.Listen("tcp", s.adr); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if err != nil {
		s.t.Fatalf("impossible de reprendre %s : %v", s.adr, err)
	}
	s.servir(l)
}

func TestSondeServiceQuiTombePuisRevient(t *testing.T) {
	s := nouveauServeur(t)
	c := Cible{Cle: "health/api", Service: "api", Kind: "compose", URL: "http://kantama:secret@" + s.adr + "/sante", Attendu: 200}
	ctx := context.Background()

	m := Sonder(ctx, c, time.Second)
	if !m.OK || m.Code != 200 || m.Erreur != "" || m.Key != "health/api" {
		t.Fatalf("service sain : %+v", m)
	}
	if strings.Contains(m.Target, "secret") || !strings.Contains(m.Target, s.adr+"/sante") {
		t.Fatalf("l'adresse envoyée au central ne doit pas porter d'identifiants : %q", m.Target)
	}

	s.code.Store(503)
	if m = Sonder(ctx, c, time.Second); m.OK || m.Code != 503 || m.Erreur != "code 503 (200 attendu)" {
		t.Fatalf("code inattendu : %+v", m)
	}

	s.tomber()
	if m = Sonder(ctx, c, time.Second); m.OK || m.Code != 0 || m.Erreur != "connexion refusée" {
		t.Fatalf("service arrêté : %+v", m)
	}

	s.code.Store(200)
	s.revenir()
	if m = Sonder(ctx, c, time.Second); !m.OK {
		t.Fatalf("service revenu : %+v", m)
	}

	s.attente.Store(600)
	debut := time.Now()
	if m = Sonder(ctx, c, 200*time.Millisecond); m.OK || m.Erreur != "délai dépassé" || time.Since(debut) > 2*time.Second {
		t.Fatalf("service trop lent : %+v en %s", m, time.Since(debut))
	}
	s.attente.Store(0)

	// Une redirection n'est pas suivie : elle compte comme un code inattendu.
	s.code.Store(302)
	if m = Sonder(ctx, c, time.Second); m.OK || m.Code != 302 {
		t.Fatalf("redirection : %+v", m)
	}
	// Code attendu déclaré (health.expect).
	c.Attendu = 302
	if m = Sonder(ctx, c, time.Second); !m.OK {
		t.Fatalf("code attendu 302 : %+v", m)
	}
}

func TestSondeParLeProxyAvecEnTeteHost(t *testing.T) {
	var recu atomic.Value
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		recu.Store(r.Host + r.URL.Path)
		w.WriteHeader(200)
	})}
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	go func() { _ = srv.Serve(l) }()
	defer srv.Close()
	port := l.Addr().(*net.TCPAddr).Port

	m, err := manifeste.Analyser([]byte(`version: 1
project: {name: demo}
environments: [production, preproduction]
services:
  - {name: api, kind: compose, compose: c.yml, health: {http: "http://127.0.0.1:9/sante"}}
  - {name: base, kind: compose, compose: c.yml}
  - name: web
    kind: app
    deploy: {repo: /tmp/x, branch: main, port: 3000, health: /up, hosts: {production: [demo.exemple.com]}}
`))
	if err != nil {
		t.Fatal(err)
	}
	cibles := Cibles(m, "", func(env, service string) bool { return env == "production" }, port, 0)
	if len(cibles) != 2 {
		t.Fatalf("2 sondes attendues (api compose, web en production ; base sans santé, web hors ligne en préproduction) : %+v", cibles)
	}
	if c := cibles[0]; c.Cle != "health/api" || c.Attendu != 200 || c.Env != "" {
		t.Fatalf("sonde compose : %+v", c)
	}
	web := cibles[1]
	if web.Cle != "app/production/web" || web.Hote != "demo.exemple.com" || web.URL != "http://127.0.0.1:"+strconv.Itoa(port)+"/up" {
		t.Fatalf("sonde app : %+v", web)
	}
	if r := Sonder(context.Background(), web, time.Second); !r.OK || recu.Load() != "demo.exemple.com/up" {
		t.Fatalf("le proxy doit recevoir Host = domaine et le chemin deploy.health : %+v, reçu %v", r, recu.Load())
	}
	if len(Cibles(m, "", nil, port, 0)) != 1 {
		t.Fatal("sans version en ligne, un service app n'est pas sondé")
	}
	if d := Domaines(m); len(d) != 1 || d[0].Host != "demo.exemple.com" || d[0].TLS {
		t.Fatalf("domaines : %+v", d)
	}
}

// certificatAutoSigne : un certificat d'essai pour `nom`, qui expire dans `reste`.
func certificatAutoSigne(t *testing.T, nom string, reste time.Duration) (tls.Certificate, *x509.Certificate) {
	cle, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	modele := &x509.Certificate{
		SerialNumber:          big.NewInt(42),
		Subject:               pkix.Name{CommonName: "Essai Kantama", Organization: []string{"Kantama essais"}},
		DNSNames:              []string{nom},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(reste),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, modele, modele, &cle.PublicKey, cle)
	if err != nil {
		t.Fatal(err)
	}
	x, _ := x509.ParseCertificate(der)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: cle}, x
}

func servirTLS(t *testing.T, c tls.Certificate) string {
	l, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{c}})
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { _ = srv.Close() })
	return l.Addr().String()
}

func TestCertificatAutoSigneProcheDeLEcheance(t *testing.T) {
	const nom = "essai.kantama.test"
	c, x := certificatAutoSigne(t, nom, 5*24*time.Hour)
	adr := servirTLS(t, c)
	d := DomaineCert{Host: nom, Service: "web", Env: "production", TLS: true}

	// Autorités du système : l'échéance et l'émetteur sont relevés, la chaîne est refusée.
	r := LireCertificat(context.Background(), d, adr, nil, 2*time.Second)
	if r.Valid || r.Erreur != "certificat émis par une autorité inconnue" {
		t.Fatalf("certificat auto-signé : %+v", r)
	}
	if r.NotAfter != x.NotAfter.Unix() || r.Issuer != "Essai Kantama · Kantama essais" || r.Host != nom || len(r.Names) != 1 {
		t.Fatalf("relevé : %+v", r)
	}
	if reste := time.Until(time.Unix(r.NotAfter, 0)); reste < 4*24*time.Hour || reste > 5*24*time.Hour {
		t.Fatalf("échéance relevée : dans %s", reste)
	}

	// Avec cette autorité dans les racines : valide.
	racines := x509.NewCertPool()
	racines.AddCert(x)
	if r = LireCertificat(context.Background(), d, adr, racines, 2*time.Second); !r.Valid || r.Erreur != "" {
		t.Fatalf("avec la bonne racine : %+v", r)
	}
	// Mauvais domaine : relevé quand même, mais refusé.
	autre := d
	autre.Host = "autre.kantama.test"
	if r = LireCertificat(context.Background(), autre, adr, racines, 2*time.Second); r.Valid || r.Erreur != "certificat établi pour un autre domaine" || r.NotAfter == 0 {
		t.Fatalf("autre domaine : %+v", r)
	}
	// Certificat expiré.
	cExp, xExp := certificatAutoSigne(t, nom, -time.Hour)
	racines.AddCert(xExp)
	if r = LireCertificat(context.Background(), d, servirTLS(t, cExp), racines, 2*time.Second); r.Valid || r.Erreur != "certificat expiré ou pas encore valide" {
		t.Fatalf("certificat expiré : %+v", r)
	}
	// Personne n'écoute.
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	ferme := l.Addr().String()
	l.Close()
	if r = LireCertificat(context.Background(), d, ferme, nil, time.Second); r.Valid || r.NotAfter != 0 || r.Erreur != "connexion refusée" {
		t.Fatalf("aucun serveur : %+v", r)
	}
}

func TestSondeurEnvoieMesuresEtCertificats(t *testing.T) {
	s := nouveauServeur(t)
	c, _ := certificatAutoSigne(t, "demo.exemple.com", 10*24*time.Hour)
	adrTLS := servirTLS(t, c)
	m, err := manifeste.Analyser([]byte(`version: 1
project: {name: demo}
environments: [production]
services:
  - {name: api, kind: compose, compose: c.yml, health: {http: "http://` + s.adr + `/sante"}}
  - name: web
    kind: app
    deploy: {repo: /tmp/x, branch: main, port: 3000, hosts: {production: [demo.exemple.com]}, tls: true}
`))
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var recus []map[string]any
	sd := &Sondeur{Manifeste: m, Intervalle: 50 * time.Millisecond, IntervalleC: time.Hour, Delai: time.Second,
		AdresseTLS: func(string) string { return adrTLS },
		Envoyer: func(x map[string]any) {
			mu.Lock()
			recus = append(recus, x)
			mu.Unlock()
		}}
	ctx, annuler := context.WithCancel(context.Background())
	fini := make(chan struct{})
	go func() { sd.Tourner(ctx); close(fini) }()
	time.Sleep(150 * time.Millisecond)
	s.tomber()
	time.Sleep(150 * time.Millisecond)
	annuler()
	<-fini

	mu.Lock()
	defer mu.Unlock()
	sondes, certs, okVu, koVu := 0, 0, false, false
	for _, x := range recus {
		switch x["type"] {
		case "probes":
			sondes++
			r := x["results"].([]Mesure)
			if len(r) != 1 || r[0].Key != "health/api" {
				t.Fatalf("une seule sonde (web n'a pas de version en ligne) : %+v", r)
			}
			okVu = okVu || r[0].OK
			koVu = koVu || (!r[0].OK && r[0].Erreur == "connexion refusée")
		case "certificates":
			certs++
			r := x["certificates"].([]Certificat)
			if len(r) != 1 || r[0].Host != "demo.exemple.com" || r[0].NotAfter == 0 || !r[0].TLS {
				t.Fatalf("certificats : %+v", r)
			}
		}
	}
	if sondes < 3 || certs != 1 || !okVu || !koVu {
		t.Fatalf("messages : %d sondes, %d certificats, sain vu %v, panne vue %v", sondes, certs, okVu, koVu)
	}
}
