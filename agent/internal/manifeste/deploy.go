package manifeste

import (
	"path"
	"regexp"
	"slices"
	"strings"
)

var (
	// Branche Git : pas de « .. », pas d'espace, pas de caractère interprétable par git.
	reBranche = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$`)
	reHote    = regexp.MustCompile(`^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
	// Commit exact : 40 caractères hexadécimaux (SHA-1). Une branche ne se signe pas.
	MotifCommit = `[0-9a-f]{40}`
)

func (d *Deploy) valider(service string, envs []string) error {
	if strings.TrimSpace(d.Repo) == "" || strings.HasPrefix(d.Repo, "-") || strings.ContainsAny(d.Repo, "\x00\n\r") {
		return echec("service %q : deploy.repo obligatoire", service)
	}
	if !reBranche.MatchString(d.Branch) || strings.Contains(d.Branch, "..") || strings.HasSuffix(d.Branch, "/") || strings.HasSuffix(d.Branch, ".lock") {
		return echec("service %q : deploy.branch %q invalide", service, d.Branch)
	}
	if d.Context == "" {
		d.Context = "."
	}
	if d.Dockerfile == "" {
		d.Dockerfile = "Dockerfile"
	}
	for nom, p := range map[string]string{"context": d.Context, "dockerfile": d.Dockerfile} {
		propre := path.Clean(p)
		if path.IsAbs(p) || propre == ".." || strings.HasPrefix(propre, "../") || strings.Contains(p, "\\") {
			return echec("service %q : deploy.%s doit rester dans le dépôt", service, nom)
		}
	}
	if d.Port < 1 || d.Port > 65535 {
		return echec("service %q : deploy.port entre 1 et 65535", service)
	}
	if d.Health == "" {
		d.Health = "/up"
	}
	if !strings.HasPrefix(d.Health, "/") || strings.ContainsAny(d.Health, " \t\n?#") {
		return echec("service %q : deploy.health doit être un chemin (« /up »)", service)
	}
	for env, hotes := range d.Hosts {
		if !slices.Contains(envs, env) {
			return echec("service %q : deploy.hosts : environnement %q inconnu", service, env)
		}
		for _, h := range hotes {
			if !reHote.MatchString(h) || len(h) > 253 {
				return echec("service %q : deploy.hosts : domaine %q invalide", service, h)
			}
		}
	}
	if d.TLS {
		for _, env := range envs {
			if len(d.Hosts[env]) == 0 {
				return echec("service %q : deploy.tls exige un domaine pour chaque environnement (%s)", service, env)
			}
		}
	}
	if d.EnvFile != "" && !strings.HasPrefix(d.EnvFile, "/") && !regexp.MustCompile(`^[A-Za-z]:[\\/]`).MatchString(d.EnvFile) {
		return echec("service %q : deploy.env_file doit être un chemin absolu sur le serveur", service)
	}
	if d.Previews != nil {
		return d.Previews.valider(service, envs, d)
	}
	return nil
}

// ServicesDeployables renvoie les noms des services « app », dans l'ordre du manifeste.
func (m *Manifeste) ServicesDeployables() []string {
	noms := []string{}
	for _, s := range m.Services {
		if s.Deployable() {
			noms = append(noms, s.Name)
		}
	}
	return noms
}

// ServiceNomme renvoie le service de ce nom (nil s'il n'existe pas).
func (m *Manifeste) ServiceNomme(nom string) *Service {
	for i := range m.Services {
		if m.Services[i].Name == nom {
			return &m.Services[i]
		}
	}
	return nil
}
