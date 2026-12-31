package central_test

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"kantama/agent/internal/central"
	"kantama/agent/internal/confiance"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
	"kantama/agent/internal/webauthn/webauthntest"
)

const code = "K7Q-4M2-XP9"

var pol = central.Politique{RPID: "console.exemple.com", Origins: []string{"https://console.exemple.com"}}

// fauxCentral joue le serveur central pour l'enrôlement.
type fauxCentral struct {
	t         *testing.T
	pub       ed25519.PublicKey
	appels    atomic.Int32
	issue     string // "approved" ou "refused"
	confiance []webauthn.Cle
	politique *central.Politique // nil : pol
}

func (f *fauxCentral) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/v1/agents/enrolement":
		var d struct {
			Code, PublicKey, Fingerprint, Hostname, Version, OS, Proof string
		}
		var brut map[string]string
		_ = json.NewDecoder(r.Body).Decode(&brut)
		d.Code, d.PublicKey, d.Fingerprint, d.Proof = brut["code"], brut["public_key"], brut["fingerprint"], brut["proof"]
		if d.Code != code {
			http.Error(w, `{"detail":"code inconnu"}`, http.StatusNotFound)
			return
		}
		pub, _ := webauthn.Decoder64(d.PublicKey)
		sig, _ := webauthn.Decoder64(d.Proof)
		if identite.EmpreinteDe(pub) != d.Fingerprint || !identite.VerifierDomaine(pub, sig, identite.DomaineEnrolement, []byte(d.Code), []byte(d.Fingerprint)) {
			http.Error(w, `{"detail":"preuve invalide"}`, http.StatusUnprocessableEntity)
			return
		}
		f.pub = pub
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"agent_id":"agt_test","status":"pending"}`))
	case r.Method == http.MethodGet && r.URL.Path == "/v1/agents/enrolement/agt_test":
		at := r.Header.Get("X-Kantama-Agent-Time")
		sig, _ := webauthn.Decoder64(r.Header.Get("X-Kantama-Agent-Proof"))
		n, _ := strconv.ParseInt(at, 10, 64)
		if time.Since(time.Unix(n, 0)).Abs() > time.Minute || !identite.VerifierDomaine(f.pub, sig, identite.DomaineEnrolementEtat, []byte("agt_test"), []byte(at)) {
			http.Error(w, `{"detail":"preuve invalide"}`, http.StatusUnauthorized)
			return
		}
		if f.appels.Add(1) < 2 {
			_, _ = w.Write([]byte(`{"status":"pending"}`))
			return
		}
		rep := map[string]any{"status": f.issue}
		if f.issue == "approved" {
			rep["trust"] = map[string]any{"version": 1, "keys": f.confiance}
			rep["policy"] = pol
			if f.politique != nil {
				rep["policy"] = f.politique
			}
		}
		_ = json.NewEncoder(w).Encode(rep)
	default:
		http.NotFound(w, r)
	}
}

func nouvelleIdentite(t *testing.T, dossier string) *identite.Identite {
	t.Helper()
	id, err := identite.Creer(filepath.Join(dossier, "identite.pem"))
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func enroler(t *testing.T, url, dossier string, id *identite.Identite, c string) (*central.Etat, error) {
	ctx, annuler := context.WithTimeout(context.Background(), 5*time.Second)
	defer annuler()
	return central.Enroler(ctx, central.OptionsEnrolement{Central: url + "/", Code: c, Dossier: dossier, Identite: id, Intervalle: 10 * time.Millisecond})
}

func TestEnrolementApprouve(t *testing.T) {
	pc := webauthntest.NouveauES256("PC HP")
	f := &fauxCentral{t: t, issue: "approved", confiance: []webauthn.Cle{pc.Cle}}
	srv := httptest.NewServer(f)
	defer srv.Close()
	dossier := t.TempDir()
	id := nouvelleIdentite(t, dossier)

	etat, err := enroler(t, srv.URL, dossier, id, " k7q-4m2-xp9 ")
	if err != nil {
		t.Fatal(err)
	}
	if etat.AgentID != "agt_test" || etat.Central != srv.URL || etat.Policy.RPID != pol.RPID {
		t.Fatalf("état : %+v", etat)
	}
	relu, err := central.ChargerEtat(dossier)
	if err != nil || relu.AgentID != "agt_test" {
		t.Fatalf("central.json : %v %+v", err, relu)
	}
	l, err := confiance.Charger(filepath.Join(dossier, central.FichierConfiance))
	if err != nil || l.Taille() != 1 {
		t.Fatalf("confiance.json : %v", err)
	}

	// Second enrôlement : la liste existante n'est jamais remplacée par le central.
	intrus := webauthntest.NouveauES256("intrus")
	f2 := &fauxCentral{t: t, issue: "approved", confiance: []webauthn.Cle{intrus.Cle}}
	srv2 := httptest.NewServer(f2)
	defer srv2.Close()
	if _, err := enroler(t, srv2.URL, dossier, id, code); err != nil {
		t.Fatal(err)
	}
	l, _ = confiance.Charger(filepath.Join(dossier, central.FichierConfiance))
	if _, ok := l.Trouver(intrus.Cle.ID); ok || l.Taille() != 1 {
		t.Fatal("le central a pu remplacer la liste de confiance")
	}
}

// Reprise : l'enrôlement a été interrompu après l'échange du code (code consommé, agent inscrit au
// central). La même identité reprend l'attente sans code et termine ; une autre identité ne le peut pas.
func TestEnrolementRepris(t *testing.T) {
	pc := webauthntest.NouveauES256("PC HP")
	f := &fauxCentral{t: t, issue: "approved", confiance: []webauthn.Cle{pc.Cle}}
	srv := httptest.NewServer(f)
	defer srv.Close()
	dossier := t.TempDir()
	id := nouvelleIdentite(t, dossier)
	f.pub = id.Public // inscrit lors de la première tentative (le POST du code n'est pas rejoué)

	ctx, annuler := context.WithTimeout(context.Background(), 5*time.Second)
	defer annuler()
	// Une autre identité ne peut pas reprendre : sa preuve est refusée.
	autre := nouvelleIdentite(t, t.TempDir())
	if _, err := central.Enroler(ctx, central.OptionsEnrolement{Central: srv.URL, Dossier: t.TempDir(), Identite: autre, Intervalle: 10 * time.Millisecond, Reprendre: "agt_test"}); err == nil {
		t.Fatal("une autre identité a pu reprendre l'enrôlement")
	}
	if _, err := central.Enroler(ctx, central.OptionsEnrolement{Central: srv.URL, Identite: id, Reprendre: "pas-un-agent"}); err == nil {
		t.Fatal("identifiant invalide accepté")
	}
	etat, err := central.Enroler(ctx, central.OptionsEnrolement{Central: srv.URL, Dossier: dossier, Identite: id, Intervalle: 10 * time.Millisecond, Reprendre: "agt_test"})
	if err != nil {
		t.Fatal(err)
	}
	if etat.AgentID != "agt_test" || etat.Policy.RPID != pol.RPID {
		t.Fatalf("état : %+v", etat)
	}
	l, err := confiance.Charger(filepath.Join(dossier, central.FichierConfiance))
	if err != nil || l.Taille() != 1 {
		t.Fatalf("confiance.json : %v", err)
	}
}

// App mobile native (Android) : son origine « android:apk-key-hash:… » s'épingle comme celle de la
// console ; une origine malformée fait refuser toute la politique, sans rien écrire.
func TestEnrolementOriginesDeLApp(t *testing.T) {
	pc := webauthntest.NouveauES256("PC HP")
	android := "android:apk-key-hash:" + webauthn.Encoder64(make([]byte, 32))
	f := &fauxCentral{t: t, issue: "approved", confiance: []webauthn.Cle{pc.Cle},
		politique: &central.Politique{RPID: pol.RPID, Origins: []string{"https://console.exemple.com", android}}}
	srv := httptest.NewServer(f)
	defer srv.Close()
	dossier := t.TempDir()
	etat, err := enroler(t, srv.URL, dossier, nouvelleIdentite(t, dossier), code)
	if err != nil {
		t.Fatal(err)
	}
	if relu, _ := central.ChargerEtat(dossier); relu == nil || len(relu.Policy.Origins) != 2 || relu.Policy.Origins[1] != android || etat.Policy.Webauthn().Origines[1] != android {
		t.Fatalf("origine Android non épinglée : %+v", relu)
	}

	for _, mauvaise := range []string{"android:apk-key-hash:AAAA", "https://console.exemple.com/chemin", "http://console.exemple.com", "ios:bundle-id:app.kantama", "*"} {
		f := &fauxCentral{t: t, issue: "approved", confiance: []webauthn.Cle{pc.Cle},
			politique: &central.Politique{RPID: pol.RPID, Origins: []string{"https://console.exemple.com", mauvaise}}}
		srv := httptest.NewServer(f)
		dossier := t.TempDir()
		_, err := enroler(t, srv.URL, dossier, nouvelleIdentite(t, dossier), code)
		srv.Close()
		if !errors.Is(err, webauthn.ErrOrigineMalformee) {
			t.Fatalf("%q : refus attendu, obtenu %v", mauvaise, err)
		}
		if _, err := os.Stat(filepath.Join(dossier, central.FichierEtat)); !os.IsNotExist(err) {
			t.Fatalf("%q : central.json écrit malgré une politique refusée", mauvaise)
		}
	}
}

func TestEnrolementRefuseEtCodeInconnu(t *testing.T) {
	f := &fauxCentral{t: t, issue: "refused"}
	srv := httptest.NewServer(f)
	defer srv.Close()
	dossier := t.TempDir()
	id := nouvelleIdentite(t, dossier)
	if _, err := enroler(t, srv.URL, dossier, id, code); !errors.Is(err, central.ErrRefuse) {
		t.Fatalf("refus attendu, obtenu %v", err)
	}
	if _, err := os.Stat(filepath.Join(dossier, central.FichierConfiance)); !os.IsNotExist(err) {
		t.Fatal("confiance.json écrit malgré le refus")
	}
	if _, err := enroler(t, srv.URL, dossier, id, "AAA-BBB-CCC"); err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("code inconnu : %v", err)
	}
}

// ---- Connexion WebSocket ----

type banc struct {
	id       *identite.Identite
	pc       *webauthntest.Authentificateur
	verif    *ordre.Verificateur
	recus    chan [2]string // reçu, signature
	inv      chan map[string]any
	cles     chan map[string]any // annonces de clé de chiffrement (lot 5), avant l'inventaire
	ordreMsg []string            // types reçus, dans l'ordre
	envois   chan []byte         // enveloppes à pousser
	fermer   websocket.StatusCode
	authOK   atomic.Bool
	agentID  string
	// Lot G : rapports hors ligne reçus ; accuser (true) répond « offline_ack » comme le central.
	horsLigne chan map[string]any
	accuser   bool
	// Lot H : file d'envoi. fileAccus annonce « queue: 1 » et accuse chaque élément numéroté ; fileMsgs reçoit
	// les éléments (résultats, avis, déroulé, sondes).
	fileAccus     bool
	fileSansAccus bool // annonce « queue » sans jamais accuser (coupure entre l'envoi et l'accusé)
	fileMsgs      chan map[string]any
}

func nouveauBanc(t *testing.T) *banc {
	t.Helper()
	dossier := t.TempDir()
	b := &banc{id: nouvelleIdentite(t, dossier), pc: webauthntest.NouveauES256("PC HP"),
		recus: make(chan [2]string, 4), horsLigne: make(chan map[string]any, 8), inv: make(chan map[string]any, 1), cles: make(chan map[string]any, 1), envois: make(chan []byte, 4), agentID: "agt_test"}
	m, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(dossier, "confiance.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := l.Ajouter(b.pc.Cle); err != nil {
		t.Fatal(err)
	}
	b.verif = ordre.Nouveau(ordre.Options{Agent: b.id.Empreinte(), Manifeste: m, Confiance: l, Politique: pol.Webauthn(), Demarrage: time.Now().Add(-time.Hour)})
	return b
}

func (b *banc) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/v1/agents/connexion" {
		http.NotFound(w, r)
		return
	}
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()
	ctx := r.Context()
	nonce := make([]byte, 32)
	_, _ = rand.Read(nonce)
	_ = wsjson(ctx, c, map[string]any{"type": "challenge", "nonce": webauthn.Encoder64(nonce)})
	var auth map[string]string
	if lireJSON(ctx, c, &auth) != nil {
		return
	}
	sig, _ := webauthn.Decoder64(auth["signature"])
	if auth["type"] != "auth" || auth["agent_id"] != b.agentID || !identite.VerifierDomaine(b.id.Public, sig, identite.DomaineConnexion, nonce) {
		c.Close(4401, "preuve invalide")
		return
	}
	if b.fermer != 0 {
		c.Close(b.fermer, "refusé")
		return
	}
	b.authOK.Store(true)
	pret := map[string]any{"type": "ready", "heartbeat": 1}
	if b.fileAccus || b.fileSansAccus {
		pret["queue"] = 1
	}
	_ = wsjson(ctx, c, pret)
	go func() {
		for env := range b.envois {
			_ = wsjson(ctx, c, map[string]any{"type": "order", "envelope": json.RawMessage(env)})
		}
	}()
	for {
		var m map[string]any
		if lireJSON(ctx, c, &m) != nil {
			return
		}
		if t, ok := m["type"].(string); ok && len(b.ordreMsg) < 4 {
			b.ordreMsg = append(b.ordreMsg, t)
		}
		switch m["type"] {
		case "key":
			select {
			case b.cles <- m:
			default:
			}
		case "inventory":
			select {
			case b.inv <- m:
			default:
			}
		case "receipt":
			b.recus <- [2]string{m["receipt"].(string), m["signature"].(string)}
		case "result", "notice", "execution", "probes":
			if b.fileMsgs != nil {
				b.fileMsgs <- m
			}
			if q, ok := m["queue"].(map[string]any); ok && b.fileAccus {
				_ = wsjson(ctx, c, map[string]any{"type": "queue_ack", "e": q["e"], "n": q["n"]})
			}
		case "offline":
			b.horsLigne <- m
			if b.accuser {
				rap, _ := m["report"].(map[string]any)
				octets, _ := webauthn.Decoder64(fmt.Sprint(rap["receipt"]))
				h := sha256.Sum256(octets)
				_ = wsjson(ctx, c, map[string]any{"type": "offline_ack", "order_id": rap["order_id"], "receipt_sha256": hex.EncodeToString(h[:])})
			}
		}
	}
}

func wsjson(ctx context.Context, c *websocket.Conn, v any) error {
	d, _ := json.Marshal(v)
	return c.Write(ctx, websocket.MessageText, d)
}

func lireJSON(ctx context.Context, c *websocket.Conn, v any) error {
	_, d, err := c.Read(ctx)
	if err != nil {
		return err
	}
	return json.Unmarshal(d, v)
}

func (b *banc) enveloppe(id string, emis, expire time.Time) []byte {
	o, _ := json.Marshal(map[string]any{
		"v": 1, "id": id, "agent": b.id.Empreinte(), "project": "kaloum-shop", "env": "production",
		"action": "payments.reconcile", "params": map[string]any{"reference": "PAY-1042"},
		"issued_at": emis.Unix(), "expires_at": expire.Unix(), "nonce": webauthn.Encoder64([]byte("0123456789abcdef")),
	})
	env := ordre.Enveloppe{Order: webauthn.Encoder64(o), Approvals: []webauthn.Assertion{
		b.pc.Signer(ordre.Defi(o), webauthntest.Options{RPID: pol.RPID, Origine: pol.Origins[0]})}}
	d, _ := json.Marshal(env)
	return d
}

func (b *banc) lancer(t *testing.T, url string) (context.CancelFunc, chan error) {
	ctx, annuler := context.WithCancel(context.Background())
	fin := make(chan error, 1)
	go func() {
		fin <- central.Connecter(ctx, central.OptionsConnexion{
			Etat: &central.Etat{Central: url, AgentID: b.agentID, Policy: pol}, Identite: b.id, Version: "test", Verifieur: b.verif,
			Inventaire: func(context.Context) ([]central.Service, central.ResumeManifeste) {
				return []central.Service{{Name: "api_core", Image: "api:1", State: "running"}}, central.ResumeManifeste{Project: "kaloum-shop"}
			},
			AttenteMax:     50 * time.Millisecond,
			CleChiffrement: []byte(`{"annonce":"essai"}`), CleChiffrementSignature: b.id.SignerDomaine(identite.DomaineCleChiffrement, []byte(`{"annonce":"essai"}`)),
		})
	}()
	return annuler, fin
}

func (b *banc) recu(t *testing.T) central.Recu {
	t.Helper()
	select {
	case r := <-b.recus:
		octets, _ := webauthn.Decoder64(r[0])
		sig, _ := webauthn.Decoder64(r[1])
		if !identite.VerifierDomaine(b.id.Public, sig, identite.DomaineRecu, octets) {
			t.Fatal("signature du reçu invalide")
		}
		var rc central.Recu
		if err := json.Unmarshal(octets, &rc); err != nil {
			t.Fatal(err)
		}
		return rc
	case <-time.After(5 * time.Second):
		t.Fatal("aucun reçu")
	}
	return central.Recu{}
}

func TestConnexionOrdresEtRecus(t *testing.T) {
	b := nouveauBanc(t)
	srv := httptest.NewServer(b)
	defer srv.Close()
	annuler, fin := b.lancer(t, srv.URL)
	defer func() { annuler(); <-fin }()

	select {
	case inv := <-b.inv:
		if inv["manifest"].(map[string]any)["project"] != "kaloum-shop" {
			t.Fatalf("inventaire : %v", inv)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("aucun inventaire")
	}
	// Lot 5 : l'annonce de la clé de chiffrement part à chaque connexion, signée, AVANT l'inventaire.
	select {
	case k := <-b.cles:
		octets, _ := webauthn.Decoder64(k["key"].(string))
		sig, _ := webauthn.Decoder64(k["signature"].(string))
		if string(octets) != `{"annonce":"essai"}` || !identite.VerifierDomaine(b.id.Public, sig, identite.DomaineCleChiffrement, octets) {
			t.Fatalf("annonce : %v", k)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("aucune annonce de clé")
	}
	if len(b.ordreMsg) < 2 || b.ordreMsg[0] != "key" || b.ordreMsg[1] != "inventory" {
		t.Fatalf("ordre des messages : %v", b.ordreMsg)
	}

	maintenant := time.Now()
	b.envois <- b.enveloppe("ordre-valide-000000001", maintenant, maintenant.Add(2*time.Minute))
	if r := b.recu(t); r.Status != "accepted" || r.OrderID != "ordre-valide-000000001" || r.Agent != b.id.Empreinte() || r.OrderSHA256 == "" {
		t.Fatalf("reçu : %+v", r)
	}
	b.envois <- b.enveloppe("ordre-expire-000000002", maintenant.Add(-10*time.Minute), maintenant.Add(-6*time.Minute))
	if r := b.recu(t); r.Status != "refused" || !strings.Contains(r.Reason, "expiré") {
		t.Fatalf("reçu : %+v", r)
	}
	// Rejeu du premier ordre : refusé.
	b.envois <- b.enveloppe("ordre-valide-000000001", maintenant, maintenant.Add(2*time.Minute))
	if r := b.recu(t); r.Status != "refused" {
		t.Fatalf("rejeu accepté : %+v", r)
	}
}

func TestConnexionRefuseeDefinitivement(t *testing.T) {
	b := nouveauBanc(t)
	b.fermer = central.FermetureInterdit
	srv := httptest.NewServer(b)
	defer srv.Close()
	annuler, fin := b.lancer(t, srv.URL)
	defer annuler()
	select {
	case err := <-fin:
		if !errors.Is(err, central.ErrDefinitif) {
			t.Fatalf("erreur définitive attendue, obtenu %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("l'agent continue de se reconnecter après 4403")
	}
}

func TestURLConnexion(t *testing.T) {
	cas := map[string]string{
		"https://central.kantama.app/": "wss://central.kantama.app/v1/agents/connexion",
		"http://127.0.0.1:8180":        "ws://127.0.0.1:8180/v1/agents/connexion",
	}
	for e, a := range cas {
		if g := central.URLConnexion(e); g != a {
			t.Fatalf("%s → %s, attendu %s", e, g, a)
		}
	}
}
