package observation

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Demande de journaux (message « logs_request » du central, lecture seule, sans signature).
type Demande struct {
	ID       string   `json:"id"`
	Services []string `json:"services"`  // vide : tous les services du projet
	Depuis   int64    `json:"since"`     // millisecondes Unix
	Jusqua   int64    `json:"until"`     // millisecondes Unix
	Limite   int      `json:"limit"`     // lignes rendues au plus (500 par défaut, 2 000 au plus)
	Niveau   string   `json:"min_level"` // "", info, warn, error
	Texte    string   `json:"text"`      // filtre (sous-chaîne, insensible à la casse), appliqué APRÈS masquage
}

// Ligne de journal rendue (masquée).
type Ligne struct {
	At        int64    `json:"at"` // millisecondes Unix
	Service   string   `json:"service"`
	Env       string   `json:"env"`
	Conteneur string   `json:"container"`
	Flux      string   `json:"stream"` // stdout, stderr
	Niveau    string   `json:"level"`  // debug, info, warn, error
	Texte     string   `json:"text"`
	Masques   int      `json:"masked"` // valeurs masquées par l'agent dans cette ligne
	DureeMs   *float64 `json:"duration_ms,omitempty"`
}

const (
	masqueJournal   = "••••"
	lignesMax       = 2000 // caractères par ligne
	lusParConteneur = 5000
	casesHisto      = 60
)

var (
	reNiveau = regexp.MustCompile(`\b(DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|ERR|CRITICAL|FATAL|PANIC)\b`)
	reDuree  = regexp.MustCompile(`\b(\d+(?:[.,]\d+)?)\s?(ms|s)\b`)
	rangs    = map[string]int{"debug": 0, "info": 1, "warn": 2, "error": 3}
)

func normaliserNiveau(n string) string {
	switch strings.ToLower(n) {
	case "debug", "trace":
		return "debug"
	case "warn", "warning":
		return "warn"
	case "error", "err", "critical", "fatal", "panic", "alert", "emergency":
		return "error"
	case "info", "notice", "information":
		return "info"
	}
	return ""
}

// lireNiveauEtDuree : niveau et durée d'une ligne (JSON structuré ou texte libre).
func lireNiveauEtDuree(texte string) (string, *float64) {
	niveau := ""
	var duree *float64
	if strings.HasPrefix(strings.TrimSpace(texte), "{") {
		var m map[string]any
		if json.Unmarshal([]byte(texte), &m) == nil {
			for _, k := range []string{"level", "levelname", "severity", "lvl", "niveau"} {
				if s, ok := m[k].(string); ok && niveau == "" {
					niveau = normaliserNiveau(s)
				}
			}
			for _, k := range []string{"duration_ms", "duree_ms", "elapsed_ms", "latency_ms"} {
				if f, ok := m[k].(float64); ok && duree == nil {
					duree = &f
				}
			}
		}
	}
	if niveau == "" {
		if m := reNiveau.FindString(texte); m != "" {
			niveau = normaliserNiveau(m)
		}
	}
	if duree == nil {
		if m := reDuree.FindAllStringSubmatch(texte, -1); len(m) > 0 {
			d := m[len(m)-1]
			if v, err := strconv.ParseFloat(strings.Replace(d[1], ",", ".", 1), 64); err == nil {
				if d[2] == "s" {
					v *= 1000
				}
				duree = &v
			}
		}
	}
	if niveau == "" {
		niveau = "info"
	}
	return niveau, duree
}

// analyserLogs découpe la sortie de `docker logs --timestamps` (horodatage RFC 3339 en tête de ligne).
func analyserLogs(sortie []byte, flux string, c Conteneur, masquer func(string) string) []Ligne {
	var lignes []Ligne
	sc := bufio.NewScanner(bytes.NewReader(sortie))
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		brute := sc.Text()
		h, texte, ok := strings.Cut(brute, " ")
		if !ok {
			continue
		}
		t, err := time.Parse(time.RFC3339Nano, h)
		if err != nil {
			continue
		}
		if len(texte) > lignesMax {
			texte = texte[:lignesMax] + "…"
		}
		masque := texte
		if masquer != nil {
			masque = masquer(texte)
		}
		n := strings.Count(masque, masqueJournal) - strings.Count(texte, masqueJournal)
		if n < 0 {
			n = 0
		}
		niveau, duree := lireNiveauEtDuree(masque)
		lignes = append(lignes, Ligne{At: t.UnixMilli(), Service: c.Service, Env: c.Env, Conteneur: c.Nom, Flux: flux, Niveau: niveau, Texte: masque, Masques: n, DureeMs: duree})
	}
	return lignes
}

// Journaux : répond à une demande. Chaque conteneur du projet est lu (au plus 5 000 lignes de la
// fenêtre), masqué, filtré ; l'histogramme compte TOUTES les lignes filtrées de la fenêtre, la
// liste ne rend que les plus récentes (`limit`).
func (o *Observateur) Journaux(ctx context.Context, d Demande) map[string]any {
	rep := map[string]any{"type": "logs", "id": d.ID}
	if d.Jusqua <= 0 {
		d.Jusqua = o.maintenant().UnixMilli()
	}
	if d.Depuis <= 0 || d.Depuis >= d.Jusqua {
		d.Depuis = d.Jusqua - 3600_000
	}
	if d.Limite <= 0 {
		d.Limite = 500
	}
	if d.Limite > 2000 {
		d.Limite = 2000
	}
	voulus := map[string]bool{}
	for _, s := range d.Services {
		voulus[s] = true
	}
	min := rangs[normaliserNiveau(d.Niveau)]
	texte := strings.ToLower(d.Texte)
	var toutes []Ligne
	tronque := false
	lus := 0
	for _, c := range o.Conteneurs(ctx) {
		if len(voulus) > 0 && !voulus[c.Service] {
			continue
		}
		cs, annuler := context.WithTimeout(ctx, 15*time.Second)
		so, se, err := o.Docker.Lancer(cs, "logs", "--timestamps", "--since", strconv.FormatFloat(float64(d.Depuis)/1000, 'f', 3, 64),
			"--until", strconv.FormatFloat(float64(d.Jusqua)/1000, 'f', 3, 64), "--tail", strconv.Itoa(lusParConteneur), c.ID)
		annuler()
		if err != nil {
			continue
		}
		for _, l := range append(analyserLogs(so, "stdout", c, o.Masquer), analyserLogs(se, "stderr", c, o.Masquer)...) {
			lus++
			if rangs[l.Niveau] < min || (texte != "" && !strings.Contains(strings.ToLower(l.Texte+" "+l.Service), texte)) {
				continue
			}
			toutes = append(toutes, l)
		}
		if bytes.Count(so, []byte("\n"))+bytes.Count(se, []byte("\n")) >= lusParConteneur {
			tronque = true
		}
	}
	sort.SliceStable(toutes, func(i, j int) bool { return toutes[i].At > toutes[j].At })
	pas := (d.Jusqua - d.Depuis) / casesHisto
	if pas <= 0 {
		pas = 1
	}
	compte, erreurs := make([]int, casesHisto), make([]int, casesHisto)
	for _, l := range toutes {
		i := int((l.At - d.Depuis) / pas)
		if i >= 0 && i < casesHisto {
			compte[i]++
			if l.Niveau == "error" {
				erreurs[i]++
			}
		}
	}
	total := len(toutes)
	if len(toutes) > d.Limite {
		toutes, tronque = toutes[:d.Limite], true
	}
	if toutes == nil {
		toutes = []Ligne{}
	}
	rep["lines"], rep["total"], rep["read"], rep["truncated"] = toutes, total, lus, tronque
	rep["since"], rep["until"] = d.Depuis, d.Jusqua
	rep["histogram"] = map[string]any{"start": d.Depuis, "step": pas, "counts": compte, "errors": erreurs}
	return rep
}
