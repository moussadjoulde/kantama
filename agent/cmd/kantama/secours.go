package main

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"kantama/agent/internal/sauvegardes"
)

const aideSecours = `usage :
  kantama agent secours generer
      crée une paire de clés de secours : la clé PUBLIQUE va dans kantama.yaml (offsite.recovery_key),
      la clé PRIVÉE se garde hors du serveur (gestionnaire de mots de passe, coffre, papier).
  kantama agent secours dechiffrer COPIE.ksv [--sortie FICHIER] [--projet P --sauvegarde N]
      déchiffre une copie hors site avec la clé privée de secours, lue sur l'entrée standard
      (ou dans la variable KANTAMA_CLE_SECOURS) — jamais en argument, pour qu'elle ne reste pas
      dans l'historique. Projet et sauvegarde se déduisent du chemin …/<projet>/<sauvegarde>/<id>.ksv.
      Sortie : une archive pg_dump (format custom) ou un tar.gz, selon la sauvegarde.
`

func secours(args []string) error {
	if len(args) == 0 {
		return errors.New(aideSecours)
	}
	switch args[0] {
	case "generer":
		c, err := sauvegardes.NouvelleCleSecours()
		if err != nil {
			return err
		}
		fmt.Println("Clé PUBLIQUE de secours (à mettre dans kantama.yaml, offsite → recovery_key) :")
		fmt.Println("  " + c.PubliqueTexte())
		fmt.Println()
		fmt.Println("Clé PRIVÉE de secours — à garder HORS du serveur, elle seule ouvre les copies hors site :")
		fmt.Println("  " + c.Privee())
		fmt.Println()
		fmt.Println("Ne la collez ni dans Kantama, ni dans un ticket, ni dans le dépôt. Perdue, les copies sont illisibles.")
		return nil
	case "dechiffrer":
		return dechiffrerSecours(args[1:])
	}
	return errors.New(aideSecours)
}

func dechiffrerSecours(args []string) error {
	fs := flag.NewFlagSet("secours dechiffrer", flag.ContinueOnError)
	sortie := fs.String("sortie", "", "fichier déchiffré (défaut : COPIE.dechiffre)")
	projet := fs.String("projet", "", "projet (défaut : déduit du chemin)")
	nom := fs.String("sauvegarde", "", "nom de la sauvegarde (défaut : déduit du chemin)")
	var copie string
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		copie, args = args[0], args[1:]
	}
	if err := fs.Parse(args); err != nil {
		return err
	}
	if copie == "" && fs.NArg() == 1 {
		copie = fs.Arg(0)
	}
	if copie == "" {
		return errors.New(aideSecours)
	}
	abs, _ := filepath.Abs(copie)
	if *nom == "" {
		*nom = filepath.Base(filepath.Dir(abs))
	}
	if *projet == "" {
		*projet = filepath.Base(filepath.Dir(filepath.Dir(abs)))
	}
	texte := os.Getenv("KANTAMA_CLE_SECOURS")
	if texte == "" {
		fmt.Fprint(os.Stderr, "Clé privée de secours : ")
		l, err := bufio.NewReader(os.Stdin).ReadString('\n')
		if err != nil && l == "" {
			return errors.New("aucune clé lue sur l'entrée standard")
		}
		texte = l
	}
	cle, err := sauvegardes.LireCleSecours(texte)
	if err != nil {
		return err
	}
	in, err := os.Open(copie)
	if err != nil {
		return err
	}
	defer in.Close()
	d, err := sauvegardes.NouveauDechiffreur(in, cle, sauvegardes.ContexteSecours(*projet, *nom))
	if err != nil {
		return fmt.Errorf("%w (projet %q, sauvegarde %q : vérifiez --projet et --sauvegarde, et la clé)", err, *projet, *nom)
	}
	dest := *sortie
	if dest == "" {
		dest = strings.TrimSuffix(copie, ".ksv") + ".dechiffre"
	}
	out, err := os.OpenFile(dest, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	n, err := io.Copy(out, d)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(dest)
		return fmt.Errorf("déchiffrement interrompu (copie altérée ou mauvaise clé) : %w", err)
	}
	fmt.Fprintf(os.Stderr, "Copie déchiffrée et authentifiée : %s (%s)\n", dest, sauvegardes.Taille(n))
	return nil
}
