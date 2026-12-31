package central

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/deploiement"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/secrets"
	"kantama/agent/internal/webauthn"
)

// sceller : ce que fait le navigateur (lib/secrets.ts), pour l'essai réel seulement (l'agent ne scelle jamais).
func sceller(t *testing.T, pub []byte, ctx secrets.Contexte, valeur string) string {
	t.Helper()
	cle, err := ecdh.P256().NewPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	eph, _ := ecdh.P256().GenerateKey(rand.Reader)
	partage, _ := eph.ECDH(cle)
	ephPub := eph.PublicKey().Bytes()
	k, _ := hkdf.Key(sha256.New, partage, append(append([]byte{}, ephPub...), pub...), secrets.DomaineSecret, 32)
	b, _ := aes.NewCipher(k)
	g, _ := cipher.NewGCM(b)
	nonce := make([]byte, 12)
	_, _ = rand.Read(nonce)
	out := append(append(append([]byte{1}, ephPub...), nonce...), g.Seal(nil, nonce, []byte(valeur), ctx.DonneesAssociees())...)
	return webauthn.Encoder64(out)
}

// Essai réel (Git + Docker + kamal-proxy), activé par KANTAMA_DOCKER=1 :
//
//	KANTAMA_DOCKER=1 go test ./internal/central/ -run Reel -v
//
// Un service « app » est mis en ligne ; un lot de variables chiffré est appliqué : l'agent le vérifie,
// le déchiffre, écrit le fichier, remet le service en ligne dans un nouveau conteneur SANS requête
// perdue ; la page CGI du service affiche alors la nouvelle valeur ; une action métier qui l'affiche voit
// sa sortie masquée. Proxy, réseau, conteneurs et images portent un nom propre à l'essai, retirés à la fin.
func TestSecretsReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai Docker réel : KANTAMA_DOCKER=1 pour le lancer")
	}
	for _, outil := range []string{"git", "docker"} {
		if _, err := exec.LookPath(outil); err != nil {
			t.Skipf("%s absent", outil)
		}
	}
	ctx, annuler := context.WithTimeout(context.Background(), 8*time.Minute)
	defer annuler()
	alea := make([]byte, 3)
	_, _ = rand.Read(alea)
	suffixe := hex.EncodeToString(alea)
	if s := os.Getenv("KANTAMA_ESSAI"); s != "" {
		suffixe = s + "-" + suffixe
	}
	projet := "essai-sec-" + hex.EncodeToString(alea)

	// Dépôt : une page CGI qui affiche la variable MESSAGE vue par le conteneur.
	depot := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		out, err := exec.Command("git", append([]string{"-C", depot, "-c", "user.name=Essai", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v : %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	ecrire := func(nom, contenu string) {
		p := filepath.Join(depot, filepath.FromSlash(nom))
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(contenu), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	git("init", "--quiet", "--initial-branch", "main")
	ecrire("app/Dockerfile", "FROM busybox:1.37.0\nCOPY www /www\nRUN chmod 755 /www/cgi-bin/message\nCMD [\"httpd\", \"-f\", \"-p\", \"8080\", \"-h\", \"/www\"]\n")
	ecrire("app/www/up", "ok\n")
	ecrire("app/www/cgi-bin/message", "#!/bin/sh\necho \"Content-Type: text/plain\"\necho\necho \"MESSAGE=$MESSAGE\"\n")
	git("add", ".")
	git("commit", "--quiet", "-m", "page qui affiche MESSAGE")
	v1 := git("rev-parse", "HEAD")

	hote := "web." + hex.EncodeToString(alea) + ".kantama.test"
	m, err := manifeste.Analyser([]byte(fmt.Sprintf(`version: 1
project: {name: %s}
environments: [production]
services:
  - name: web
    kind: app
    deploy:
      repo: %q
      branch: main
      context: app
      port: 8080
      health: /up
      hosts: {production: [%s]}
actions:
  - id: web.afficher
    label: Afficher la variable
    level: single
    run: {service: web, command: [printenv, MESSAGE]}
`, projet, filepath.ToSlash(depot), hote)))
	if err != nil {
		t.Fatal(err)
	}
	l, _ := net.Listen("tcp", "127.0.0.1:0")
	port := l.Addr().(*net.TCPAddr).Port
	l.Close()

	dossier := t.TempDir()
	id, _ := identite.Creer(filepath.Join(dossier, "identite.pem"))
	cle, _, err := secrets.ChargerOuCreer(filepath.Join(dossier, secrets.FichierCle))
	if err != nil {
		t.Fatal(err)
	}
	mag := &secrets.Magasin{Dossier: dossier, Manifeste: m, Base: depot}
	mo := &deploiement.Moteur{Dossier: dossier, Manifeste: m, Cmd: deploiement.Systeme{Env: []string{"DOCKER_BUILDKIT=1",
		// Sous Windows, core.autocrlf=true ferait sortir le script CGI de « git archive » en CRLF (le shebang casserait).
		"GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=core.autocrlf", "GIT_CONFIG_VALUE_0=false"}}, PortHTTP: port,
		Proxy: "kantama-proxy-" + suffixe, ReseauDocker: "kantama-" + suffixe, FichierVariables: mag.FichierExistant}
	t.Cleanup(func() { nettoyerReel(projet, "kantama-proxy-"+suffixe, "kantama-"+suffixe) })
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Moteur: mo, Coffre: &secrets.Coffre{Cle: cle, Magasin: mag, Agent: id.Empreinte()},
		Actions: &actions.Executant{Manifeste: m, Base: depot, Cmd: actions.Systeme{}, EnLigne: mo.EnLigne, Secrets: mag.Valeurs, FichierVariables: mag.Fichier}}

	lire := func() (string, error) {
		req, _ := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/cgi-bin/message", port), nil)
		req.Host = hote
		r, err := (&http.Client{Timeout: 3 * time.Second}).Do(req)
		if err != nil {
			return "", err
		}
		defer r.Body.Close()
		b, _ := io.ReadAll(r.Body)
		if r.StatusCode != 200 {
			return "", fmt.Errorf("HTTP %d", r.StatusCode)
		}
		return strings.TrimSpace(string(b)), nil
	}

	// 1. Mise en ligne sans variable.
	if _, err := mo.Deployer(ctx, "production", "web", v1, "ord_essai_dep", func(string, string) {}); err != nil {
		t.Fatalf("déploiement : %v", err)
	}
	if corps, err := lire(); err != nil || corps != "MESSAGE=" {
		diag, _ := exec.Command("docker", "exec", mo.EnLigne("production", "web"), "sh", "-c", "ls -la /www /www/cgi-bin; wget -qO- http://127.0.0.1:8080/cgi-bin/message").CombinedOutput()
		t.Fatalf("avant le lot : %q %v\n%s", corps, err, diag)
	}

	// 2. Lot chiffré pour la clé de l'agent, comme le ferait la console.
	message := fmt.Sprintf("secret-reel-%s-Conakry é", hex.EncodeToString(alea))
	contexte := secrets.Contexte{Agent: id.Empreinte(), Projet: projet, Env: "production", Service: "web", Nom: "MESSAGE"}
	lot, _ := json.Marshal(secrets.Lot{V: 1, Agent: id.Empreinte(), Project: projet, Env: "production", Service: "web", KeyID: cle.ID(), Base: 0,
		Changes: []secrets.Changement{{Name: "MESSAGE", Op: "set", Value: sceller(t, cle.Publique(), contexte, message)}}})
	cat := m.Catalogue()
	acc := &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: "ord_essai_sec", Project: projet, Env: "production", Action: "core.secrets.apply"}, Action: cat["core.secrets.apply"],
		Valeurs: map[string]string{"service": "web", "batch": secrets.EmpreinteLot(lot)}, SHA256: "ab", PieceJointe: lot}
	if err := ex.Reserver(acc); err != nil {
		t.Fatalf("lot refusé : %v", err)
	}

	// Tir continu pendant la remise en ligne : aucune requête perdue.
	var fin atomic.Bool
	var total, erreurs atomic.Int64
	var vues sync.Map
	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !fin.Load() {
				corps, err := lire()
				total.Add(1)
				if err != nil {
					erreurs.Add(1)
					t.Logf("requête en échec pendant la remise en ligne : %v", err)
				} else {
					vues.Store(corps, true)
				}
				time.Sleep(20 * time.Millisecond)
			}
		}()
	}
	ex.Lancer(acc)
	ex.Attendre()
	time.Sleep(500 * time.Millisecond)
	fin.Store(true)
	wg.Wait()

	var res Resultat
	var tout []string
	for _, msg := range boite.prendre() {
		b, _ := json.Marshal(msg)
		tout = append(tout, string(b))
		if msg["type"] == "result" {
			o, _ := webauthn.Decoder64(msg["result"].(string))
			tout = append(tout, string(o))
			_ = json.Unmarshal(o, &res)
		}
	}
	if res.Status != "succeeded" || res.Effect != "redeployed" || res.Commit != v1 {
		t.Fatalf("résultat : %+v\n%s", res, strings.Join(tout, "\n"))
	}
	t.Logf("remise en ligne : %d requêtes, %d erreurs", total.Load(), erreurs.Load())
	if erreurs.Load() != 0 || total.Load() < 10 {
		t.Fatalf("remise en ligne : %d erreurs sur %d", erreurs.Load(), total.Load())
	}
	if _, ok := vues.Load("MESSAGE=" + message); !ok {
		corps, _ := lire()
		t.Fatalf("la nouvelle valeur n'est pas servie : %q", corps)
	}
	if corps, _ := lire(); corps != "MESSAGE="+message {
		t.Fatalf("après le lot : %q", corps)
	}

	// 3. Une action métier qui affiche le secret : sa sortie est masquée avant de partir.
	afficher := &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: "ord_essai_aff", Project: projet, Env: "production", Action: "web.afficher"}, Action: cat["web.afficher"],
		Valeurs: map[string]string{}, SHA256: "ab"}
	if err := ex.Reserver(afficher); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(afficher)
	ex.Attendre()
	sortie := []string{}
	for _, msg := range boite.prendre() {
		b, _ := json.Marshal(msg)
		tout = append(tout, string(b))
		if msg["type"] == "execution" && msg["step"] == "sortie" {
			sortie = append(sortie, msg["line"].(string))
		}
		if msg["type"] == "result" {
			o, _ := webauthn.Decoder64(msg["result"].(string))
			tout = append(tout, string(o))
			_ = json.Unmarshal(o, &res)
		}
	}
	if res.Status != "succeeded" || len(sortie) != 1 || sortie[0] != "••••" || res.Tail[0] != "••••" {
		t.Fatalf("sortie de l'action : %q, résultat %+v", sortie, res)
	}
	for _, x := range tout {
		if strings.Contains(x, message) {
			t.Fatalf("valeur transmise au central : %s", x)
		}
	}
	// Ce que le central reçoit n'a pas changé de nature : le fichier, lui, la contient (0600).
	contenu, _ := os.ReadFile(mag.Fichier("production", "web"))
	if !strings.Contains(string(contenu), "MESSAGE="+message+"\n") {
		t.Fatalf("fichier : %s", contenu)
	}
}

func nettoyerReel(projet, proxy, reseau string) {
	ctx := context.Background()
	if ids, err := exec.Command("docker", "ps", "-aq", "--filter", "label=kantama.projet="+projet).Output(); err == nil {
		for _, id := range strings.Fields(string(ids)) {
			_ = exec.CommandContext(ctx, "docker", "rm", "-f", id).Run()
		}
	}
	_ = exec.CommandContext(ctx, "docker", "rm", "-f", proxy).Run()
	_ = exec.CommandContext(ctx, "docker", "network", "rm", reseau).Run()
	_ = exec.CommandContext(ctx, "docker", "volume", "rm", proxy+"-config").Run()
	if ids, err := exec.Command("docker", "images", "-q", "--filter", "label=kantama.projet="+projet).Output(); err == nil {
		for _, id := range strings.Fields(string(ids)) {
			_ = exec.CommandContext(ctx, "docker", "image", "rm", "-f", id).Run()
		}
	}
}
