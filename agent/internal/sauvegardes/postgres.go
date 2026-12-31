package sauvegardes

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/manifeste"
)

// Image du conteneur jetable de la restauration d'essai, dans cet ordre :
//  1. `restore_image` déclarée ;
//  2. l'image du conteneur de la base au moment de la sauvegarde (même version, mêmes extensions, déjà
//     présente sur le serveur : rien à télécharger) ;
//  3. l'image officielle épinglée de la même version majeure de pg_dump (ImagesRestauration).
var ImagesRestauration = map[string]string{
	"16": "postgres:16.14-alpine",
}

const (
	requeteTables = "select count(*) from pg_tables where schemaname not in ('pg_catalog', 'information_schema')"
	// Nombre EXACT de lignes de toutes les tables (pas une estimation des statistiques).
	requeteLignes = "select coalesce(sum((xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint), 0) " +
		"from pg_tables where schemaname not in ('pg_catalog', 'information_schema')"
	baseEssai = "essai"
	// Rôles non système de l'instance (un par ligne) : recréés dans le conteneur jetable de l'essai.
	requeteRoles = "select rolname from pg_roles where rolname !~ '^pg_' and rolname <> 'postgres' order by rolname"
	// rolesMax : au-delà, la liste est tronquée (une instance n'en a pas autant ; borne la métadonnée).
	rolesMax = 200
)

// reRole : nom de rôle accepté pour être recréé (identifiant simple : aucun guillemet, aucune injection).
var reRole = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]{0,62}$`) // ni « $ » (bloc DO $$), ni guillemet

// rolesValides : noms de rôles sûrs, dans l'ordre, sans doublon, bornés.
func rolesValides(brut string) []string {
	var l []string
	vus := map[string]bool{}
	for _, r := range strings.Split(brut, "\n") {
		r = strings.TrimSpace(r)
		if r == "" || vus[r] || !reRole.MatchString(r) {
			continue
		}
		vus[r] = true
		l = append(l, r)
		if len(l) == rolesMax {
			break
		}
	}
	return l
}

var reVersionPG = regexp.MustCompile(`\(PostgreSQL\) ([0-9]+)`)

// ErrSource : la base à sauvegarder n'est pas joignable (service arrêté, fichier compose absent…).
var ErrSource = errors.New("source de la sauvegarde indisponible")

// cible : préfixe docker qui exécute une commande dans le service de la base (argv, sans shell), sa
// description, et le conteneur visé.
func (g *Gestionnaire) cible(ctx context.Context, b *manifeste.Backup) ([]string, string, string, error) {
	s := g.Manifeste.ServiceNomme(b.Service)
	if s == nil {
		return nil, "", "", fmt.Errorf("%w : service %q inconnu", ErrSource, b.Service)
	}
	switch s.Kind {
	case "compose":
		if len(s.Compose) == 0 {
			return nil, "", "", fmt.Errorf("%w : le service %q ne déclare pas de fichier compose", ErrSource, s.Name)
		}
		f := s.Compose.Absolus(g.Base)
		for _, c := range f {
			if st, err := os.Stat(c); err != nil || st.IsDir() {
				return nil, "", "", fmt.Errorf("%w : fichier compose introuvable (%s)", ErrSource, c)
			}
		}
		// Fichiers de variables (env_file) : sans eux, des variables « obligatoires » font échouer pg_dump.
		v := s.EnvFile.Absolus(g.Base)
		for _, c := range v {
			if st, err := os.Stat(c); err != nil || st.IsDir() {
				return nil, "", "", fmt.Errorf("%w : fichier de variables introuvable (%s)", ErrSource, c)
			}
		}
		dc := manifeste.ArgumentsCompose(f, v...)
		var out bytes.Buffer
		if msg, err := g.Cmd.Lancer(ctx, nil, &out, "docker", append(dc, "ps", "-q", s.Name)...); err != nil {
			return nil, "", "", fmt.Errorf("%w : %s", ErrSource, derniereLigne(msg))
		}
		ids := strings.Fields(out.String())
		if len(ids) == 0 {
			return nil, "", "", fmt.Errorf("%w : le service %q n'est pas démarré", ErrSource, s.Name)
		}
		return append(append([]string{"docker"}, dc...), "exec", "-T", s.Name), "compose " + s.Name, ids[0], nil
	case "app":
		c := ""
		if g.EnLigne != nil {
			c = g.EnLigne(b.Env, s.Name)
		}
		if c == "" {
			return nil, "", "", fmt.Errorf("%w : aucune version de %q en ligne en %s", ErrSource, s.Name, b.Env)
		}
		return []string{"docker", "exec", c}, "conteneur " + c, c, nil
	}
	return nil, "", "", fmt.Errorf("%w : kind %q", ErrSource, s.Kind)
}

func (g *Gestionnaire) lancer(ctx context.Context, entree io.Reader, sortie io.Writer, argv []string) (string, error) {
	return g.Cmd.Lancer(ctx, entree, sortie, argv[0], argv[1:]...)
}

func (g *Gestionnaire) valeur(ctx context.Context, argv []string) (string, error) {
	var out bytes.Buffer
	msg, err := g.lancer(ctx, nil, &out, argv)
	if err != nil {
		if l := derniereLigne(msg); l != "" {
			return "", fmt.Errorf("%s", l)
		}
		return "", err
	}
	return strings.TrimSpace(out.String()), nil
}

func avec(prefixe []string, args ...string) []string {
	return append(append([]string{}, prefixe...), args...)
}

// dumpPostgres : pg_dump (format custom, déjà compressé) dans le conteneur du service ; sa sortie
// standard part dans le chiffreur, jamais sur le disque.
func (g *Gestionnaire) dumpPostgres(ctx context.Context, b *manifeste.Backup, dst io.Writer, c *Copie, rapport Rapport) error {
	prefixe, desc, conteneur, err := g.cible(ctx, b)
	if err != nil {
		return err
	}
	if img, err := g.valeur(ctx, []string{"docker", "inspect", "--format", "{{.Config.Image}}", conteneur}); err == nil {
		c.Image = img
	}
	v, err := g.valeur(ctx, avec(prefixe, "pg_dump", "--version"))
	if err != nil {
		return fmt.Errorf("%w : pg_dump absent du service %q (%v)", ErrSource, b.Service, err)
	}
	if m := reVersionPG.FindStringSubmatch(v); m != nil {
		c.PGVersion = m[1]
	}
	n, err := g.valeur(ctx, avec(prefixe, "psql", "-U", b.User, "-d", b.Database, "-w", "-tA", "-c", requeteTables))
	if err != nil {
		return fmt.Errorf("%w : base %q illisible (%v)", ErrSource, b.Database, err)
	}
	if t, err := strconv.Atoi(n); err == nil {
		c.Tables = &t
	}
	// Rôles de l'instance (pour l'essai de restauration) : un échec de lecture n'empêche pas la sauvegarde.
	if r, err := g.valeur(ctx, avec(prefixe, "psql", "-U", b.User, "-d", b.Database, "-w", "-tA", "-c", requeteRoles)); err == nil {
		c.Roles = rolesValides(r)
	}
	argv := avec(prefixe, "pg_dump", "-U", b.User, "-d", b.Database, "-w", "--format=custom")
	rapport("sauvegarde", fmt.Sprintf("%s · pg_dump %s · base %s · %s table(s) · sortie chiffrée au fil de l'eau", desc, c.PGVersion, b.Database, n))
	debut := g.maintenant()
	msg, err := g.lancer(ctx, nil, dst, argv)
	if err != nil {
		if l := derniereLigne(msg); l != "" {
			return fmt.Errorf("pg_dump : %s", l)
		}
		return fmt.Errorf("pg_dump : %w", err)
	}
	rapport("sauvegarde", fmt.Sprintf("pg_dump terminé en %s", g.maintenant().Sub(debut).Round(time.Millisecond)))
	return nil
}

// essaiPostgres : conteneur jetable de la même version majeure, SANS réseau ; restauration depuis le
// flux déchiffré (le clair n'existe que dans ce conteneur) ; comptage des tables et des lignes,
// requête témoin ; puis le conteneur est détruit, quoi qu'il arrive.
func (g *Gestionnaire) essaiPostgres(ctx context.Context, b *manifeste.Backup, c *Copie, d io.Reader, essai *Essai, rapport Rapport) error {
	image := b.RestoreImage
	if image == "" {
		image = c.Image
	}
	if image == "" {
		image = ImagesRestauration[c.PGVersion]
	}
	if image == "" {
		return fmt.Errorf("aucune image de restauration connue pour PostgreSQL %q : indiquez restore_image", c.PGVersion)
	}
	essai.Image = image
	etiquette := "kantama.restauration=" + g.Agent
	// Restes d'un essai interrompu (agent arrêté) : retirés avant d'en lancer un autre.
	var restes bytes.Buffer
	if _, err := g.Cmd.Lancer(ctx, nil, &restes, "docker", "ps", "-aq", "--filter", "label="+etiquette); err == nil {
		for _, id := range strings.Fields(restes.String()) {
			_, _ = g.Cmd.Lancer(ctx, nil, nil, "docker", "rm", "-f", id)
		}
	}
	var alea [6]byte
	_, _ = rand.Read(alea[:])
	nom := "kantama-restauration-" + hex.EncodeToString(alea[:])
	if msg, err := g.Cmd.Lancer(ctx, nil, nil, "docker", "run", "-d", "--rm", "--name", nom, "--label", etiquette, "--network", "none",
		"-e", "POSTGRES_HOST_AUTH_METHOD=trust", "-e", "POSTGRES_PASSWORD=essai-jetable", image); err != nil {
		return fmt.Errorf("conteneur jetable %s impossible à démarrer : %s", image, derniereLigne(msg))
	}
	defer func() {
		fin, annuler := context.WithTimeout(context.Background(), 30*time.Second)
		defer annuler()
		if _, err := g.Cmd.Lancer(fin, nil, nil, "docker", "rm", "-f", "-v", nom); err == nil {
			rapport("nettoyage", "conteneur jetable "+nom+" détruit")
		} else {
			rapport("nettoyage", "conteneur jetable "+nom+" NON détruit : "+err.Error())
		}
	}()
	rapport("restauration", fmt.Sprintf("conteneur jetable %s · %s · sans réseau", nom, image))
	exec := []string{"docker", "exec", nom}
	pret := false
	for i := 0; i < 240 && ctx.Err() == nil; i++ {
		if _, err := g.Cmd.Lancer(ctx, nil, nil, "docker", "exec", nom, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-q"); err == nil {
			pret = true
			break
		}
		select {
		case <-ctx.Done():
		case <-time.After(500 * time.Millisecond):
		}
	}
	if !pret {
		return errors.New("le conteneur jetable n'a pas démarré PostgreSQL à temps")
	}
	if _, err := g.valeur(ctx, avec(exec, "createdb", "-h", "127.0.0.1", "-U", "postgres", baseEssai)); err != nil {
		return fmt.Errorf("base d'essai : %v", err)
	}
	// Rôles cités par la base (politiques RLS « TO rôle », propriétaires) : recréés SANS connexion dans le
	// conteneur jetable (sans réseau, détruit ensuite). Noms déjà filtrés à la sauvegarde ; refiltrés ici.
	if roles := rolesValides(strings.Join(c.Roles, "\n")); len(roles) > 0 {
		var sql strings.Builder
		for _, r := range roles {
			fmt.Fprintf(&sql, "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '%s') THEN CREATE ROLE \"%s\" NOLOGIN; END IF; END $$;\n", r, r)
		}
		if _, err := g.valeur(ctx, avec(exec, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", baseEssai, "-v", "ON_ERROR_STOP=1", "-c", sql.String())); err != nil {
			return fmt.Errorf("rôles de la base : %v", err)
		}
		rapport("restauration", fmt.Sprintf("%d rôle(s) recréé(s) sans connexion", len(roles)))
	}
	debut := g.maintenant()
	lu := &lecteurSuivi{r: d}
	msg, err := g.Cmd.Lancer(ctx, lu, nil, "docker", "exec", "-i", nom, "pg_restore", "-h", "127.0.0.1", "-U", "postgres", "-d", baseEssai,
		"--no-owner", "--no-privileges", "--exit-on-error")
	if lu.err != nil {
		return lu.err // fichier altéré : le déchiffrement l'a refusé, rien d'altéré n'a été restauré
	}
	if err != nil {
		if l := derniereLigne(msg); l != "" {
			return fmt.Errorf("pg_restore : %s", l)
		}
		return fmt.Errorf("pg_restore : %w", err)
	}
	rapport("restauration", fmt.Sprintf("restaurée en %s", g.maintenant().Sub(debut).Round(time.Millisecond)))
	psql := avec(exec, "psql", "-h", "127.0.0.1", "-U", "postgres", "-d", baseEssai, "-tA", "-v", "ON_ERROR_STOP=1", "-c")
	n, err := g.valeur(ctx, avec(psql, requeteTables))
	if err != nil {
		return fmt.Errorf("vérification : %v", err)
	}
	tables, _ := strconv.Atoi(n)
	essai.Tables, essai.ExpectedTables = &tables, c.Tables
	l, err := g.valeur(ctx, avec(psql, requeteLignes))
	if err != nil {
		return fmt.Errorf("vérification : %v", err)
	}
	if lignes, err := strconv.ParseInt(l, 10, 64); err == nil {
		essai.Rows = &lignes
	}
	attendues := "?"
	if c.Tables != nil {
		attendues = strconv.Itoa(*c.Tables)
	}
	rapport("verification", fmt.Sprintf("%d table(s) sur %s · %s ligne(s)", tables, attendues, l))
	if c.Tables != nil && tables < *c.Tables {
		return fmt.Errorf("%d tables sur %d après restauration", tables, *c.Tables)
	}
	if b.Check != "" {
		essai.Check = b.Check
		v, err := g.valeur(ctx, avec(psql, b.Check))
		if err != nil {
			return fmt.Errorf("requête témoin en échec : %v", err)
		}
		v = strings.TrimSpace(strings.SplitN(v, "\n", 2)[0])
		if len(v) > 200 {
			v = v[:200] + "…"
		}
		essai.CheckValue = g.masquer(v)
		rapport("verification", fmt.Sprintf("requête témoin : %s → %s", b.Check, essai.CheckValue))
	}
	return nil
}
