package connecteurs

import (
	"context"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Hetzner Cloud (lot N5, docs/protocole-central-agent.md §57) — API REST https://api.hetzner.cloud/v1, jeton de projet en
// « Authorization: Bearer » (https://docs.hetzner.cloud/). Seul le serveur DÉCLARÉ (`server`, identifiant ou nom) est lu ou
// touché :
//   - lecture : le serveur (état, type, emplacement, adresse publique, trafic, sauvegardes, protection), ses snapshots (images
//     de type snapshot créées depuis lui), les pare-feu qui lui sont appliqués (règles, en lecture), et le prix mensuel de son
//     type à son emplacement (prix catalogue TTC, plafond de la facturation horaire : Hetzner n'a pas d'API de facture) ;
//   - gestes signés : core.hetzner.snapshot (créer un snapshot du serveur) et core.hetzner.snapshot_delete (supprimer un
//     snapshot créé DEPUIS ce serveur, revérifié avant). Aucun geste d'arrêt, de reconstruction ni de suppression du serveur.
type hetzner struct{}

type hzServeur struct {
	ID         int64  `json:"id"`
	Name       string `json:"name"`
	Status     string `json:"status"`
	Created    string `json:"created"`
	ServerType struct {
		Name        string  `json:"name"`
		Description string  `json:"description"`
		Cores       int     `json:"cores"`
		Memory      float64 `json:"memory"`
		Disk        int     `json:"disk"`
		Prices      []struct {
			Location     string `json:"location"`
			PriceMonthly struct {
				Gross string `json:"gross"`
			} `json:"price_monthly"`
		} `json:"prices"`
	} `json:"server_type"`
	Datacenter struct {
		Name     string `json:"name"`
		Location struct {
			Name string `json:"name"`
			City string `json:"city"`
		} `json:"location"`
	} `json:"datacenter"`
	PublicNet struct {
		IPv4 *struct {
			IP string `json:"ip"`
		} `json:"ipv4"`
	} `json:"public_net"`
	BackupWindow    *string `json:"backup_window"`
	OutgoingTraffic *int64  `json:"outgoing_traffic"`
	IncludedTraffic int64   `json:"included_traffic"`
	Protection      struct {
		Delete  bool `json:"delete"`
		Rebuild bool `json:"rebuild"`
	} `json:"protection"`
}

type hzImage struct {
	ID          int64    `json:"id"`
	Type        string   `json:"type"`
	Status      string   `json:"status"`
	Description string   `json:"description"`
	Created     string   `json:"created"`
	ImageSize   *float64 `json:"image_size"`
	CreatedFrom *struct {
		ID   int64  `json:"id"`
		Name string `json:"name"`
	} `json:"created_from"`
}

// MotifServeurHetzner : identifiant numérique ou nom du serveur.
const MotifServeurHetzner = `([0-9]{1,15}|[a-z0-9][a-z0-9.-]{0,62})`

func hzGet(ctx context.Context, cl *Client, jeton, chemin string, q url.Values, v any) error {
	r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Hetzner, Jeton: jeton, Methode: "GET", Chemin: chemin, Query: q})
	if err != nil {
		return err
	}
	return r.JSON(v)
}

// hzServeurDeclare : le serveur déclaré, par son identifiant ou son nom (jamais un autre).
func hzServeurDeclare(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string) (*hzServeur, error) {
	if _, err := strconv.ParseInt(c.Server, 10, 64); err == nil {
		var r struct {
			Server *hzServeur `json:"server"`
		}
		if err := hzGet(ctx, cl, jeton, "/servers/"+seg(c.Server), nil, &r); err != nil {
			return nil, err
		}
		if r.Server == nil {
			return nil, &ErreurAPI{Statut: 404, Message: "serveur Hetzner introuvable avec ce jeton"}
		}
		return r.Server, nil
	}
	var r struct {
		Servers []hzServeur `json:"servers"`
	}
	if err := hzGet(ctx, cl, jeton, "/servers", url.Values{"name": {c.Server}}, &r); err != nil {
		return nil, err
	}
	for i := range r.Servers {
		if r.Servers[i].Name == c.Server {
			return &r.Servers[i], nil
		}
	}
	return nil, &ErreurAPI{Statut: 404, Message: "serveur Hetzner « " + c.Server + " » introuvable dans ce projet"}
}

func statutServeurHetzner(s string) string {
	switch s {
	case "running":
		return "ok"
	case "off", "deleting":
		return "panne"
	}
	return "alerte" // initializing, starting, stopping, migrating, rebuilding, unknown
}

func go2(v float64) string {
	return strings.TrimSuffix(strings.TrimSuffix(strconv.FormatFloat(v, 'f', 1, 64), "0"), ".")
}

func (hetzner) lire(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, e *Etat) error {
	s, err := hzServeurDeclare(ctx, cl, c, jeton)
	if err != nil {
		return err
	}
	det := []string{s.ServerType.Name, fmt.Sprintf("%d vCPU · %s Go RAM · %d Go", s.ServerType.Cores, go2(s.ServerType.Memory), s.ServerType.Disk), s.Datacenter.Name}
	if s.PublicNet.IPv4 != nil && s.PublicNet.IPv4.IP != "" {
		det = append(det, s.PublicNet.IPv4.IP)
	}
	extra := map[string]string{"sauvegardes": "désactivées", "protection": "aucune"}
	if s.BackupWindow != nil && *s.BackupWindow != "" {
		extra["sauvegardes"] = "fenêtre " + *s.BackupWindow
	}
	if s.Protection.Delete || s.Protection.Rebuild {
		var p []string
		if s.Protection.Delete {
			p = append(p, "suppression")
		}
		if s.Protection.Rebuild {
			p = append(p, "reconstruction")
		}
		extra["protection"] = strings.Join(p, ", ")
	}
	if s.OutgoingTraffic != nil && s.IncludedTraffic > 0 {
		extra["trafic sortant"] = fmt.Sprintf("%s Go sur %s Go inclus", go2(float64(*s.OutgoingTraffic)/1e9), go2(float64(s.IncludedTraffic)/1e9))
	}
	id := strconv.FormatInt(s.ID, 10)
	serveur := Element{ID: id, Title: s.Name, Detail: strings.Join(det, " · "), State: s.Status, Status: statutServeurHetzner(s.Status),
		At: horodatage(s.Created), URL: httpsSeulement("https://console.hetzner.cloud/"), Extra: extra,
		Actions: []ActionProposee{{ID: "core.hetzner.snapshot", Label: "Prendre un snapshot", Params: map[string]string{"connector": c.Name}}}}
	e.Sections = append(e.Sections, Section{Kind: "server", Title: "Serveur", Total: 1, Items: []Element{serveur}})

	// Snapshots créés depuis CE serveur.
	var imgs struct {
		Images []hzImage `json:"images"`
	}
	if err := hzGet(ctx, cl, jeton, "/images", url.Values{"type": {"snapshot"}, "sort": {"created:desc"}, "per_page": {"50"}}, &imgs); err != nil {
		return err
	}
	snap := Section{Kind: "snapshots", Title: "Snapshots", Items: []Element{}}
	for _, im := range imgs.Images {
		if im.Type != "snapshot" || im.CreatedFrom == nil || im.CreatedFrom.ID != s.ID {
			continue
		}
		d := im.Status
		if im.ImageSize != nil {
			d += " · " + go2(*im.ImageSize) + " Go"
		}
		st := map[string]string{"available": "ok", "creating": "", "unavailable": "alerte"}[im.Status]
		el := Element{ID: strconv.FormatInt(im.ID, 10), Title: court(im.Description, 80), Detail: d, State: im.Status, Status: st, At: horodatage(im.Created)}
		if im.Status == "available" {
			el.Actions = []ActionProposee{{ID: "core.hetzner.snapshot_delete", Label: "Supprimer ce snapshot", Params: map[string]string{"connector": c.Name, "image": el.ID}}}
		}
		snap.Items = append(snap.Items, el)
		if len(snap.Items) >= 20 {
			break
		}
	}
	snap.Total = len(snap.Items)
	e.Sections = append(e.Sections, snap)

	// Pare-feu appliqués au serveur (lecture seule).
	var fws struct {
		Firewalls []struct {
			ID        int64  `json:"id"`
			Name      string `json:"name"`
			AppliedTo []struct {
				Server *struct {
					ID int64 `json:"id"`
				} `json:"server"`
			} `json:"applied_to"`
			Rules []struct {
				Direction string   `json:"direction"`
				Protocol  string   `json:"protocol"`
				Port      *string  `json:"port"`
				SourceIPs []string `json:"source_ips"`
			} `json:"rules"`
		} `json:"firewalls"`
	}
	if err := hzGet(ctx, cl, jeton, "/firewalls", url.Values{"per_page": {"50"}}, &fws); err != nil {
		return err
	}
	pf := Section{Kind: "firewall", Title: "Pare-feu (lecture seule)", Items: []Element{}}
	for _, f := range fws.Firewalls {
		applique := false
		for _, a := range f.AppliedTo {
			applique = applique || (a.Server != nil && a.Server.ID == s.ID)
		}
		if !applique {
			continue
		}
		for i, r := range f.Rules {
			port := "tous les ports"
			if r.Port != nil {
				port = "port " + *r.Port
			}
			sources := "toutes les adresses"
			if len(r.SourceIPs) > 0 && !(len(r.SourceIPs) == 2 && r.SourceIPs[0] == "0.0.0.0/0") {
				sources = fmt.Sprintf("%d plage(s) d'adresses", len(r.SourceIPs))
			}
			pf.Items = append(pf.Items, Element{ID: fmt.Sprintf("%d-%d", f.ID, i), Title: f.Name, Detail: fmt.Sprintf("%s · %s · %s · %s", r.Direction, r.Protocol, port, sources), State: r.Direction})
		}
	}
	pf.Total = len(pf.Items)
	e.Sections = append(e.Sections, pf)

	e.Status = statutServeurHetzner(s.Status)
	e.Summary = fmt.Sprintf("%s · %s · %s · %d snapshot(s)", s.Name, s.Status, s.Datacenter.Location.City, len(snap.Items))
	return nil
}

// couts : prix mensuel catalogue (TTC) du type du serveur à son emplacement. Hetzner facture à l'heure jusqu'à ce plafond et
// n'a pas d'API de facture : le détail le dit, rien n'est estimé au-delà.
func (hetzner) couts(ctx context.Context, cl *Client, c *manifeste.Connector, jeton string, maintenant time.Time) ([]Cout, error) {
	s, err := hzServeurDeclare(ctx, cl, c, jeton)
	if err != nil {
		return nil, err
	}
	for _, p := range s.ServerType.Prices {
		if p.Location == s.Datacenter.Location.Name {
			v, err := strconv.ParseFloat(p.PriceMonthly.Gross, 64)
			if err != nil {
				break
			}
			return []Cout{{Month: maintenant.UTC().Format("2006-01"), Amount: v, Currency: "EUR", Source: "api",
				Detail: fmt.Sprintf("prix mensuel catalogue TTC de %s à %s (plafond de la facturation horaire, sauvegardes et trafic en plus non comptés)", s.ServerType.Name, p.Location)}}, nil
		}
	}
	return []Cout{}, nil
}

func (hetzner) agir(ctx context.Context, cl *Client, c *manifeste.Connector, jeton, action string, v map[string]string, b *Bilan, rapport Rapport) error {
	s, err := hzServeurDeclare(ctx, cl, c, jeton)
	if err != nil {
		return err
	}
	id := strconv.FormatInt(s.ID, 10)
	switch action {
	case "core.hetzner.snapshot":
		desc := v["description"]
		if desc == "" {
			desc = "Kantama " + time.Now().UTC().Format("2006-01-02 15:04") + " UTC"
		}
		b.Target = "serveur " + s.Name
		rapport("hetzner", "snapshot du serveur "+s.Name+" ("+id+") : « "+desc+" »")
		r, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Hetzner, Jeton: jeton, Methode: "POST", Chemin: "/servers/" + id + "/actions/create_image",
			Corps: map[string]any{"type": "snapshot", "description": desc, "labels": map[string]string{"kantama": "1"}}})
		if err != nil {
			return err
		}
		var d struct {
			Image struct {
				ID int64 `json:"id"`
			} `json:"image"`
		}
		b.HTTP = r.Statut
		if r.JSON(&d) == nil && d.Image.ID > 0 {
			b.Ref = strconv.FormatInt(d.Image.ID, 10)
		}
		rapport("hetzner", fmt.Sprintf("snapshot demandé à Hetzner (%d) : image %s", r.Statut, b.Ref))
	case "core.hetzner.snapshot_delete":
		var r struct {
			Image *hzImage `json:"image"`
		}
		if err := hzGet(ctx, cl, jeton, "/images/"+seg(v["image"]), nil, &r); err != nil {
			return err
		}
		// Revérifié avant de supprimer : un snapshot, créé depuis le serveur déclaré. Jamais une autre image.
		if r.Image == nil || r.Image.Type != "snapshot" || r.Image.CreatedFrom == nil || r.Image.CreatedFrom.ID != s.ID {
			return fmt.Errorf("l'image %s n'est pas un snapshot du serveur %s : rien n'est supprimé", v["image"], s.Name)
		}
		b.Target = "snapshot " + v["image"] + " (" + court(r.Image.Description, 60) + ")"
		rapport("hetzner", "suppression du snapshot "+v["image"]+" du serveur "+s.Name)
		rep, err := cl.Appeler(ctx, Requete{Fournisseur: manifeste.Hetzner, Jeton: jeton, Methode: "DELETE", Chemin: "/images/" + seg(v["image"])})
		if err != nil {
			return err
		}
		b.HTTP, b.Ref = rep.Statut, v["image"]
		rapport("hetzner", fmt.Sprintf("snapshot supprimé (%d)", rep.Statut))
	default:
		return fmt.Errorf("action %s inconnue pour Hetzner", action)
	}
	return nil
}
