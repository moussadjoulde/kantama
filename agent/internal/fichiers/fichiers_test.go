package fichiers

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/manifeste"
)

// faux : un Commandeur qui répond « en marche » à docker compose ps, et dont le code de chaque commande lancée dans le service
// est choisi par l'essai (selon son dernier argument : « -t » pour le test, « reload » pour le rechargement).
type faux struct {
	mu     sync.Mutex
	lances [][]string
	codes  map[string]int
	vu     func(argv []string) // appelé à chaque commande (lit le fichier au moment du test)
}

func (f *faux) Executer(_ context.Context, ligne func(string, string), nom string, args ...string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	argv := append([]string{nom}, args...)
	f.lances = append(f.lances, argv)
	if f.vu != nil {
		f.vu(argv)
	}
	dernier := argv[len(argv)-1]
	if c := f.codes[dernier]; c != 0 {
		ligne(actions.FluxErreur, "nginx: [emerg] unexpected \"}\" in /etc/nginx/extra/securite.conf:3")
		return c, nil
	}
	ligne(actions.FluxErreur, "nginx: configuration file /etc/nginx/nginx.conf test is successful")
	return 0, nil
}

func (f *faux) Sortie(_ context.Context, _ string, args ...string) ([]byte, error) {
	if slices.Contains(args, "ps") {
		return []byte("c0ffee\n"), nil
	}
	return nil, nil
}

func (f *faux) commandes() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var l []string
	for _, a := range f.lances {
		l = append(l, a[len(a)-1])
	}
	return l
}

const ancienContenu = "add_header X-Frame-Options DENY;\n"
const nouveauContenu = "add_header X-Frame-Options SAMEORIGIN;\nadd_header X-Content-Type-Options nosniff;\n"

func preparer(t *testing.T) (*Gestionnaire, *faux, string) {
	t.Helper()
	dir := t.TempDir()
	compose := filepath.Join(dir, "docker-compose.yml")
	conf := filepath.Join(dir, "securite.conf")
	if err := os.WriteFile(compose, []byte("services: {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(conf, []byte(ancienContenu), 0o644); err != nil {
		t.Fatal(err)
	}
	y := `version: 1
project: {name: kaloum-shop}
environments: [production]
services:
  - {name: nginx, kind: compose, compose: ` + filepath.ToSlash(compose) + `}
config_files:
  - id: securite
    label: En-têtes de sécurité
    path: ` + filepath.ToSlash(conf) + `
    test: {service: nginx, command: [nginx, -t]}
    reload: {service: nginx, command: [nginx, -s, reload]}
  - id: lecture
    label: Lecture seule
    path: ` + filepath.ToSlash(filepath.Join(dir, "autre.conf")) + `
`
	m, err := manifeste.Analyser([]byte(y))
	if err != nil {
		t.Fatal(err)
	}
	f := &faux{codes: map[string]int{}}
	g := &Gestionnaire{Manifeste: m, Dossier: filepath.Join(dir, "agent"), Actions: &actions.Executant{Manifeste: m, Base: dir, Cmd: f}}
	return g, f, conf
}

func valeurs(nouveau, ancien string) map[string]string {
	return map[string]string{"file": "securite", "sha256": Empreinte([]byte(nouveau)), "previous_sha256": Empreinte([]byte(ancien))}
}

func rien(string, string) {}

func TestControlerAvantLeRecu(t *testing.T) {
	g, f, conf := preparer(t)
	ok := valeurs(nouveauContenu, ancienContenu)
	if err := g.Controler("production", ok, []byte(nouveauContenu)); err != nil {
		t.Fatalf("modification valable refusée : %v", err)
	}
	cas := map[string]struct {
		v     map[string]string
		piece string
		motif string
	}{
		"pièce différente de l'empreinte signée": {ok, nouveauContenu + "#", "empreinte différente"},
		"pièce absente":                     {ok, "", "pièce jointe manque"},
		"fichier modifié depuis sa lecture": {valeurs(nouveauContenu, "autre chose"), nouveauContenu, "modifié depuis sa lecture"},
		"signe de masquage":                 {valeurs("password ••••\n", ancienContenu), "password ••••\n", "signe de masquage"},
		"octet nul":                         {valeurs("a\x00b", ancienContenu), "a\x00b", "octet nul"},
		"fichier sans test":                 {map[string]string{"file": "lecture", "sha256": ok["sha256"], "previous_sha256": ok["previous_sha256"]}, nouveauContenu, "sans commande de test"},
	}
	for nom, c := range cas {
		if err := g.Controler("production", c.v, []byte(c.piece)); err == nil || !strings.Contains(err.Error(), c.motif) {
			t.Fatalf("%s : %v", nom, err)
		}
	}
	gros := strings.Repeat("x", manifeste.FichierTailleMax+1)
	if err := g.Controler("production", valeurs(gros, ancienContenu), []byte(gros)); err == nil || !strings.Contains(err.Error(), "Kio") {
		t.Fatalf("contenu trop gros accepté : %v", err)
	}
	if err := g.Controler("preproduction", ok, []byte(nouveauContenu)); err == nil {
		t.Fatal("environnement d'un autre fichier accepté")
	}
	if b, _ := os.ReadFile(conf); string(b) != ancienContenu || len(f.commandes()) != 0 {
		t.Fatalf("un refus a touché au fichier ou lancé une commande : %q %v", b, f.commandes())
	}
}

func TestLienJamaisSuivi(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("liens symboliques : essai Linux")
	}
	g, _, conf := preparer(t)
	cible := conf + ".vrai"
	if err := os.Rename(conf, cible); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(cible, conf); err != nil {
		t.Fatal(err)
	}
	if err := g.Controler("production", valeurs(nouveauContenu, ancienContenu), []byte(nouveauContenu)); err == nil || !strings.Contains(err.Error(), "lien") {
		t.Fatalf("lien suivi : %v", err)
	}
	if r := g.LireDemande(Demande{ID: "x", File: "securite"}); r["error"] == nil {
		t.Fatalf("lecture à travers un lien : %v", r)
	}
}

func TestAppliquerEnPlaceTesteRecharge(t *testing.T) {
	g, f, conf := preparer(t)
	avant, _ := os.Stat(conf)
	var vuAuTest string
	f.vu = func(argv []string) {
		if argv[len(argv)-1] == "-t" {
			b, _ := os.ReadFile(conf)
			vuAuTest = string(b)
		}
	}
	b, err := g.Appliquer(context.Background(), "ordre-1", "production", valeurs(nouveauContenu, ancienContenu), []byte(nouveauContenu), rien)
	if err != nil {
		t.Fatal(err)
	}
	apres, _ := os.Stat(conf)
	if !os.SameFile(avant, apres) {
		t.Fatal("le fichier a changé d'inode : un conteneur qui le monte seul ne verrait pas le nouveau contenu")
	}
	if vuAuTest != nouveauContenu || b.Phase != "reloaded" || b.Restored || b.After != b.Wanted || b.Before != Empreinte([]byte(ancienContenu)) {
		t.Fatalf("bilan : %+v (vu au test : %q)", b, vuAuTest)
	}
	if strings.Join(f.commandes(), ",") != "-t,reload" || b.Test == nil || b.Reload == nil || *b.Test.ExitCode != 0 {
		t.Fatalf("commandes : %v %+v", f.commandes(), b)
	}
	copies, _ := filepath.Glob(filepath.Join(g.Dossier, Dossier, "securite", "*-ordre-1.avant"))
	if len(copies) != 1 {
		t.Fatalf("copie de l'ancien contenu : %v", copies)
	}
	if c, _ := os.ReadFile(copies[0]); string(c) != ancienContenu {
		t.Fatalf("copie : %q", c)
	}
}

func TestTestRefuseAncienRemis(t *testing.T) {
	g, f, conf := preparer(t)
	f.codes["-t"] = 1
	b, err := g.Appliquer(context.Background(), "ordre-2", "production", valeurs(nouveauContenu, ancienContenu), []byte(nouveauContenu), rien)
	if err == nil || !strings.Contains(err.Error(), "test refusé") {
		t.Fatalf("test refusé non signalé : %v", err)
	}
	if c, _ := os.ReadFile(conf); string(c) != ancienContenu {
		t.Fatalf("ancien contenu non remis : %q", c)
	}
	if !b.Restored || b.Phase != "restored" || b.Reload != nil || b.After != b.Before || strings.Join(f.commandes(), ",") != "-t" {
		t.Fatalf("rien ne devait être rechargé : %+v %v", b, f.commandes())
	}
	if b.Test == nil || b.Test.ExitCode == nil || *b.Test.ExitCode != 1 || len(b.Test.Tail) == 0 {
		t.Fatalf("sortie du test absente du bilan : %+v", b.Test)
	}
}

func TestRechargementEnEchecAncienRemisEtRecharge(t *testing.T) {
	g, f, conf := preparer(t)
	n := 0
	f.vu = func(argv []string) {
		if argv[len(argv)-1] == "reload" {
			n++
			if n == 1 {
				f.codes["reload"] = 1
			} else {
				f.codes["reload"] = 0
			}
		}
	}
	b, err := g.Appliquer(context.Background(), "ordre-3", "production", valeurs(nouveauContenu, ancienContenu), []byte(nouveauContenu), rien)
	if err == nil || !strings.Contains(err.Error(), "rechargement en échec") {
		t.Fatalf("échec du rechargement non signalé : %v", err)
	}
	if c, _ := os.ReadFile(conf); string(c) != ancienContenu || !b.Restored {
		t.Fatalf("ancien contenu non remis : %q %+v", c, b)
	}
	if strings.Join(f.commandes(), ",") != "-t,reload,reload" {
		t.Fatalf("l'ancien contenu doit être rechargé : %v", f.commandes())
	}
}

func TestLectureMasquee(t *testing.T) {
	g, _, conf := preparer(t)
	if err := os.WriteFile(conf, []byte("auth_basic_user_file /etc/nginx/htpasswd;\nproxy_set_header Authorization \"Bearer abcdefghijklmnop\";\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := g.LireDemande(Demande{ID: "x", File: "securite"})
	texte, _ := r["content"].(string)
	if r["masked"] != true || r["editable"] != false || strings.Contains(texte, "abcdefghijklmnop") || !strings.Contains(texte, SigneMasque) {
		t.Fatalf("lecture : %v", r)
	}
	b, _ := os.ReadFile(conf)
	if r["sha256"] != Empreinte(b) {
		t.Fatal("l'empreinte doit être celle des octets réels")
	}
	if r := g.LireDemande(Demande{ID: "y", File: "inconnu"}); r["error"] == nil {
		t.Fatalf("fichier non déclaré lu : %v", r)
	}
	inv := g.Inventaire()
	if len(inv) != 2 || inv[0].SHA256 != Empreinte(b) || !inv[0].Editable || inv[1].Editable || inv[1].Error == "" {
		t.Fatalf("inventaire : %+v", inv)
	}
}

// Essai réel (KANTAMA_DOCKER=1) : un vrai nginx dont la configuration est un fichier MONTÉ SEUL (comme les .conf de
// KALOUM-SHOP). Un contenu refusé par « nginx -t » est remis ; un contenu valable est vu par le conteneur (même inode) et
// rechargé : l'en-tête ajouté apparaît dans la réponse.
func TestNginxReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai réel : KANTAMA_DOCKER=1")
	}
	suffixe := os.Getenv("KANTAMA_ESSAI")
	if suffixe == "" {
		suffixe = "go"
	}
	dir := filepath.Join(t.TempDir(), "kantama-essai-"+suffixe+"-n8")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	conf := filepath.Join(dir, "securite.conf")
	if err := os.WriteFile(conf, []byte("add_header X-Kantama avant always;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	f := filepath.Join(dir, "compose.yml")
	if err := os.WriteFile(f, []byte("services:\n  nginx:\n    image: nginx:1.27-alpine\n    volumes:\n      - ./securite.conf:/etc/nginx/conf.d/securite.conf:ro\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	dc := func(args ...string) string {
		out, _ := exec.Command("docker", append([]string{"compose", "-p", "kantama-essai-" + suffixe + "-n8", "-f", f}, args...)...).CombinedOutput()
		return strings.TrimSpace(string(out))
	}
	if out := dc("up", "-d"); strings.Contains(out, "rror") {
		t.Fatal(out)
	}
	t.Cleanup(func() { dc("down", "-t", "0") })
	y := "version: 1\nproject: {name: essai}\nenvironments: [production]\nservices:\n  - {name: nginx, kind: compose, compose: '" + filepath.ToSlash(f) + "'}\n" +
		"config_files:\n  - {id: securite, label: En-têtes, path: '" + filepath.ToSlash(conf) + "', test: {service: nginx, command: [nginx, -t]}, reload: {service: nginx, command: [nginx, -s, reload]}}\n"
	m, err := manifeste.Analyser([]byte(y))
	if err != nil {
		t.Fatal(err)
	}
	g := &Gestionnaire{Manifeste: m, Dossier: filepath.Join(dir, "agent"), Actions: &actions.Executant{Manifeste: m, Base: dir, Cmd: actions.Systeme{}}}
	entete := func() string {
		return dc("exec", "-T", "nginx", "wget", "-qS", "-O", "/dev/null", "http://127.0.0.1/")
	}
	for i := 0; i < 30 && !strings.Contains(entete(), "X-Kantama: avant"); i++ {
		time.Sleep(500 * time.Millisecond)
	}
	lire := func() []byte { b, _ := os.ReadFile(conf); return b }

	casse := "add_header X-Kantama ;\nbogus_directive on;\n"
	b, err := g.Appliquer(context.Background(), "reel-1", "production", map[string]string{"file": "securite", "sha256": Empreinte([]byte(casse)), "previous_sha256": Empreinte(lire())}, []byte(casse), rien)
	if err == nil || !b.Restored || string(lire()) != "add_header X-Kantama avant always;\n" {
		t.Fatalf("contenu refusé par nginx -t non remis : %v %+v", err, b)
	}
	t.Logf("refusé par nginx -t : %v ; dernière ligne : %v", err, b.Test.Tail)

	bon := "add_header X-Kantama apres always;\n"
	b, err = g.Appliquer(context.Background(), "reel-2", "production", map[string]string{"file": "securite", "sha256": Empreinte([]byte(bon)), "previous_sha256": Empreinte(lire())}, []byte(bon), rien)
	if err != nil || b.Phase != "reloaded" {
		t.Fatalf("contenu valable : %v %+v", err, b)
	}
	if vu := dc("exec", "-T", "nginx", "cat", "/etc/nginx/conf.d/securite.conf"); vu != strings.TrimSpace(bon) {
		t.Fatalf("le conteneur ne voit pas le nouveau contenu (inode changé ?) : %q", vu)
	}
	var e string
	for i := 0; i < 20; i++ {
		if e = entete(); strings.Contains(e, "X-Kantama: apres") {
			break
		}
		time.Sleep(300 * time.Millisecond)
	}
	if !strings.Contains(e, "X-Kantama: apres") {
		t.Fatalf("nginx n'a pas rechargé : %q", e)
	}
	t.Log("nouveau contenu vu par le conteneur et rechargé : X-Kantama: apres")
}
