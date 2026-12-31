package connecteurs

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Cloudflare — https://developers.cloudflare.com/api/
//
//	GET  /zones?page=&per_page=50[&name=]               zones du jeton (result_info.total_pages)
//	GET  /zones/{zone_id}/dns_records?page=&per_page=100  enregistrements DNS d'une zone
//	POST /zones/{zone_id}/purge_cache {"purge_everything": true}
//
// Enveloppe : {success, errors[{code, message}], messages, result, result_info{page, per_page, count,
// total_count, total_pages}}. Pas d'API de coûts prise en charge : saisie dans la console.
type cloudflare struct {
	sansCouts
}

type cfEnveloppe struct {
	Success bool `json:"success"`
	Errors  []struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"errors"`
	Result     json.RawMessage `json:"result"`
	ResultInfo struct {
		Page       int `json:"page"`
		TotalPages int `json:"total_pages"`
		TotalCount int `json:"total_count"`
	} `json:"result_info"`
}

type cfZone struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Status      string   `json:"status"`
	Paused      bool     `json:"paused"`
	NameServers []string `json:"name_servers"`
	Plan        struct {
		Name string `json:"name"`
	} `json:"plan"`
	ModifiedOn string `json:"modified_on"`
}

func cfAppel(ctx context.Context, cl *Client, jeton, methode, chemin string, q url.Values, corps any, sortie any) (*cfEnveloppe, error) {
	r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Cloudflare, Jeton: jeton, Methode: methode, Chemin: chemin, Query: q, Corps: corps})
	if err != nil {
		return nil, err
	}
	var env cfEnveloppe
	if err := r.JSON(&env); err != nil {
		return nil, err
	}
	if !env.Success {
		m := "refusé par Cloudflare"
		if len(env.Errors) > 0 {
			m += fmt.Sprintf(" (%d : %s)", env.Errors[0].Code, court(env.Errors[0].Message, 120))
		}
		return nil, &ErreurAPI{Statut: r.Statut, Message: m}
	}
	if sortie != nil && len(env.Result) > 0 {
		if err := json.Unmarshal(env.Result, sortie); err != nil {
			return nil, &ErreurAPI{Statut: r.Statut, Message: "réponse illisible du fournisseur"}
		}
	}
	return &env, nil
}

// zones : toutes les zones visibles du jeton (5 pages de 50 au plus), restreintes aux zones déclarées.
func cfZones(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string) ([]cfZone, int, error) {
	var zones []cfZone
	total := 0
	for page := 1; page <= 5; page++ {
		q := url.Values{"page": {strconv.Itoa(page)}, "per_page": {"50"}}
		var lot []cfZone
		env, err := cfAppel(ctx, cl, jeton, "GET", "/zones", q, nil, &lot)
		if err != nil {
			return nil, 0, err
		}
		zones = append(zones, lot...)
		total = env.ResultInfo.TotalCount
		if page >= env.ResultInfo.TotalPages || len(lot) == 0 {
			break
		}
	}
	if len(c.Zones) > 0 {
		zones = slices.DeleteFunc(zones, func(z cfZone) bool { return !slices.Contains(c.Zones, z.Name) })
		total = len(zones)
	}
	return zones, total, nil
}

func statutZone(z cfZone) (string, string) {
	if z.Paused {
		return "en pause (DNS seulement)", "alerte"
	}
	switch z.Status {
	case "active":
		return "active", "ok"
	case "pending", "initializing":
		return z.Status, "alerte"
	case "moved":
		return "moved", "panne"
	}
	return z.Status, ""
}

func (cloudflare) lire(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, e *Etat) error {
	zones, total, err := cfZones(ctx, cl, c, jeton)
	if err != nil {
		return err
	}
	sec := Section{Kind: "zones", Title: "Zones", Total: total, Items: []Element{}}
	dns := Section{Kind: "dns", Title: "Enregistrements DNS", Items: []Element{}}
	e.Status = "ok"
	actives := 0
	for _, z := range zones {
		if len(c.Zones) == 0 && len(sec.Items) >= 20 {
			break
		}
		etat, statut := statutZone(z)
		e.Status = pire(e.Status, statut)
		if statut == "ok" {
			actives++
		}
		det := []string{}
		if z.Plan.Name != "" {
			det = append(det, z.Plan.Name)
		}
		if len(z.NameServers) > 0 {
			det = append(det, strings.Join(z.NameServers, ", "))
		}
		var at int64
		if t, err := time.Parse(time.RFC3339, z.ModifiedOn); err == nil {
			at = t.Unix()
		}
		sec.Items = append(sec.Items, Element{ID: z.ID, Title: z.Name, Detail: strings.Join(det, " · "), State: etat, Status: statut, At: at,
			Actions: []ActionProposee{{ID: "core.cloudflare.purge", Label: "Purger le cache", Params: map[string]string{"connector": c.Name, "zone": z.Name}}}})
		// DNS : les 5 premières zones, 2 pages de 100 au plus chacune.
		if len(sec.Items) > 5 {
			continue
		}
		parType := map[string]int{}
		n := 0
		for page := 1; page <= 2; page++ {
			var recs []struct {
				ID       string `json:"id"`
				Type     string `json:"type"`
				Name     string `json:"name"`
				Content  string `json:"content"`
				Proxied  bool   `json:"proxied"`
				TTL      int    `json:"ttl"`
				Modified string `json:"modified_on"`
			}
			q := url.Values{"page": {strconv.Itoa(page)}, "per_page": {"100"}}
			env, err := cfAppel(ctx, cl, jeton, "GET", "/zones/"+seg(z.ID)+"/dns_records", q, nil, &recs)
			if err != nil {
				return err
			}
			for _, r := range recs {
				n++
				parType[r.Type]++
				if len(dns.Items) < 40 {
					det := court(r.Content, 80)
					if r.Proxied {
						det += " · proxifié"
					}
					dns.Items = append(dns.Items, Element{ID: r.ID, Title: r.Name, State: r.Type, Detail: det})
				}
			}
			if page >= env.ResultInfo.TotalPages || len(recs) == 0 {
				break
			}
		}
		types := make([]string, 0, len(parType))
		for t, k := range parType {
			types = append(types, fmt.Sprintf("%s %d", t, k))
		}
		sort.Strings(types)
		sec.Items[len(sec.Items)-1].Extra = map[string]string{"dns": fmt.Sprintf("%d enregistrement(s) : %s", n, strings.Join(types, ", "))}
		dns.Total += n
	}
	e.Sections = append(e.Sections, sec, dns)
	if len(zones) == 0 {
		e.Status, e.Summary = "alerte", "aucune zone visible avec ce jeton"
		if len(c.Zones) > 0 {
			e.Summary = "aucune des zones déclarées n'est visible avec ce jeton"
		}
		return nil
	}
	e.Summary = fmt.Sprintf("%d zone(s) active(s) sur %d", actives, len(sec.Items))
	return nil
}

func (cloudflare) agir(ctx context.Context, cl *Client, c *manifeste.Connector, jeton, action string, v map[string]string, b *Bilan, rapport Rapport) error {
	if action != "core.cloudflare.purge" {
		return fmt.Errorf("action %s inconnue pour Cloudflare", action)
	}
	nom := v["zone"]
	b.Target = nom
	if len(c.Zones) > 0 && !slices.Contains(c.Zones, nom) {
		return &ErreurAPI{Message: "la zone " + nom + " n'est pas déclarée pour ce connecteur"}
	}
	var zones []cfZone
	if _, err := cfAppel(ctx, cl, jeton, "GET", "/zones", url.Values{"name": {nom}}, nil, &zones); err != nil {
		return err
	}
	var id string
	for _, z := range zones {
		if z.Name == nom {
			id = z.ID
		}
	}
	if id == "" {
		return &ErreurAPI{Message: "zone " + nom + " introuvable avec ce jeton"}
	}
	rapport("cloudflare", "purge de tout le cache de "+nom+" (zone "+id+")")
	var res struct {
		ID string `json:"id"`
	}
	if _, err := cfAppel(ctx, cl, jeton, "POST", "/zones/"+seg(id)+"/purge_cache", nil, map[string]bool{"purge_everything": true}, &res); err != nil {
		return err
	}
	b.HTTP, b.Ref = 200, res.ID
	rapport("cloudflare", "purge acceptée par Cloudflare (le cache se vide en quelques secondes)")
	return nil
}
