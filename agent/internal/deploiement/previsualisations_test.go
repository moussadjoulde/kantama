package deploiement

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"kantama/agent/internal/manifeste"
)

// Essai réel des prévisualisations (Git + Docker + kamal-proxy), activé par KANTAMA_DOCKER=1 :
//
//	KANTAMA_DOCKER=1 go test ./internal/deploiement/ -run Reel -v
//
// Production d'abord, puis prévisualisations d'autres branches à côté : chaque adresse sert la bonne
// version, la production ne perd aucune requête, un commit d'une autre branche est refusé, `max` et
// `ttl` (horloge simulée) sont tenus, « retirer » nettoie adresse, conteneur et image.
func TestPrevisualisationsReel(t *testing.T) {
	if os.Getenv("KANTAMA_DOCKER") != "1" {
		t.Skip("essai Docker réel : KANTAMA_DOCKER=1 pour le lancer")
	}
	for _, outil := range []string{"git", "docker"} {
		if _, err := exec.LookPath(outil); err != nil {
			t.Skipf("%s absent", outil)
		}
	}
	ctx, annuler := context.WithTimeout(context.Background(), 10*time.Minute)
	defer annuler()

	alea := hexa(3)
	projet := "essai-pv-" + alea
	depot := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		c := exec.Command("git", append([]string{"-C", depot, "-c", "user.name=Essai", "-c", "user.email=essai@kantama.test", "-c", "commit.gpgsign=false"}, args...)...)
		out, err := c.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v : %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	ecrire := func(nom, contenu string) {
		t.Helper()
		p := filepath.Join(depot, filepath.FromSlash(nom))
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(contenu), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Une branche par version servie : main (production), puis trois branches de travail.
	commitSur := func(branche, version string) string {
		git("checkout", "--quiet", branche)
		ecrire("app/www/version", version+"\n")
		git("commit", "--quiet", "-am", "version "+version)
		return git("rev-parse", "HEAD")
	}
	git("init", "--quiet", "--initial-branch", "main")
	ecrire("app/Dockerfile", "FROM busybox:1.36\nCOPY www /www\nCMD [\"httpd\", \"-f\", \"-p\", \"8080\", \"-h\", \"/www\"]\n")
	ecrire("app/www/up", "ok\n")
	ecrire("app/www/version", "prod-v1\n")
	git("add", ".")
	git("commit", "--quiet", "-m", "production v1")
	prod := git("rev-parse", "HEAD")
	for _, b := range []string{"feature/Nouvelle-Page", "essai-2", "essai-3"} {
		git("branch", b, "main")
	}
	pvA := commitSur("feature/Nouvelle-Page", "pv-a")
	pvB := commitSur("essai-2", "pv-b")
	pvC := commitSur("essai-3", "pv-c")
	git("checkout", "--quiet", "main")

	hoteProd := "web." + alea + ".kantama.test"
	domainePv := "pv-" + alea + ".kantama.test"
	yaml := fmt.Sprintf(`version: 1
project: {name: %s, label: Essai}
environments: [production, preproduction]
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
      previews: {environment: preproduction, host: "{branch}.%s", max: 2, ttl: 1h}
`, projet, filepath.ToSlash(depot), hoteProd, domainePv)
	m, err := manifeste.Analyser([]byte(yaml))
	if err != nil {
		t.Fatal(err)
	}
	// Horloge simulée : l'échéance se teste sans attendre une heure.
	var decalage atomic.Int64
	port := portLibre(t)
	mo := &Moteur{Dossier: t.TempDir(), Manifeste: m, Cmd: Systeme{Env: []string{"DOCKER_BUILDKIT=1"}},
		PortHTTP: port, Proxy: "kantama-proxy-essai-" + alea, ReseauDocker: "kantama-essai-" + alea,
		Maintenant: func() time.Time { return time.Now().Add(time.Duration(decalage.Load())) }}
	t.Cleanup(func() { nettoyer(projet, mo) })

	var journal []string
	var jmu sync.Mutex
	rapport := func(etape, ligne string) {
		jmu.Lock()
		journal = append(journal, etape+" | "+ligne)
		jmu.Unlock()
	}
	lire := func(hote string) (int, string) {
		req, _ := http.NewRequest("GET", fmt.Sprintf("http://127.0.0.1:%d/version", port), nil)
		req.Host = hote
		r, err := (&http.Client{Timeout: 3 * time.Second}).Do(req)
		if err != nil {
			return 0, err.Error()
		}
		defer r.Body.Close()
		b, _ := io.ReadAll(r.Body)
		return r.StatusCode, strings.TrimSpace(string(b))
	}
	hotePv := func(b string) string { return manifeste.SlugBranche(b) + "." + domainePv }
	// La production sous tir continu pendant `f` : aucune requête ne doit échouer ni changer de version.
	production := func(nom string, f func()) {
		t.Helper()
		var fin atomic.Bool
		var total, erreurs atomic.Int64
		var wg sync.WaitGroup
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for !fin.Load() {
					code, corps := lire(hoteProd)
					total.Add(1)
					if code != 200 || corps != "prod-v1" {
						erreurs.Add(1)
						t.Logf("production pendant %s : %d %q", nom, code, corps)
					}
					time.Sleep(15 * time.Millisecond)
				}
			}()
		}
		f()
		time.Sleep(300 * time.Millisecond)
		fin.Store(true)
		wg.Wait()
		t.Logf("%s : production %d requêtes, %d erreur(s)", nom, total.Load(), erreurs.Load())
		if erreurs.Load() != 0 || total.Load() < 10 {
			t.Fatalf("%s : la production a été perturbée (%d erreurs sur %d)", nom, erreurs.Load(), total.Load())
		}
	}
	refus := func(quoi string, err error, contient string) {
		t.Helper()
		if !errors.Is(err, ErrRefus) || !strings.Contains(err.Error(), contient) {
			t.Fatalf("%s : refus attendu (« %s »), obtenu %v", quoi, contient, err)
		}
	}

	// 1. Production.
	if _, err := mo.Deployer(ctx, "production", "web", prod, "ord_pv_0", rapport); err != nil {
		t.Fatalf("production : %v\n%s", err, strings.Join(journal, "\n"))
	}
	if code, corps := lire(hoteProd); code != 200 || corps != "prod-v1" {
		t.Fatalf("production : %d %q", code, corps)
	}

	// 2. Première prévisualisation, la production sous tir.
	var rA Resultat
	production("prévisualisation de feature/Nouvelle-Page", func() {
		if rA, err = mo.Previsualiser(ctx, "preproduction", "web", "feature/Nouvelle-Page", pvA, "ord_pv_1", rapport); err != nil {
			t.Errorf("prévisualisation A : %v\n%s", err, strings.Join(journal, "\n"))
		}
	})
	if rA.Hote != "feature-nouvelle-page."+domainePv || rA.Branche != "feature/Nouvelle-Page" || !strings.HasPrefix(rA.ImageID, "sha256:") {
		t.Fatalf("résultat A : %+v", rA)
	}
	if echeance := mo.maintenant().Add(time.Hour).Unix(); rA.Echeance < echeance-5 || rA.Echeance > echeance {
		t.Fatalf("échéance A : %d (attendu ≈ %d)", rA.Echeance, echeance)
	}
	if code, corps := lire(rA.Hote); code != 200 || corps != "pv-a" {
		t.Fatalf("adresse A : %d %q", code, corps)
	}

	// 3. Refus : commit d'une autre branche, branche de production, mauvais environnement, branche dangereuse.
	_, err = mo.Previsualiser(ctx, "preproduction", "web", "feature/Nouvelle-Page", pvB, "ord_pv_2", rapport)
	refus("commit d'une autre branche", err, "n'appartient pas à la branche feature/Nouvelle-Page")
	_, err = mo.Previsualiser(ctx, "preproduction", "web", "main", prod, "ord_pv_3", rapport)
	refus("branche de production", err, "branche de production")
	_, err = mo.Previsualiser(ctx, "production", "web", "essai-2", pvB, "ord_pv_4", rapport)
	refus("environnement", err, "se signent en preproduction")
	_, err = mo.Previsualiser(ctx, "preproduction", "web", "--upload-pack=x", pvB, "ord_pv_5", rapport)
	refus("branche dangereuse", err, "nom de branche refusé")
	if code, corps := lire(rA.Hote); code != 200 || corps != "pv-a" {
		t.Fatalf("après les refus, adresse A : %d %q", code, corps)
	}

	// 4. Deuxième prévisualisation ; la troisième dépasse max (2) et est refusée.
	rB, err := mo.Previsualiser(ctx, "preproduction", "web", "essai-2", pvB, "ord_pv_6", rapport)
	if err != nil {
		t.Fatalf("prévisualisation B : %v", err)
	}
	if code, corps := lire(rB.Hote); code != 200 || corps != "pv-b" {
		t.Fatalf("adresse B : %d %q", code, corps)
	}
	_, err = mo.Previsualiser(ctx, "preproduction", "web", "essai-3", pvC, "ord_pv_7", rapport)
	refus("au-delà de max", err, "limite de 2")
	if code, _ := lire(hotePv("essai-3")); code == 200 {
		t.Fatal("essai-3 servi malgré le refus")
	}

	// 5. Une branche déjà en ligne se met à jour (pas comptée deux fois), ancien conteneur retiré.
	pvA2 := commitSur("feature/Nouvelle-Page", "pv-a2")
	git("checkout", "--quiet", "main")
	decalage.Add(int64(30 * time.Minute))
	var rA2 Resultat
	production("mise à jour de feature/Nouvelle-Page", func() {
		if rA2, err = mo.Previsualiser(ctx, "preproduction", "web", "feature/Nouvelle-Page", pvA2, "ord_pv_8", rapport); err != nil {
			t.Errorf("mise à jour A : %v", err)
		}
	})
	if code, corps := lire(rA2.Hote); code != 200 || corps != "pv-a2" {
		t.Fatalf("adresse A après mise à jour : %d %q", code, corps)
	}
	if rA2.Echeance <= rA.Echeance {
		t.Fatalf("l'échéance doit repartir à la mise à jour : %d ≤ %d", rA2.Echeance, rA.Echeance)
	}
	if existe("container", rA.Conteneur) || existe("image", rA.Image) {
		t.Fatal("l'ancienne version de la branche aurait dû être retirée")
	}

	// 6. Inventaire : branches disponibles (sans main), prévisualisations en ligne.
	_ = mo.Etats(ctx, true)
	pv := mo.Previsualisations(ctx)
	if len(pv) != 1 || pv[0].Env != "preproduction" || pv[0].Max != 2 || pv[0].TTL != 3600 || pv[0].Production != "main" {
		t.Fatalf("inventaire : %+v", pv)
	}
	noms := map[string]string{}
	for _, b := range pv[0].Branches {
		noms[b.Nom] = b.SHA
	}
	if len(noms) != 3 || noms["feature/Nouvelle-Page"] != pvA2 || noms["essai-2"] != pvB || noms["essai-3"] != pvC || noms["main"] != "" {
		t.Fatalf("branches : %+v", pv[0].Branches)
	}
	if len(pv[0].EnLigne) != 2 || pv[0].EnLigne[0].Branche != "essai-2" || pv[0].EnLigne[1].Commit != pvA2 {
		t.Fatalf("en ligne : %+v", pv[0].EnLigne)
	}

	// 7. Retirer essai-2 : adresse, conteneur et image disparaissent ; la production ne bouge pas.
	production("retrait de essai-2", func() {
		if _, err := mo.RetirerPrevisu(ctx, "preproduction", "web", "essai-2", "ord_pv_9", rapport); err != nil {
			t.Errorf("retrait B : %v", err)
		}
	})
	if code, _ := lire(rB.Hote); code == 200 {
		t.Fatal("essai-2 toujours servi après retrait")
	}
	if existe("container", rB.Conteneur) || existe("image", rB.Image) {
		t.Fatal("retrait incomplet : conteneur ou image restants")
	}
	_, err = mo.RetirerPrevisu(ctx, "preproduction", "web", "essai-2", "ord_pv_10", rapport)
	refus("retrait d'une branche absente", err, "aucune prévisualisation")
	// Une place s'est libérée : essai-3 passe maintenant.
	rC, err := mo.Previsualiser(ctx, "preproduction", "web", "essai-3", pvC, "ord_pv_11", rapport)
	if err != nil {
		t.Fatalf("prévisualisation C : %v", err)
	}
	if code, corps := lire(rC.Hote); code != 200 || corps != "pv-c" {
		t.Fatalf("adresse C : %d %q", code, corps)
	}

	// 8. Échéance : 50 min plus tard, seule A (mise à jour il y a 50 min, ttl 1 h) tient encore… puis
	//    une heure de plus : tout est échu, l'agent retire et signale ; la production ne bouge pas.
	decalage.Add(int64(50 * time.Minute))
	var signalees []Previsu
	if errs := mo.Expirer(ctx, func(p Previsu) { signalees = append(signalees, p) }); len(errs) != 0 || len(signalees) != 0 {
		t.Fatalf("rien n'est encore échu : %v %+v", errs, signalees)
	}
	decalage.Add(int64(time.Hour))
	production("retrait des prévisualisations échues", func() {
		if errs := mo.Expirer(ctx, func(p Previsu) { signalees = append(signalees, p) }); len(errs) != 0 {
			t.Errorf("expiration : %v", errs)
		}
	})
	if len(signalees) != 2 {
		t.Fatalf("2 prévisualisations échues attendues : %+v", signalees)
	}
	for _, p := range []Resultat{rA2, rC} {
		if code, _ := lire(p.Hote); code == 200 {
			t.Fatalf("%s toujours servie après échéance", p.Hote)
		}
		if existe("container", p.Conteneur) || existe("image", p.Image) {
			t.Fatalf("échéance : %s pas nettoyée", p.Branche)
		}
	}
	if pv := mo.Previsualisations(ctx); len(pv[0].EnLigne) != 0 {
		t.Fatalf("inventaire après échéance : %+v", pv[0].EnLigne)
	}
	if code, corps := lire(hoteProd); code != 200 || corps != "prod-v1" {
		t.Fatalf("production à la fin : %d %q", code, corps)
	}
	if e := mo.Etats(ctx, false); e[0].Actuel == nil || e[0].Actuel.Commit != prod || e[1].Actuel != nil {
		t.Fatalf("état de la production modifié : %+v", e)
	}
}

func existe(quoi, nom string) bool {
	return exec.Command("docker", quoi, "inspect", nom).Run() == nil
}

func TestNomConteneurProdTientDansUnLabelDNS(t *testing.T) {
	n := nomConteneurProd(strings.Repeat("p", 63), "preproduction", strings.Repeat("s", 63), strings.Repeat("a", 40))
	if len(n) > 63 || !strings.HasPrefix(n, "kantama-") {
		t.Fatalf("%q (%d caractères)", n, len(n))
	}
	if c := nomConteneurProd("demo", "production", "web", strings.Repeat("b", 40)); !strings.HasPrefix(c, "kantama-demo-production-web-bbbbbbbbbbbb-") {
		t.Fatalf("nom court modifié : %q", c)
	}
}
