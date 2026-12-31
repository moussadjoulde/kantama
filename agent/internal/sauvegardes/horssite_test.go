package sauvegardes

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Vecteurs officiels de la documentation AWS (Signature Version 4, exemples S3 « GET Bucket Lifecycle » et
// « Get Bucket (List Objects) ») : le signataire écrit à la main doit retrouver exactement leurs signatures.
func TestSignatureV4VecteursAWS(t *testing.T) {
	s := &S3{Region: "us-east-1", AccessKey: "AKIAIOSFODNN7EXAMPLE", Secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
		Maintenant: func() time.Time { return time.Date(2013, 5, 24, 0, 0, 0, 0, time.UTC) }}
	vide := "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	for _, c := range []struct{ url, sig string }{
		{"https://examplebucket.s3.amazonaws.com/?lifecycle", "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543"},
		{"https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J", "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"},
	} {
		req, _ := http.NewRequest(http.MethodGet, c.url, nil)
		s.signer(req, vide)
		if a := req.Header.Get("Authorization"); !strings.HasSuffix(a, "Signature="+c.sig) {
			t.Errorf("%s : %s", c.url, a)
		}
	}
}

// fauxS3 : un bucket en mémoire ; refuse toute requête sans signature de la bonne clé d'accès.
type fauxS3 struct {
	mu      sync.Mutex
	objets  map[string][]byte
	panne   bool
	requete []string
}

func (f *fauxS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requete = append(f.requete, r.Method+" "+r.URL.EscapedPath())
	if !strings.HasPrefix(r.Header.Get("Authorization"), "AWS4-HMAC-SHA256 Credential=AKIAESSAI0001/") || r.Header.Get("x-amz-content-sha256") != corpsNonSigne {
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, "<Error><Code>InvalidAccessKeyId</Code></Error>")
		return
	}
	if f.panne {
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	cle := r.URL.Path
	switch r.Method {
	case http.MethodPut:
		b, _ := io.ReadAll(r.Body)
		f.objets[cle] = b
	case http.MethodHead:
		b, ok := f.objets[cle]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Length", fmt.Sprint(len(b)))
	case http.MethodDelete:
		delete(f.objets, cle)
		w.WriteHeader(http.StatusNoContent)
	}
}

func TestCopieHorsSite(t *testing.T) {
	f := &fauxS3{objets: map[string][]byte{}}
	srv := httptest.NewServer(f)
	defer srv.Close()
	secours, err := NouvelleCleSecours()
	if err != nil {
		t.Fatal(err)
	}
	source := t.TempDir()
	marque := []byte("contrat-signe-du-client-0042")
	_ = os.WriteFile(filepath.Join(source, "contrat.txt"), bytes.Repeat(marque, 5000), 0o600)
	yaml := fmt.Sprintf(`version: 1
project: {name: essai}
environments: [production]
offsite:
  - name: r2
    endpoint: %s
    bucket: kantama-essai
    prefix: serveur-1
    access_key_id: AKIAESSAI0001
    secret: R2_SECRET
    recovery_key: %s
    keep: 2
backups:
  - {name: medias, kind: files, path: %q, every: 1h, keep: 5, offsite: r2}
`, srv.URL, secours.PubliqueTexte(), filepath.ToSlash(source))
	horloge := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	g, etat := gestionnaireEssai(t, yaml, &fauxDocker{}, &horloge)
	secret := ""
	g.Secret = func(env, cible, nom string) (string, bool) {
		if env != "production" || cible != "r2" || nom != "R2_SECRET" {
			t.Errorf("variable demandée : %s/%s/%s", env, cible, nom)
		}
		return secret, secret != ""
	}
	ctx := context.Background()
	var lignes []string
	rapport := func(e, l string) { lignes = append(lignes, l) }
	sauver := func() Bilan {
		t.Helper()
		if err := g.Reserver("medias"); err != nil {
			t.Fatal(err)
		}
		defer g.Liberer("medias")
		b, err := g.Sauvegarder(ctx, "medias", ParOrdre, "", rapport)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}

	// 1. Clé secrète pas encore saisie : la sauvegarde réussit, la copie hors site échoue et le dit.
	b := sauver()
	if b.Offsite == nil || b.Offsite.Status != "failed" || !strings.Contains(b.Offsite.Error, "R2_SECRET") {
		t.Fatalf("sans clé : %+v", b.Offsite)
	}
	if v := g.Inventorier(); v[0].Offsite == nil || v[0].Offsite.SecretSet || v[0].Offsite.Target != "r2" {
		t.Fatalf("vue sans clé : %+v", v[0].Offsite)
	}
	// Retentée par le planning, mais pas avant une heure.
	secret = "secret-essai"
	if _, ok := g.aRecopier(g.Manifeste.SauvegardeNommee("medias")); ok {
		t.Fatal("renvoi immédiat (attendu : une heure après la tentative)")
	}
	horloge = horloge.Add(61 * time.Minute)
	g.Passe(ctx, nil)
	if len(f.objets) != 1 {
		t.Fatalf("renvoi du planning : %d objets", len(f.objets))
	}

	// 2. Le fichier déposé : chiffré pour la clé de secours, sans clair, lisible SEULEMENT avec elle.
	var cle string
	var depose []byte
	for k, v := range f.objets {
		cle, depose = k, v
	}
	if !strings.HasPrefix(cle, "/kantama-essai/serveur-1/essai/medias/") || !strings.HasSuffix(cle, ".ksv") {
		t.Fatalf("clé de l'objet : %s", cle)
	}
	if bytes.Contains(depose, marque) {
		t.Fatal("du clair dans le bucket")
	}
	clair, err := dechiffrer(secours, ContexteSecours("essai", "medias"), depose)
	if err != nil || len(clair) == 0 {
		t.Fatalf("déchiffrement avec la clé de secours : %v", err)
	}
	if _, err := dechiffrer(g.Cle, ContexteSecours("essai", "medias"), depose); err == nil {
		t.Fatal("la clé de l'agent ouvre la copie hors site")
	}
	if _, err := dechiffrer(secours, ContexteSecours("essai", "autre"), depose); err == nil {
		t.Fatal("contexte d'une autre sauvegarde accepté")
	}
	sansClair(t, etat, marque)
	if _, err := os.Stat(filepath.Join(g.DossierDe("medias"))); err != nil {
		t.Fatal(err)
	}
	if m, _ := filepath.Glob(filepath.Join(g.DossierDe("medias"), "*"+extensionHorsSite)); len(m) != 0 {
		t.Fatalf("fichier temporaire resté : %v", m)
	}

	// 3. Rotation du bucket : keep 2.
	for i := 0; i < 3; i++ {
		horloge = horloge.Add(time.Hour)
		if b := sauver(); b.Offsite == nil || b.Offsite.Status != "succeeded" || b.Copy.Offsite == nil {
			t.Fatalf("envoi %d : %+v", i, b.Offsite)
		}
	}
	if len(f.objets) != 2 {
		t.Fatalf("rotation : %d objets dans le bucket", len(f.objets))
	}
	if v := g.Inventorier(); v[0].Offsite.Kept != 2 || !v[0].Offsite.SecretSet {
		t.Fatalf("vue : %+v", v[0].Offsite)
	}

	// 4. Stockage en panne : la sauvegarde locale tient, l'échec est gardé sur la copie.
	f.panne = true
	horloge = horloge.Add(time.Hour)
	b = sauver()
	if b.Copy == nil || b.Offsite.Status != "failed" || !strings.Contains(b.Offsite.Error, "503") {
		t.Fatalf("panne : %+v", b.Offsite)
	}
	if cs := g.Inventorier()[0].Copies; len(cs) == 0 || cs[0].Offsite == nil || cs[0].Offsite.Status != "failed" {
		t.Fatal("échec non gardé sur la copie")
	}

	// 5. Copie locale altérée : rien n'est envoyé.
	f.panne = false
	c := b.Copy
	p := filepath.Join(g.DossierDe("medias"), c.ID+extension)
	data, _ := os.ReadFile(p)
	data[len(data)-1] ^= 1
	_ = os.WriteFile(p, data, 0o600)
	_ = g.Reserver("medias")
	_, err = g.RecopierHorsSite(ctx, "medias", rapport)
	g.Liberer("medias")
	if err == nil || !strings.Contains(err.Error(), "empreinte") {
		t.Fatalf("copie altérée : %v", err)
	}
	// La clé secrète n'apparaît dans aucun message ni sur le disque.
	for _, l := range lignes {
		if strings.Contains(l, "secret-essai") {
			t.Fatalf("clé secrète dans le rapport : %s", l)
		}
	}
	sansClair(t, etat, []byte("secret-essai"))
}

func TestCleSecoursTexte(t *testing.T) {
	c, _ := NouvelleCleSecours()
	l, err := LireCleSecours(" " + c.Privee() + "\n")
	if err != nil || !bytes.Equal(l.Publique(), c.Publique()) {
		t.Fatalf("relecture : %v", err)
	}
	if _, err := LireCleSecours("pas-une-cle"); err == nil {
		t.Fatal("clé invalide acceptée")
	}
}
