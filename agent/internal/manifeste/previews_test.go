package manifeste

import (
	"errors"
	"strings"
	"testing"
	"time"
)

const avecPreviews = baseApp + `      previews:
        environment: preproduction
        host: "{branch}.preview.exemple.com"
        max: 5
        ttl: 48h
`

func TestPreviewsValides(t *testing.T) {
	m, err := Analyser([]byte(avecPreviews))
	if err != nil {
		t.Fatal(err)
	}
	p := m.ServiceNomme("web").Deploy.Previews
	if p.Max != 5 || p.Duree() != 48*time.Hour || p.Adresse("feature-x") != "feature-x.preview.exemple.com" {
		t.Fatalf("previews : %+v", p)
	}
	// Valeurs par défaut.
	m2, err := Analyser([]byte(strings.Replace(strings.Replace(avecPreviews, "        max: 5\n", "", 1), "        ttl: 48h\n", "", 1)))
	if err != nil {
		t.Fatal(err)
	}
	if p := m2.ServiceNomme("web").Deploy.Previews; p.Max != 3 || p.Duree() != 72*time.Hour {
		t.Fatalf("défauts : %+v", p)
	}

	cat := m.Catalogue()
	dep, ret := cat["core.preview.deploy"], cat["core.preview.remove"]
	if dep == nil || ret == nil || dep.Level != Single || ret.Level != Single {
		t.Fatal("core.preview.deploy et core.preview.remove (une passkey) attendus")
	}
	if !dep.DisponibleEn("preproduction") || dep.DisponibleEn("production") {
		t.Fatal("les prévisualisations ne se signent que dans leur environnement")
	}
	sha := strings.Repeat("a", 40)
	for branche, ok := range map[string]bool{
		"feature/nouvelle-page": true, "fix_42": true, "release/1.2": true, "v2.0-rc1": true,
		"main":     false, // branche de production : elle passe par core.deploy
		"-x":       false, // option
		"--force":  false,
		"a..b":     false,
		"a/../b":   false,
		".cache":   false,
		"a/":       false,
		"a//b":     false,
		"x.lock":   false,
		"a/b.lock": false,
		"a b":      false,
		"a@{1}":    false,
		"a~1":      false,
		"a^":       false,
		"a:b":      false,
		"HEAD":     false,
		"___":      false, // aucun slug possible
		"":         false,
	} {
		_, err := dep.ValiderParams(map[string]any{"service": "web", "branch": branche, "commit": sha})
		if (err == nil) != ok {
			t.Errorf("branche %q : accepté=%v (%v)", branche, err == nil, err)
		}
	}
	for c, ok := range map[string]bool{sha: true, "abc1234": false, "main": false} {
		if _, err := dep.ValiderParams(map[string]any{"service": "web", "branch": "feature/x", "commit": c}); (err == nil) != ok {
			t.Errorf("commit %q : accepté=%v", c, err == nil)
		}
	}
	if _, err := ret.ValiderParams(map[string]any{"service": "web", "branch": "feature/x"}); err != nil {
		t.Errorf("retrait : %v", err)
	}
	if _, err := ret.ValiderParams(map[string]any{"service": "web", "branch": "a..b"}); !errors.Is(err, ErrParams) {
		t.Errorf("retrait d'une branche dangereuse accepté : %v", err)
	}
	if _, err := ret.ValiderParams(map[string]any{"service": "web", "branch": "x", "commit": sha}); err == nil {
		t.Error("paramètre inconnu accepté au retrait")
	}
	if m.HoteReserve("demo.exemple.com") != true || m.HoteReserve("x.preview.exemple.com") {
		t.Error("HoteReserve")
	}
}

func TestPreviewsAbsentes(t *testing.T) {
	m, err := Analyser([]byte(baseApp))
	if err != nil {
		t.Fatal(err)
	}
	if c := m.Catalogue(); c["core.preview.deploy"] != nil || c["core.preview.remove"] != nil {
		t.Fatal("sans previews, aucune action de prévisualisation")
	}
}

func TestPreviewsInvalides(t *testing.T) {
	cas := map[string]string{
		"env inconnu":           strings.Replace(avecPreviews, "environment: preproduction", "environment: staging", 1),
		"sans {branch}":         strings.Replace(avecPreviews, `"{branch}.preview`, `"x.preview`, 1),
		"{branch} partiel":      strings.Replace(avecPreviews, `"{branch}.preview`, `"pv-{branch}.preview`, 1),
		"{branch} deux fois":    strings.Replace(avecPreviews, `"{branch}.preview`, `"{branch}.{branch}.preview`, 1),
		"hôte sans domaine":     strings.Replace(avecPreviews, `"{branch}.preview.exemple.com"`, `"{branch}"`, 1),
		"hôte invalide":         strings.Replace(avecPreviews, `preview.exemple.com"`, `preview exemple.com"`, 1),
		"max nul ou négatif":    strings.Replace(avecPreviews, "max: 5", "max: -1", 1),
		"max excessif":          strings.Replace(avecPreviews, "max: 5", "max: 21", 1),
		"ttl illisible":         strings.Replace(avecPreviews, "ttl: 48h", "ttl: trois jours", 1),
		"ttl trop court":        strings.Replace(avecPreviews, "ttl: 48h", "ttl: 10s", 1),
		"ttl trop long":         strings.Replace(avecPreviews, "ttl: 48h", "ttl: 1000h", 1),
		"clé inconnue":          strings.Replace(avecPreviews, "max: 5", "max: 5\n        script: x", 1),
		"branche prod non sûre": strings.Replace(avecPreviews, "branch: main", "branch: rel.lock", 1),
	}
	for nom, y := range cas {
		if _, err := Analyser([]byte(y)); !errors.Is(err, ErrManifeste) {
			t.Errorf("%s : accepté (%v)", nom, err)
		}
	}
}

func TestSlugBranche(t *testing.T) {
	for b, attendu := range map[string]string{
		"feature/Nouvelle_Page":        "feature-nouvelle-page",
		"fix--42":                      "fix-42",
		"release/1.2":                  "release-1-2",
		"_x_":                          "x",
		strings.Repeat("a", 70):        strings.Repeat("a", 63),
		strings.Repeat("a", 62) + "/b": strings.Repeat("a", 62),
	} {
		if s := SlugBranche(b); s != attendu {
			t.Errorf("%q → %q, attendu %q", b, s, attendu)
		}
	}
}
