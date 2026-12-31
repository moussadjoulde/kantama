package derive

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"
)

// gitFaux : réponses de `git -C <dossier> …` (clé : la commande sans -C).
type gitFaux struct {
	reponses map[string]string
	erreurs  map[string]string
	dossiers []string
}

func (g *gitFaux) Lancer(_ context.Context, args ...string) ([]byte, []byte, error) {
	if len(args) < 3 || args[0] != "-C" {
		return nil, []byte("appel inattendu"), errors.New("exit status 128")
	}
	g.dossiers = append(g.dossiers, args[1])
	k := strings.Join(args[2:], " ")
	if e, ok := g.erreurs[k]; ok {
		return nil, []byte(e), errors.New("exit status 1")
	}
	if r, ok := g.reponses[k]; ok {
		return []byte(r + "\n"), nil, nil
	}
	return nil, []byte("fatal: not a git repository (or any of the parent directories): .git"), errors.New("exit status 128")
}

const commitEssai = "0123456789abcdef0123456789abcdef01234567"

func depotPropre(base string, date int64) *gitFaux {
	return &gitFaux{erreurs: map[string]string{}, reponses: map[string]string{
		"rev-parse --show-toplevel":                        base,
		"rev-parse HEAD":                                   commitEssai,
		"log -1 --format=%ct%x00%s HEAD":                   strings.Join([]string{strconv.FormatInt(date, 10), "Paiement : relance des commandes impayées"}, "\x00"),
		"rev-parse --abbrev-ref --symbolic-full-name @{u}": "origin/main",
		"merge-base --is-ancestor HEAD origin/main":        "",
		"status --porcelain --untracked-files=no":          "",
	}}
}

// redeployer : ce que laisse `docker compose up --build` à la main : nouveau conteneur, nouvelle image, démarré à 09:00.
func (b *banc) redeployer() {
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
		c.ID, c.ImageID, c.Debut = strings.Repeat("b", 64), "sha256:"+strings.Repeat("2", 64), "2026-11-17T09:00:00.000000000Z"
	})
}

func origines(l []Ecart) map[string]*Origine {
	m := map[string]*Origine{}
	for _, e := range l {
		m[e.Subject+":"+e.Check] = e.Origin
	}
	return m
}

func TestOrigineDeploiementReconnu(t *testing.T) {
	b := nouveauBanc(t)
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
		c.Etiquettes["com.docker.compose.project"] = "boutique"
		c.Etiquettes["com.docker.compose.project.working_dir"] = b.base
	})
	avant := time.Date(2026, 11, 17, 8, 30, 0, 0, time.UTC).Unix()
	g := depotPropre(b.base, avant)
	b.s.Git = g
	if l := b.passer(); len(l) != 0 {
		t.Fatalf("premier passage : %s", controles(l))
	}
	_ = b.avisSignes()

	b.redeployer()
	l := b.passer()
	if controles(l) != "compose/api:container compose/api:image" {
		t.Fatalf("redéploiement : %s", controles(l))
	}
	for k, o := range origines(l) {
		if o == nil || o.Kind != OrigineGit || o.Commit != commitEssai || o.Branch != "origin/main" || o.Project != "boutique" || o.Reason != "" ||
			o.Title != "Paiement : relance des commandes impayées" || o.CommittedAt != avant {
			t.Fatalf("%s : origine %+v", k, o)
		}
	}
	signes := b.avisSignes()
	if len(signes) != 2 || signes[0].Origin == nil || signes[0].Origin.Commit != commitEssai {
		t.Fatalf("avis signés : %+v", signes)
	}
	empreinte := l[0].Observed

	// Même état observé, mais un fichier suivi modifié sur le serveur : l'origine change, l'avis repart (même empreinte).
	g.reponses["status --porcelain --untracked-files=no"] = " M api/config.py"
	l = b.passer()
	o := origines(l)["compose/api:container"]
	if o == nil || o.Kind != OrigineCompose || !strings.Contains(o.Reason, "1 fichier(s) suivi(s) modifié(s)") || l[0].Observed != empreinte {
		t.Fatalf("modification locale : %+v (%s / %s)", o, l[0].Observed, empreinte)
	}
	if n := len(b.avisSignes()); n != 2 {
		t.Fatalf("avis renvoyés après changement d'origine : %d", n)
	}
	// Rien de nouveau : aucun avis.
	b.passer()
	if n := len(b.avisSignes()); n != 0 {
		t.Fatalf("avis sans changement : %d", n)
	}
}

func TestOrigineNonReconnue(t *testing.T) {
	cas := map[string]struct {
		regler  func(g *gitFaux)
		attendu string
	}{
		"sans dépôt": {func(g *gitFaux) { g.reponses = map[string]string{} }, "pas une copie Git"},
		"non poussé": {func(g *gitFaux) { g.erreurs["merge-base --is-ancestor HEAD origin/main"] = "" }, "n'est pas sur origin/main"},
		"sans amont": {func(g *gitFaux) { delete(g.reponses, "rev-parse --abbrev-ref --symbolic-full-name @{u}") }, "aucune branche suivie"},
		"commit trop neuf": {func(g *gitFaux) {
			g.reponses["log -1 --format=%ct%x00%s HEAD"] = strconv.FormatInt(time.Date(2026, 11, 17, 10, 0, 0, 0, time.UTC).Unix(), 10) + "\x00x"
		}, "démarré avant le commit"},
	}
	for nom, c := range cas {
		b := nouveauBanc(t)
		b.docker.modifier("boutique-api-1", func(x *conteneurFaux) {
			x.Etiquettes["com.docker.compose.project"] = "boutique"
			x.Etiquettes["com.docker.compose.project.working_dir"] = b.base
		})
		g := depotPropre(b.base, time.Date(2026, 11, 17, 8, 30, 0, 0, time.UTC).Unix())
		c.regler(g)
		b.s.Git = g
		b.passer()
		b.redeployer()
		l := b.passer()
		o := origines(l)["compose/api:image"]
		if o == nil || o.Kind != OrigineCompose || o.Project != "boutique" || !strings.Contains(o.Reason, c.attendu) {
			t.Errorf("%s : %+v", nom, o)
		}
	}
}

// Un fichier compose du dossier du projet modifié : même origine que les conteneurs ; un sujet hors compose n'en a pas.
func TestOrigineFichierCompose(t *testing.T) {
	b := nouveauBanc(t)
	b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
		c.Etiquettes["com.docker.compose.project"] = "boutique"
		c.Etiquettes["com.docker.compose.project.working_dir"] = b.base
	})
	b.s.Git = depotPropre(b.base, time.Date(2026, 11, 17, 8, 30, 0, 0, time.UTC).Unix())
	b.passer()
	b.ecrire("compose.yml", "services:\n  api:\n    image: busybox:1.38.0\n")
	b.ecrire("kantama.yaml", strings.Replace(manifesteDerive, "busybox", "busybox", 1)+"\n# modifié\n")
	l := b.passer()
	o := origines(l)
	if f := o["compose-file/compose.yml:content"]; f == nil || f.Kind != OrigineGit {
		t.Fatalf("fichier compose : %+v (%s)", f, controles(l))
	}
	if m, ok := o["manifest:content"]; ok && m != nil {
		t.Fatalf("le manifeste n'a pas d'origine de déploiement : %+v", m)
	}
}

// Service non reconstruit au dernier déploiement : le reflog donne le commit en place à son démarrage.
func TestOrigineCommitPrecedent(t *testing.T) {
	ancien := strings.Repeat("a", 40)
	for _, surBranche := range []bool{true, false} {
		b := nouveauBanc(t)
		b.docker.modifier("boutique-api-1", func(c *conteneurFaux) {
			c.Etiquettes["com.docker.compose.project"] = "boutique"
			c.Etiquettes["com.docker.compose.project.working_dir"] = b.base
		})
		// Commit courant à 10:00 ; le conteneur (09:00) a démarré sur l'ancien, en place depuis 08:50 (commit de 08:40).
		g := depotPropre(b.base, time.Date(2026, 11, 17, 10, 0, 0, 0, time.UTC).Unix())
		g.reponses["reflog --date=unix --format=%H %gd -n 200 HEAD"] = commitEssai + " HEAD@{" + strconv.FormatInt(time.Date(2026, 11, 17, 10, 5, 0, 0, time.UTC).Unix(), 10) + "}\n" +
			ancien + " HEAD@{" + strconv.FormatInt(time.Date(2026, 11, 17, 8, 50, 0, 0, time.UTC).Unix(), 10) + "}"
		g.reponses["log -1 --format=%ct%x00%s "+ancien] = strconv.FormatInt(time.Date(2026, 11, 17, 8, 40, 0, 0, time.UTC).Unix(), 10) + "\x00Version précédente"
		if surBranche {
			g.reponses["merge-base --is-ancestor "+ancien+" origin/main"] = ""
		} else {
			g.erreurs["merge-base --is-ancestor "+ancien+" origin/main"] = ""
		}
		b.s.Git = g
		b.passer()
		b.redeployer()
		o := origines(b.passer())["compose/api:image"]
		if surBranche && (o == nil || o.Kind != OrigineGit || o.Commit != ancien || !o.Earlier || o.Title != "Version précédente" || o.Reason != "") {
			t.Fatalf("commit précédent sur la branche : %+v", o)
		}
		if !surBranche && (o == nil || o.Kind != OrigineCompose || o.Earlier || !strings.Contains(o.Reason, "aucun commit précédent")) {
			t.Fatalf("commit précédent hors branche : %+v", o)
		}
	}
}
