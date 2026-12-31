package politique

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func heureA(t *testing.T, s, tz string) time.Time {
	t.Helper()
	loc, err := time.LoadLocation(tz)
	if err != nil {
		t.Fatal(err)
	}
	h, err := time.ParseInLocation("2006-01-02 15:04", s, loc)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

// « Rien en production le vendredi après 16 h » : lun–jeu 09:00–18:00, ven 09:00–16:00 (Africa/Conakry).
func TestVeilleDeWeekEnd(t *testing.T) {
	p := Politique{Version: 1, Timezone: "Africa/Conakry", Windows: []Plage{
		{Env: "production", Days: []string{"mon", "tue", "wed", "thu"}, From: "09:00", To: "18:00"},
		{Env: "production", Days: []string{"fri"}, From: "09:00", To: "16:00"},
	}}
	cas := []struct {
		quand string
		ok    bool
	}{
		{"2026-11-20 15:59", true},  // vendredi
		{"2026-11-20 16:00", false}, // vendredi, 16 h : fin exclue
		{"2026-11-21 10:00", false}, // samedi
		{"2026-11-19 17:59", true},  // jeudi
		{"2026-11-23 08:59", false}, // lundi, avant l'ouverture
	}
	for _, c := range cas {
		_, err := juger(p, "production", "cache.clear", heureA(t, c.quand, "Africa/Conakry"))
		if (err == nil) != c.ok {
			t.Fatalf("%s : err=%v, attendu permis=%v", c.quand, err, c.ok)
		}
		if err != nil && !strings.Contains(err.Error(), "hors des heures autorisées en production (lun–jeu 09:00–18:00 ; ven 09:00–16:00 Africa/Conakry)") {
			t.Fatalf("message : %v", err)
		}
	}
	// Un autre environnement, sans plage, n'est pas concerné.
	if _, err := juger(p, "preproduction", "cache.clear", heureA(t, "2026-11-21 10:00", "Africa/Conakry")); err != nil {
		t.Fatal(err)
	}
}

// Le jour est celui du FUSEAU de la politique, pas d'UTC : vendredi 02:00 UTC est encore jeudi 21:00 à New York.
func TestChangementDeJourUTCContreFuseau(t *testing.T) {
	p := Politique{Version: 1, Timezone: "America/New_York", Windows: []Plage{
		{Env: "production", Days: []string{"mon", "tue", "wed", "thu"}, From: "20:00", To: "23:00"},
	}}
	vendrediUTC := time.Date(2026, 11, 20, 2, 0, 0, 0, time.UTC)
	if _, err := juger(p, "production", "cache.clear", vendrediUTC); err != nil {
		t.Fatalf("jeudi 21:00 à New York refusé : %v", err)
	}
	// La même plage lue en UTC refuserait : vendredi.
	p.Timezone = "UTC"
	if _, err := juger(p, "production", "cache.clear", vendrediUTC); err == nil {
		t.Fatal("vendredi 02:00 UTC accepté par une plage lun–jeu")
	}
	// Heure d'été (Europe/Paris, 29 mars 2026) : 09:30 locale reste 09:30 locale.
	p = Politique{Version: 1, Timezone: "Europe/Paris", Windows: []Plage{{Env: "production", Days: []string{"sun"}, From: "09:00", To: "10:00"}}}
	if _, err := juger(p, "production", "cache.clear", heureA(t, "2026-03-29 09:30", "Europe/Paris")); err != nil {
		t.Fatal(err)
	}
}

func TestGelReglesEtSecours(t *testing.T) {
	t0 := time.Unix(1_800_000_000, 0)
	p := Politique{Version: 1, Timezone: "Africa/Conakry",
		Freezes: []Gel{{Env: "production", Until: t0.Unix() + 3600, Reason: "Campagne Tabaski"}},
		Rules:   []Regle{{Env: "preproduction", Action: "db.restore", MinSigners: 2}, {Env: "preproduction", Action: "preview.wipe", Deny: true}},
	}
	_, err := juger(p, "production", "cache.clear", t0)
	if err == nil || !strings.Contains(err.Error(), "gel de production jusqu'au") || !strings.Contains(err.Error(), "(Campagne Tabaski)") {
		t.Fatalf("gel : %v", err)
	}
	for _, s := range Secours {
		if _, err := juger(p, "production", s, t0); err != nil {
			t.Fatalf("geste de secours %s refusé pendant un gel : %v", s, err)
		}
	}
	// Déploiement compose : un gel bloque le déploiement d'un commit, jamais le retour à un commit déjà déployé.
	if _, err := juger(p, "production", "core.compose.deploy", t0); err == nil || !strings.Contains(err.Error(), "gel de production") {
		t.Fatalf("déploiement compose pendant un gel : %v", err)
	}
	if _, err := juger(p, "production", "core.compose.rollback", t0); err != nil {
		t.Fatalf("retour arrière compose refusé pendant un gel : %v", err)
	}
	if _, err := juger(p, "production", "cache.clear", t0.Add(time.Hour)); err != nil {
		t.Fatalf("gel terminé : %v", err)
	}
	if n, err := juger(p, "preproduction", "db.restore", t0); err != nil || n != 2 {
		t.Fatalf("min_signers : %d %v", n, err)
	}
	if _, err := juger(p, "preproduction", "preview.wipe", t0); err == nil || !strings.Contains(err.Error(), "interdite en preproduction") {
		t.Fatalf("deny : %v", err)
	}
}

func TestDesserre(t *testing.T) {
	base := Document{Version: 1, Timezone: "Africa/Conakry",
		Windows: []Plage{{Env: "production", Days: []string{"mon", "tue"}, From: "09:00", To: "17:00"}},
		Rules:   []Regle{{Env: "production", Action: "db.restore", MinSigners: 2}, {Env: "production", Action: "preview.wipe", Deny: true}},
	}
	copie := func() Document {
		d := base
		d.Windows = append([]Plage{}, base.Windows...)
		d.Rules = append([]Regle{}, base.Rules...)
		return d
	}
	if r := Desserre(base, copie()); len(r) != 0 {
		t.Fatalf("même politique : %v", r)
	}
	// Serrer : plage raccourcie, nouvelle règle, min_signers relevé.
	d := copie()
	d.Windows[0].To = "12:00"
	d.Rules[0].MinSigners = 3
	d.Rules = append(d.Rules, Regle{Env: "production", Action: "cache.clear", Deny: true})
	if r := Desserre(base, d); len(r) != 0 {
		t.Fatalf("ne fait que serrer : %v", r)
	}
	// Desserrer, de chaque façon.
	cas := map[string]func(*Document){
		"plages élargies":    func(d *Document) { d.Windows[0].To = "18:00" },
		"plage retirée":      func(d *Document) { d.Windows = nil },
		"fuseau":             func(d *Document) { d.Timezone = "Europe/Paris" },
		"règle retirée":      func(d *Document) { d.Rules = d.Rules[1:] },
		"deny levé":          func(d *Document) { d.Rules[1] = Regle{Env: "production", Action: "preview.wipe", MinSigners: 2} },
		"min_signers baissé": func(d *Document) { d.Rules[0].MinSigners = 2; base.Rules[0].MinSigners = 3 },
	}
	for nom, f := range cas {
		d := copie()
		f(&d)
		if r := Desserre(base, d); len(r) == 0 {
			t.Fatalf("%s : non vu comme desserrer", nom)
		}
		base.Rules[0].MinSigners = 2
	}
	// Une première plage, d'une politique vide : serre.
	if r := Desserre(Document{Version: 1, Timezone: "UTC"}, Document{Version: 1, Timezone: "UTC", Windows: base.Windows}); len(r) != 0 {
		t.Fatalf("première plage : %v", r)
	}
}

func TestControler(t *testing.T) {
	envs := []string{"production", "preproduction"}
	actions := map[string]bool{"db.restore": true, "core.rollback": true, "core.trust.add": true}
	ok := Document{Version: 1, Timezone: "Africa/Conakry", Windows: []Plage{{Env: "production", Days: []string{"mon"}, From: "09:00", To: "24:00"}},
		Rules: []Regle{{Env: "production", Action: "db.restore", MinSigners: 2}}}
	if err := Controler(ok, envs, actions); err != nil {
		t.Fatal(err)
	}
	mauvais := map[string]Document{
		"fuseau":        {Version: 1, Timezone: "Mars/Olympus"},
		"local":         {Version: 1, Timezone: "Local"},
		"version":       {Version: 2, Timezone: "UTC"},
		"env":           {Version: 1, Timezone: "UTC", Windows: []Plage{{Env: "staging", Days: []string{"mon"}, From: "09:00", To: "10:00"}}},
		"jour":          {Version: 1, Timezone: "UTC", Windows: []Plage{{Env: "production", Days: []string{"lun"}, From: "09:00", To: "10:00"}}},
		"heures":        {Version: 1, Timezone: "UTC", Windows: []Plage{{Env: "production", Days: []string{"mon"}, From: "17:00", To: "09:00"}}},
		"secours visé":  {Version: 1, Timezone: "UTC", Rules: []Regle{{Env: "production", Action: "core.rollback", Deny: true}}},
		"gouvernance":   {Version: 1, Timezone: "UTC", Rules: []Regle{{Env: "production", Action: "core.trust.add", Deny: true}}},
		"inconnue":      {Version: 1, Timezone: "UTC", Rules: []Regle{{Env: "production", Action: "db.drop", Deny: true}}},
		"les deux":      {Version: 1, Timezone: "UTC", Rules: []Regle{{Env: "production", Action: "db.restore", Deny: true, MinSigners: 2}}},
		"min_signers 1": {Version: 1, Timezone: "UTC", Rules: []Regle{{Env: "production", Action: "db.restore", MinSigners: 1}}},
		"doublon":       {Version: 1, Timezone: "UTC", Rules: []Regle{{Env: "production", Action: "db.restore", MinSigners: 2}, {Env: "production", Action: "db.restore", Deny: true}}},
	}
	for nom, d := range mauvais {
		if err := Controler(d, envs, actions); err == nil {
			t.Fatalf("%s : accepté", nom)
		}
	}
}

// Fichier illisible : tout ordre jugé est refusé ; gouvernance et secours passent ; Decoder refuse un champ
// inconnu (un format plus récent n'est jamais lu à moitié).
func TestFichierIllisibleEtDecodageStrict(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, Fichier), []byte(`{"version": 1, "timezone": "UTC", "emergency": {}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	e := Charger(dir)
	t0 := time.Unix(1_800_000_000, 0)
	if _, err := e.Exiger("production", "cache.clear", t0); err == nil || !strings.Contains(err.Error(), "illisible") {
		t.Fatalf("illisible : %v", err)
	}
	for _, a := range []string{"core.rollback", "core.policy.clear", "core.trust.remove", "core.project.pause"} {
		if _, err := e.Exiger("production", a, t0); err != nil {
			t.Fatalf("%s refusé : %v", a, err)
		}
	}
	if inv := e.Inventaire(t0); inv["unreadable"] != true || inv["sha256"] == "" {
		t.Fatalf("inventaire : %v", inv)
	}
	if _, err := e.Geler("production", t0.Unix()+60, "x", "o", t0); err == nil {
		t.Fatal("gel ajouté à une politique illisible")
	}
	if err := e.Effacer("o2", t0); err != nil {
		t.Fatal(err)
	}
	if _, err := e.Exiger("production", "cache.clear", t0); err != nil {
		t.Fatalf("après effacement : %v", err)
	}
}

func TestGelNeRaccourcitJamais(t *testing.T) {
	e := Charger(t.TempDir())
	t0 := time.Unix(1_800_000_000, 0)
	if _, err := e.Geler("production", t0.Unix()+5*3600, "longue", "o1", t0); err != nil {
		t.Fatal(err)
	}
	g, err := e.Geler("production", t0.Unix()+3600, "courte", "o2", t0)
	if err != nil || g.Until != t0.Unix()+5*3600 || g.Reason != "longue" {
		t.Fatalf("gel raccourci par un ordre à une passkey : %+v %v", g, err)
	}
	if _, err := e.Geler("production", t0.Unix()+GelMax+3600, "trop", "o3", t0); err == nil {
		t.Fatal("gel de plus de 30 jours accepté")
	}
	if _, err := e.Geler("production", t0.Unix()-1, "passé", "o4", t0); err == nil {
		t.Fatal("gel dans le passé accepté")
	}
}

// Les intervalles UTC annoncés au central disent exactement ce que l'agent juge (heure d'été comprise).
func TestIntervallesConformesAuJugement(t *testing.T) {
	plages := []Plage{{Env: "production", Days: []string{"mon", "tue", "wed", "thu"}, From: "09:00", To: "18:00"}, {Env: "production", Days: []string{"fri"}, From: "09:00", To: "16:00"},
		{Env: "production", Days: []string{"sun"}, From: "01:30", To: "03:30"}}
	for _, tz := range []string{"Africa/Conakry", "Europe/Paris", "America/New_York", "Asia/Kolkata"} {
		loc := fuseau(tz)
		debut := time.Date(2026, 3, 20, 0, 0, 0, 0, time.UTC) // passage à l'heure d'été en Europe et en Amérique
		fin := debut.Add(Horizon)
		iv := Intervalles(plages, loc, debut, fin)
		for x := debut; x.Before(fin); x = x.Add(7 * time.Minute) {
			dedans := false
			for _, i := range iv {
				dedans = dedans || (x.Unix() >= i[0] && x.Unix() < i[1])
			}
			if dedans != DansPlages(plages, x, loc) {
				t.Fatalf("%s %s : intervalles=%v jugement=%v", tz, x, dedans, !dedans)
			}
		}
	}
}
