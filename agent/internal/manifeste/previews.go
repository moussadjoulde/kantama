package manifeste

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
)

// Prévisualisations par branche (lot 3b).
//
//	deploy:
//	  branch: main
//	  previews:
//	    environment: preproduction            # environnement des ordres de prévisualisation
//	    host: "{branch}.preview.exemple.com"  # {branch} = nom de la branche en slug DNS (un label entier)
//	    max: 5                                # au plus 5 en ligne à la fois (défaut 3, maximum 20)
//	    ttl: 72h                              # retirée d'office 72 h après sa dernière mise en ligne
//
// Chaque branche du dépôt, sauf `branch` (la production), peut alors être mise en ligne sur sa
// propre adresse, à côté de la production, par un ordre signé qui fige la branche ET le commit.
type Previews struct {
	Environment string `yaml:"environment"`
	Host        string `yaml:"host"`
	Max         int    `yaml:"max"`
	TTL         string `yaml:"ttl"`

	duree time.Duration
}

const (
	gabaritBranche = "{branch}"
	previewsMaxDef = 3
	previewsMaxMax = 20
	ttlDefaut      = 72 * time.Hour
	ttlMin         = time.Minute
	ttlMax         = 30 * 24 * time.Hour
	// LongueurSlug : un label DNS fait au plus 63 caractères.
	LongueurSlug = 63
)

// MotifBranche : nom de branche Git accepté dans un ordre signé. Des composants séparés par « / »,
// chacun commençant par une lettre, un chiffre ou « _ » (jamais « - » : pas d'option), sans « .. »,
// sans point initial ou final, sans espace ni caractère interprétable par git (« @{ », « ~ », « ^ », « : »).
const MotifBranche = `[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*(?:/[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*)*`

var reBrancheSure = regexp.MustCompile(`^(?:` + MotifBranche + `)$`)

// ErrBranche : nom de branche refusé.
var ErrBranche = errors.New("nom de branche refusé")

// BrancheSure vérifie qu'un nom de branche peut être passé à git sans risque.
func BrancheSure(b string) error {
	if len(b) == 0 || len(b) > 200 || !reBrancheSure.MatchString(b) {
		return fmt.Errorf("%w : %q", ErrBranche, b)
	}
	for _, c := range strings.Split(b, "/") {
		if strings.HasSuffix(c, ".lock") {
			return fmt.Errorf("%w : %q (composant en « .lock »)", ErrBranche, b)
		}
	}
	if b == "HEAD" {
		return fmt.Errorf("%w : HEAD", ErrBranche)
	}
	return nil
}

// SlugBranche : la branche en label DNS sûr (minuscules, chiffres, tirets ; 63 caractères au plus).
// Deux branches peuvent donner le même slug (« feature/x » et « feature-x ») : l'agent refuse alors
// la seconde tant que la première est en ligne.
func SlugBranche(b string) string {
	var sb strings.Builder
	tiret := false
	for _, r := range strings.ToLower(b) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			sb.WriteRune(r)
			tiret = false
		} else if !tiret && sb.Len() > 0 {
			sb.WriteByte('-')
			tiret = true
		}
	}
	s := strings.TrimRight(sb.String(), "-")
	if len(s) > LongueurSlug {
		s = strings.TrimRight(s[:LongueurSlug], "-")
	}
	return s
}

// Adresse renvoie le domaine d'une prévisualisation (slug déjà calculé).
func (p *Previews) Adresse(slug string) string {
	return strings.Replace(p.Host, gabaritBranche, slug, 1)
}

// Duree : durée de vie d'une prévisualisation.
func (p *Previews) Duree() time.Duration { return p.duree }

func (p *Previews) valider(service string, envs []string, d *Deploy) error {
	if !slices.Contains(envs, p.Environment) {
		return echec("service %q : deploy.previews.environment %q inconnu", service, p.Environment)
	}
	labels := strings.Split(p.Host, ".")
	n := 0
	for _, l := range labels {
		if l == gabaritBranche {
			n++
		}
	}
	if n != 1 || strings.Count(p.Host, "{") != 1 || len(labels) < 2 {
		return echec("service %q : deploy.previews.host doit contenir {branch} une fois, comme label entier (« {branch}.preview.exemple.com »)", service)
	}
	// L'adresse la plus longue possible doit rester un domaine valide.
	if h := p.Adresse(strings.Repeat("a", LongueurSlug)); !reHote.MatchString(h) || len(h) > 253 || strings.HasPrefix(h, "*") {
		return echec("service %q : deploy.previews.host %q invalide", service, p.Host)
	}
	if p.Max == 0 {
		p.Max = previewsMaxDef
	}
	if p.Max < 1 || p.Max > previewsMaxMax {
		return echec("service %q : deploy.previews.max entre 1 et %d", service, previewsMaxMax)
	}
	p.duree = ttlDefaut
	if p.TTL != "" {
		t, err := time.ParseDuration(p.TTL)
		if err != nil || t < ttlMin || t > ttlMax {
			return echec("service %q : deploy.previews.ttl %q invalide (entre 1m et 720h)", service, p.TTL)
		}
		p.duree = t
	}
	if BrancheSure(d.Branch) != nil {
		return echec("service %q : avec previews, deploy.branch doit être un nom de branche sûr", service)
	}
	return nil
}

// ServicesPrevisualisables : services « app » qui déclarent des prévisualisations.
func (m *Manifeste) ServicesPrevisualisables() []string {
	noms := []string{}
	for _, s := range m.Services {
		if s.Deployable() && s.Deploy.Previews != nil {
			noms = append(noms, s.Name)
		}
	}
	return noms
}

// HoteReserve indique si `h` est un domaine déjà déclaré pour un service (production ou autre
// environnement) : une prévisualisation ne le prend jamais.
func (m *Manifeste) HoteReserve(h string) bool {
	for _, s := range m.Services {
		if s.Deploy == nil {
			continue
		}
		for _, hotes := range s.Deploy.Hosts {
			if slices.Contains(hotes, h) {
				return true
			}
		}
	}
	return false
}

// actionsPrevisu : core.preview.deploy et core.preview.remove (une passkey, comme core.deploy, D10).
func actionsPrevisu(m *Manifeste) []*Action {
	noms := m.ServicesPrevisualisables()
	if len(noms) == 0 {
		return nil
	}
	envs := []string{}
	for _, n := range noms {
		if e := m.ServiceNomme(n).Deploy.Previews.Environment; !slices.Contains(envs, e) {
			envs = append(envs, e)
		}
	}
	service := &Param{Name: "service", Label: "Service", Type: TypeChoice, Required: true, Choices: noms}
	branche := &Param{Name: "branch", Label: "Branche", Type: TypeString, Required: true,
		Pattern: MotifBranche, MaxLength: 200, motif: motif(MotifBranche)}
	commit := &Param{Name: "commit", Label: "Commit", Type: TypeString, Required: true,
		Pattern: MotifCommit, MaxLength: 40, motif: motif(MotifCommit)}
	controle := func(production bool) func(map[string]string) error {
		return func(v map[string]string) error {
			if err := BrancheSure(v["branch"]); err != nil {
				return err
			}
			s := m.ServiceNomme(v["service"])
			if s == nil || !s.Deployable() || s.Deploy.Previews == nil {
				return fmt.Errorf("service %q sans prévisualisations", v["service"])
			}
			if production && v["branch"] == s.Deploy.Branch {
				return fmt.Errorf("%q est la branche de production : elle se déploie par core.deploy", v["branch"])
			}
			if SlugBranche(v["branch"]) == "" {
				return fmt.Errorf("%w : %q ne donne aucune adresse", ErrBranche, v["branch"])
			}
			return nil
		}
	}
	return []*Action{
		{
			ID: "core.preview.deploy", Label: "Prévisualiser une branche", Level: Single, Environments: envs,
			Description: "Construit ce commit de cette branche sur le serveur et le met en ligne sur sa propre adresse, à côté de la production.",
			Params:      []*Param{service, branche, commit}, controle: controle(true),
		},
		{
			ID: "core.preview.remove", Label: "Retirer une prévisualisation", Level: Single, Environments: envs,
			Description: "Retire l'adresse de la branche, son conteneur et son image. La production n'est pas touchée.",
			Params:      []*Param{service, branche}, controle: controle(false),
		},
	}
}
