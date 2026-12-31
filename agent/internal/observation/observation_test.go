package observation

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/hote"
	"kantama/agent/internal/manifeste"
)

// docker factice : une réponse par sous-commande ; garde les arguments reçus.
type faux struct {
	reponses map[string][2]string
	appels   [][]string
}

func (f *faux) Lancer(_ context.Context, args ...string) ([]byte, []byte, error) {
	f.appels = append(f.appels, args)
	r := f.reponses[args[0]]
	if args[0] == "logs" && f.reponses["logs "+args[len(args)-1]] != [2]string{} {
		r = f.reponses["logs "+args[len(args)-1]]
	}
	return []byte(r[0]), []byte(r[1]), nil
}

func manifesteEssai(t *testing.T) (*manifeste.Manifeste, string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "compose.yml"), []byte(`services:
  api:
    image: exemple/api:1
    depends_on: {db: {condition: service_healthy}, cache: {condition: service_started}}
  db:
    image: postgres:16
  cache:
    image: redis:7
`), 0o600); err != nil {
		t.Fatal(err)
	}
	chemin := filepath.Join(dir, "kantama.yaml")
	if err := os.WriteFile(chemin, []byte(`version: 1
project: {name: boutique}
environments: [production]
services:
  - {name: api, kind: compose, compose: compose.yml}
`), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Charger(chemin)
	if err != nil {
		t.Fatal(err)
	}
	return m, dir
}

func psLigne(id, nom, image, etiquettes string) string {
	return `{"ID":"` + id + `","Names":"` + nom + `","Image":"` + image + `","State":"running","Labels":"` + etiquettes + `"}` + "\n"
}

func TestConteneursDuProjetSeulement(t *testing.T) {
	m, dir := manifesteEssai(t)
	compose := filepath.ToSlash(filepath.Join(dir, "compose.yml"))
	f := &faux{reponses: map[string][2]string{"ps": {
		psLigne("aaa111aaa111aaa1", "boutique-api-1", "exemple/api:1", "com.docker.compose.service=api,com.docker.compose.project.config_files="+compose) +
			psLigne("bbb222bbb222bbb2", "boutique-db-1", "postgres:16", "com.docker.compose.service=db,com.docker.compose.project.config_files="+compose) +
			// même nom de service, AUTRE fichier compose : pas ce projet
			psLigne("ccc333ccc333ccc3", "autre-api-1", "autre/api", "com.docker.compose.service=api,com.docker.compose.project.config_files=/ailleurs/compose.yml") +
			// service « app » posé par l'agent, et une prévisualisation (exclue)
			psLigne("ddd444ddd444ddd4", "kantama-boutique-production-web-1", "kantama/boutique-web:1", "kantama.projet=boutique,kantama.env=production,kantama.service=web") +
			psLigne("eee555eee555eee5", "kantama-boutique-previsu", "kantama/boutique-web:2", "kantama.projet=boutique,kantama.env=production,kantama.service=web,kantama.preview=essai") +
			"pas du json\n",
	}}}
	o := &Observateur{Manifeste: m, Base: dir, Docker: f}
	c := o.Conteneurs(context.Background())
	noms := []string{}
	for _, x := range c {
		noms = append(noms, x.Service+"="+x.Nom)
	}
	if got := strings.Join(noms, " "); got != "api=boutique-api-1 db=boutique-db-1 web=kantama-boutique-production-web-1" {
		t.Fatalf("conteneurs : %s", got)
	}
}

func TestReleverStatsEtRequetesDuProxy(t *testing.T) {
	m, dir := manifesteEssai(t)
	compose := filepath.ToSlash(filepath.Join(dir, "compose.yml"))
	m.Services = append(m.Services, manifeste.Service{Name: "web", Kind: "app", Deploy: &manifeste.Deploy{Repo: "x", Branch: "main", Port: 80}})
	req := func(path string, status int, dur int64, ua string) string {
		return `{"time":"2026-11-13T10:00:00Z","level":"INFO","msg":"Request","path":"` + path + `","status":` + itoa(status) + `,"service":"boutique-production-web","duration":` + itoa64(dur) + `,"method":"GET","user_agent":"` + ua + `"}` + "\n"
	}
	f := &faux{reponses: map[string][2]string{
		"ps":    {psLigne("aaa111aaa111aaa1", "boutique-api-1", "exemple/api:1", "com.docker.compose.service=api,com.docker.compose.project.config_files="+compose), ""},
		"stats": {`{"ID":"aaa111aaa111","Name":"boutique-api-1","CPUPerc":"3.21%","MemUsage":"12.5MiB / 1.5GiB"}` + "\n", ""},
		"logs": {req("/v1/commandes/8812", 200, 4_000_000, "curl") + req("/v1/commandes/12", 503, 40_000_000, "curl") +
			req("/up", 200, 1_000_000, "kantama-agent/sonde") + `{"msg":"autre chose"}` + "\n", ""},
	}}
	o := &Observateur{Manifeste: m, Base: dir, Docker: f, Proxy: "kantama-proxy-essai"}
	r := o.Relever(context.Background(), 30*time.Second)
	cs := r["containers"].([]MesureConteneur)
	if len(cs) != 1 || cs[0].CPU != 3.21 || cs[0].Memoire != 12.5*(1<<20) || cs[0].MemLimite != 1.5*(1<<30) {
		t.Fatalf("stats : %+v", cs)
	}
	rq := r["requests"].([]Requetes)
	if len(rq) != 1 || rq[0].Nombre != 2 || rq[0].Erreurs != 1 || rq[0].Service != "web" || rq[0].Env != "production" {
		t.Fatalf("requêtes (la sonde de l'agent ne compte pas) : %+v", rq)
	}
	if len(rq[0].Routes) != 1 || rq[0].Routes[0].Route != "GET /v1/commandes/:id" || rq[0].Routes[0].Nombre != 2 {
		t.Fatalf("routes : %+v", rq[0].Routes)
	}
	if rq[0].P99 != 40 || rq[0].P50 != 4 {
		t.Fatalf("centiles : %+v", rq[0])
	}
	if _, ok := r["host"]; ok {
		t.Fatal("sans lecteur de l'hôte, pas de champ host")
	}
	// Lot N1 : avec un lecteur, le champ host part dans le même message, même sans conteneur.
	o = &Observateur{Manifeste: m, Base: dir, Docker: &faux{reponses: map[string][2]string{}}, Hote: &hote.Lecteur{Racine: t.TempDir()}}
	r = o.Relever(context.Background(), 30*time.Second)
	if h, ok := r["host"].(hote.Releve); !ok || h.Indisponible == "" {
		t.Fatalf("host : %#v", r["host"])
	}
}

func TestJournauxMasquesFiltresEtHistogramme(t *testing.T) {
	m, dir := manifesteEssai(t)
	compose := filepath.ToSlash(filepath.Join(dir, "compose.yml"))
	masqueur := func(s string) string { return actions.Masquer(actions.MasquerValeurs(s, []string{"+224622000007"})) }
	f := &faux{reponses: map[string][2]string{
		"ps": {psLigne("aaa111aaa111aaa1", "boutique-api-1", "exemple/api:1", "com.docker.compose.service=api,com.docker.compose.project.config_files="+compose), ""},
		"logs": {
			"2026-11-13T10:00:01.000000000Z INFO GET /v1/panier 200 33 ms\n" +
				"2026-11-13T10:00:02.000000000Z {\"level\":\"error\",\"message\":\"Retrait 311 : numéro invalide\",\"telephone\":\"+224622000007\",\"token\":\"abc123secret\",\"duration_ms\":12}\n",
			"2026-11-13T10:00:03.000000000Z WARNING Djomy : réponse lente 2,1 s\n",
		},
	}}
	o := &Observateur{Manifeste: m, Base: dir, Docker: f, Masquer: masqueur}
	depuis := time.Date(2026, 11, 13, 10, 0, 0, 0, time.UTC).UnixMilli()
	r := o.Journaux(context.Background(), Demande{ID: "jrn_1", Depuis: depuis, Jusqua: depuis + 60_000})
	lignes := r["lines"].([]Ligne)
	if len(lignes) != 3 || lignes[0].Niveau != "warn" || lignes[1].Niveau != "error" || lignes[2].Niveau != "info" {
		t.Fatalf("lignes : %+v", lignes)
	}
	if strings.Contains(lignes[1].Texte, "622000007") || strings.Contains(lignes[1].Texte, "abc123secret") || lignes[1].Masques != 2 {
		t.Fatalf("masquage : %q (%d)", lignes[1].Texte, lignes[1].Masques)
	}
	if lignes[1].DureeMs == nil || *lignes[1].DureeMs != 12 || lignes[0].DureeMs == nil || *lignes[0].DureeMs != 2100 || *lignes[2].DureeMs != 33 {
		t.Fatalf("durées : %+v", lignes)
	}
	h := r["histogram"].(map[string]any)
	if c := h["counts"].([]int); c[1]+c[2]+c[3] != 3 || h["errors"].([]int)[2] != 1 {
		t.Fatalf("histogramme : %+v", h)
	}
	// Filtre de niveau et de texte : appliqués par l'agent, APRÈS masquage (on ne retrouve pas un secret).
	r = o.Journaux(context.Background(), Demande{ID: "jrn_2", Depuis: depuis, Jusqua: depuis + 60_000, Niveau: "warn"})
	if n := len(r["lines"].([]Ligne)); n != 2 {
		t.Fatalf("niveau ≥ warn : %d lignes", n)
	}
	r = o.Journaux(context.Background(), Demande{ID: "jrn_3", Depuis: depuis, Jusqua: depuis + 60_000, Texte: "abc123secret"})
	if n := len(r["lines"].([]Ligne)); n != 0 {
		t.Fatalf("un secret ne doit pas être retrouvable par le filtre : %d lignes", n)
	}
	// La commande docker est bornée à la fenêtre demandée.
	dernier := f.appels[len(f.appels)-1]
	if strings.Join(dernier[:2], " ") != "logs --timestamps" || !strings.Contains(strings.Join(dernier, " "), "--until") {
		t.Fatalf("commande : %v", dernier)
	}
}

func TestTopologieDepuisLeFichierCompose(t *testing.T) {
	m, dir := manifesteEssai(t)
	f := &faux{reponses: map[string][2]string{"info": {`{"NCPU":8,"MemTotal":17179869184,"OperatingSystem":"Ubuntu 24.04","ServerVersion":"27.3.1"}`, ""}}}
	o := &Observateur{Manifeste: m, Base: dir, Docker: f}
	tp := o.Topologie(context.Background())
	if tp.Machine == nil || tp.Machine.CPUs != 8 || tp.Machine.Memoire != 16<<30 {
		t.Fatalf("machine : %+v", tp.Machine)
	}
	if len(tp.Compose) != 3 || tp.Compose[0].Service != "api" || strings.Join(tp.Compose[0].Depend, ",") != "cache,db" || !tp.Compose[0].Declare || tp.Compose[1].Declare {
		t.Fatalf("compose : %+v", tp.Compose)
	}
}

func itoa(n int) string     { return strconv.Itoa(n) }
func itoa64(n int64) string { return strconv.FormatInt(n, 10) }

// Lot N7 : ports, montages et NOMS des variables lus par docker inspect ; jamais une valeur.
func TestInspectionSansValeurs(t *testing.T) {
	var i inspection
	brut := `{"Id":"abc","Config":{"Env":["DATABASE_URL=postgres://u:secret@db/x","PATH=/usr/bin","VIDE="]},
	"Mounts":[{"Type":"volume","Name":"kaloum-shop_pgdata","Destination":"/var/lib/postgresql/data","RW":true},{"Type":"bind","Source":"/opt/kaloum-shop/infra/nginx","Destination":"/etc/nginx/conf.d","RW":false}],
	"NetworkSettings":{"Ports":{"443/tcp":[{"HostIp":"0.0.0.0","HostPort":"443"}],"5432/tcp":null}}}`
	if err := json.Unmarshal([]byte(brut), &i); err != nil {
		t.Fatal(err)
	}
	ports, montages, noms := AnalyserInspection(i)
	if strings.Join(ports, ",") != "0.0.0.0:443→443/tcp,5432/tcp" || strings.Join(noms, ",") != "DATABASE_URL,PATH,VIDE" {
		t.Fatalf("ports %v noms %v", ports, noms)
	}
	if montages[0] != "bind /opt/kaloum-shop/infra/nginx → /etc/nginx/conf.d (ro)" || montages[1] != "volume kaloum-shop_pgdata → /var/lib/postgresql/data (rw)" {
		t.Fatalf("montages %v", montages)
	}
	if strings.Contains(strings.Join(append(append(ports, montages...), noms...), " "), "secret") {
		t.Fatal("une valeur est sortie")
	}
}
