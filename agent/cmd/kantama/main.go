// Commande kantama : « kantama agent … » est l'agent installé sur chaque serveur.
//
// Lot 0 : identité, contrôle du manifeste, liste de confiance.
// Lot 1 : enrôlement auprès du serveur central, connexion sortante, reçus signés.
// Lot 3 : déploiement des services « app » (build sur le serveur, bascule kamal-proxy, retour N-1).
// Lot 4 : exécution des actions métier déclarées et de core.service.restart, sortie en direct.
// Lot 5 : sondes de santé et certificats des domaines, relevés depuis le serveur et envoyés au central.
// Lot 5 : variables et secrets chiffrés de bout en bout (core.secrets.apply), masqués dans les sorties.
// Lot 5 : sauvegardes chiffrées sur le serveur, restauration d'essai dans un conteneur jetable.
// Lot 6 : connecteurs Vercel, Cloudflare, Supabase, EAS et GitHub (jeton chiffré de bout en bout, API fixes).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/assistant"
	"kantama/agent/internal/central"
	"kantama/agent/internal/confiance"
	"kantama/agent/internal/connecteurs"
	"kantama/agent/internal/decouverte"
	"kantama/agent/internal/deploiement"
	"kantama/agent/internal/derive"
	"kantama/agent/internal/dns"
	"kantama/agent/internal/fichiers"
	"kantama/agent/internal/fumee"
	"kantama/agent/internal/garde"
	"kantama/agent/internal/horsligne"
	"kantama/agent/internal/hote"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/lecturesql"
	"kantama/agent/internal/majagent"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/observation"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/politique"
	"kantama/agent/internal/sauvegardes"
	"kantama/agent/internal/secrets"
	"kantama/agent/internal/securecode"
	"kantama/agent/internal/securite"
	"kantama/agent/internal/sondes"
	"kantama/agent/internal/suivi"
	"kantama/agent/internal/surveillancegit"
	"kantama/agent/internal/webauthn"
)

var version = "0.0.0-dev"

func dossierParDefaut() string {
	if runtime.GOOS == "linux" {
		return "/var/lib/kantama-agent"
	}
	if d, err := os.UserConfigDir(); err == nil {
		return filepath.Join(d, "kantama-agent")
	}
	return "kantama-agent"
}

const aide = `kantama agent — l'agent Kantama, installé sur chaque serveur (lot 1)

Commandes :
  kantama agent init        [--dossier D]   crée l'identité de l'agent (jamais écrasée)
  kantama agent empreinte   [--dossier D]   affiche l'empreinte à comparer lors de l'enrôlement
  kantama agent enroler     --central URL --code CODE [--dossier D] [--manifeste kantama.yaml]
                                            rattache ce serveur à votre espace (code à usage unique)
  kantama agent connecter   --central URL --manifeste FICHIER [--dossier D] [--port-http 80] [--port-https 443]
                                            connexion sortante : reçoit les ordres, renvoie des reçus signés,
                                            déploie les services « app » (ports publiés par kantama-proxy)
                                            [--sondes 30s] [--certificats public|local] [--certificats-intervalle 6h]
                                            sondes de santé (0 : aucune) et certificats des domaines déclarés
                                            [--sauvegardes 30s] planning des sauvegardes déclarées (0 : sur ordre seulement)
                                            [--connecteurs 5m] lecture des plateformes déclarées (0 : sur demande seulement)
                                            [--securite 10m] sécurité de l'hôte lue sans commande (0 : aucune)
                                            [--dns 10m] enregistrements DNS attendus, résolus depuis le serveur (0 : sur demande)
                                            [--derive 10m] [--derive-confirmation 30s] comparaison de l'état réel à l'état
                                            signé ; chaque écart part dans un avis signé (0 : aucune surveillance)
  kantama agent appliquer   FICHIER --manifeste kantama.yaml [--dossier D] [--recu CHEMIN]
                                            serveur coupé du central (formule Entreprise) : vérifie un ordre
                                            signé en différé, remis par fichier (.kantama-ordre), comme par la
                                            connexion, l'exécute, écrit le reçu signé (FICHIER.recu.json) ;
                                            « connecter » le remonte au central à son retour
  kantama agent confiance   [--dossier D]   liste les passkeys de confiance
  kantama agent politique   [--dossier D]   affiche la politique de l'agent (gels, plages horaires, règles)
  kantama agent manifeste   FICHIER         valide un kantama.yaml et affiche la liste fermée
  kantama agent decouvrir   [--compose-projet NOM] [--projet NOM] [--env production] [--ecrire FICHIER] [--json]
                                            propose un kantama.yaml d'après les projets Docker Compose du serveur
                                            (lecture seule ; le manifeste proposé est validé avant d'être montré)
  kantama agent secours     generer | dechiffrer COPIE.ksv
                                            clé de secours des copies hors site (créer la paire, relire une copie sans serveur)
  kantama agent version
`

func main() {
	if len(os.Args) < 3 || os.Args[1] != "agent" {
		fmt.Fprint(os.Stderr, aide)
		os.Exit(2)
	}
	cmd, args := os.Args[2], os.Args[3:]
	if cmd == "secours" {
		if err := secours(args); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	fs := flag.NewFlagSet(cmd, flag.ExitOnError)
	dossier := fs.String("dossier", dossierParDefaut(), "dossier d'état de l'agent")
	urlCentral := fs.String("central", "", "URL du serveur central (enroler, connecter)")
	code := fs.String("code", "", "code d'enrôlement à usage unique (enroler)")
	reprendre := fs.String("reprendre", "", "identifiant agt_… d'un enrôlement interrompu à reprendre avec la même identité, sans code (enroler)")
	cheminManifeste := fs.String("manifeste", "", "chemin de kantama.yaml (connecter ; enroler : lu pour les vérifications affichées dans la console)")
	portHTTP := fs.Int("port-http", 80, "port HTTP publié par kantama-proxy (connecter)")
	portHTTPS := fs.Int("port-https", 443, "port HTTPS publié par kantama-proxy, 0 pour aucun (connecter)")
	proxyNom := fs.String("proxy-nom", "", "nom du conteneur kamal-proxy (défaut kantama-proxy ; essais en parallèle)")
	reseau := fs.String("reseau", "", "réseau Docker partagé avec le proxy (défaut kantama)")
	surveillance := fs.Duration("surveillance", time.Minute, "intervalle de retrait des prévisualisations échues (connecter)")
	so := optionsSondes{}
	fs.DurationVar(&so.intervalle, "sondes", 30*time.Second, "intervalle des sondes de santé, 0 pour aucune (connecter)")
	fs.StringVar(&so.certificats, "certificats", "public", "où lire les certificats : public (domaine:443) ou local (kamal-proxy de ce serveur)")
	fs.DurationVar(&so.intervalleC, "certificats-intervalle", 6*time.Hour, "intervalle de relevé des certificats (connecter)")
	fs.DurationVar(&so.sauvegardes, "sauvegardes", 30*time.Second, "vérification du planning des sauvegardes, 0 pour sur ordre seulement (connecter)")
	fs.DurationVar(&so.mesures, "mesures", 30*time.Second, "intervalle du relevé des conteneurs du projet (docker stats, requêtes de kamal-proxy), 0 pour aucun (connecter)")
	fs.StringVar(&so.hoteRacine, "hote-racine", "/", "racine de l'hôte pour lire /proc et les disques (agent en conteneur : /host, monté en lecture seule)")
	fs.DurationVar(&so.dns, "dns", 10*time.Minute, "intervalle de la résolution des enregistrements DNS attendus (bloc dns), 0 pour sur demande seulement (connecter)")
	fs.DurationVar(&so.securite, "securite", 10*time.Minute, "intervalle du relevé de la sécurité de l'hôte (mises à jour, redémarrage, SSH, ufw), 0 pour aucun (connecter)")
	fs.DurationVar(&so.connecteurs, "connecteurs", 5*time.Minute, "intervalle de lecture des plateformes (connecteurs), 0 pour sur demande seulement (connecter)")
	fs.StringVar(&so.essaiConnecteurs, "essai-connecteurs", "", "ESSAIS SEULEMENT : serveur factice local des plateformes (exige KANTAMA_ESSAI)")
	fs.DurationVar(&so.derive, "derive", derive.IntervalleDefaut, "intervalle de la surveillance de la dérive, 0 pour aucune (connecter)")
	fs.DurationVar(&so.deriveConfirmation, "derive-confirmation", derive.ConfirmationDefaut, "délai avant de confirmer un écart nouveau (connecter)")
	fs.StringVar(&so.essaiHorloge, "essai-horloge-politique", "", "ESSAIS SEULEMENT : fichier qui contient un décalage en secondes de l'horloge de la politique (exige KANTAMA_ESSAI)")
	cheminRecu := fs.String("recu", "", "où écrire le reçu signé (appliquer ; défaut : FICHIER.recu.json)")
	// Étape 3 : découverte du kantama.yaml (lecture seule de Docker).
	dcProjet := fs.String("projet", "", "nom du projet Kantama proposé (decouvrir ; défaut : nom du projet compose)")
	dcEnv := fs.String("env", "production", "environnement proposé (decouvrir)")
	dcCompose := fs.String("compose-projet", "", "projet Docker Compose à décrire quand il y en a plusieurs (decouvrir)")
	dcEcrire := fs.String("ecrire", "", "écrit le manifeste proposé dans ce fichier, l'ancien gardé en .avant-decouverte (decouvrir)")
	dcJSON := fs.Bool("json", false, "sortie JSON : projets candidats et manifeste proposé (decouvrir)")
	// « appliquer FICHIER --manifeste … » : le fichier vient avant les options.
	var fichierOrdre string
	if cmd == "appliquer" && len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		fichierOrdre, args = args[0], args[1:]
	}
	_ = fs.Parse(args)
	pem := filepath.Join(*dossier, "identite.pem")

	var err error
	switch cmd {
	case "enroler":
		err = enroler(*dossier, pem, *urlCentral, *code, *reprendre, *cheminManifeste)
	case "connecter":
		err = connecter(*dossier, pem, *urlCentral, *cheminManifeste, *portHTTP, *portHTTPS, *proxyNom, *reseau, *surveillance, so, nil)
	case "appliquer":
		if fichierOrdre == "" && fs.NArg() == 1 {
			fichierOrdre = fs.Arg(0)
		}
		if fichierOrdre == "" {
			err = errors.New("usage : agent appliquer FICHIER --manifeste kantama.yaml [--dossier D] [--recu CHEMIN]")
			break
		}
		recu := *cheminRecu
		if recu == "" {
			recu = fichierOrdre + ".recu.json"
		}
		err = connecter(*dossier, pem, "", *cheminManifeste, *portHTTP, *portHTTPS, *proxyNom, *reseau, *surveillance, so, &demandeFichier{chemin: fichierOrdre, recu: recu})
	case "init":
		var id *identite.Identite
		id, err = identite.Creer(pem)
		if err == nil {
			fmt.Printf("Identité créée : %s\nEmpreinte : %s\n", pem, identite.AvecMots(id.Empreinte()))
		}
	case "empreinte":
		var id *identite.Identite
		id, err = identite.Charger(pem)
		if err == nil {
			// 1re ligne : l'hexadécimal seul (inchangé, lisible par un script) ; 2e : la même empreinte en 6 mots.
			fmt.Println(id.Empreinte())
			if m, e := identite.EnMots(id.Empreinte()); e == nil {
				fmt.Println(strings.Join(m, " "))
			}
		}
	case "confiance":
		var l *confiance.Liste
		l, err = confiance.Charger(filepath.Join(*dossier, "confiance.json"))
		if err == nil {
			if l.Taille() == 0 {
				fmt.Println("Aucune passkey de confiance : l'agent refusera tout ordre.")
			}
			for _, c := range l.Cles() {
				qui := "propriétaire"
				if c.Member != "" {
					qui = "membre " + c.Member
				}
				fmt.Printf("%s  alg=%d  %s  (%s)\n", c.ID, c.Alg, c.Label, qui)
			}
			for _, m := range l.Membres() {
				fmt.Printf("membre %s « %s » signe en : %s\n", m.ID, m.Name, strings.Join(m.Sign, ", "))
			}
		}
	case "politique":
		err = afficherPolitique(*dossier)
	case "decouvrir":
		err = decouvrir(*dcCompose, *dcProjet, *dcEnv, *dcEcrire, *dcJSON)
	case "manifeste":
		if fs.NArg() != 1 {
			err = errors.New("usage : agent manifeste FICHIER")
			break
		}
		err = afficherManifeste(fs.Arg(0))
	case "version":
		fmt.Println(version)
	default:
		fmt.Fprint(os.Stderr, aide)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "erreur :", err)
		os.Exit(1)
	}
}

func contexteInterruptible() (context.Context, context.CancelFunc) {
	return signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
}

func enroler(dossier, pem, url, code, reprendre, cheminManifeste string) error {
	if url == "" || (code == "" && reprendre == "") || (code != "" && reprendre != "") {
		return errors.New("usage : agent enroler --central URL --code CODE  (ou --reprendre agt_… pour un enrôlement interrompu)")
	}
	id, err := identite.Charger(pem)
	if errors.Is(err, os.ErrNotExist) {
		if reprendre != "" {
			return errors.New("reprise : identité de l'agent introuvable dans ce dossier ; reprendre exige l'identité d'origine")
		}
		id, err = identite.Creer(pem)
	}
	if err != nil {
		return err
	}
	fmt.Printf("Empreinte de cet agent : %s\nComparez-la avec celle affichée dans la console (les 6 mots ou les 16 caractères).\n", identite.AvecMots(id.Empreinte()))
	hote, _ := os.Hostname()
	ctx, annuler := contexteInterruptible()
	defer annuler()
	_, err = central.Enroler(ctx, central.OptionsEnrolement{
		Central: url, Code: code, Dossier: dossier, Identite: id,
		Hostname: hote, Version: version, OS: runtime.GOOS + "/" + runtime.GOARCH, Sortie: os.Stdout,
		Verifications: central.Verifier(ctx, cheminManifeste), Reprendre: reprendre,
	})
	return err
}

// optionsSondes : réglages des sondes (lot 5).
type optionsSondes struct {
	intervalle, intervalleC time.Duration
	certificats             string
	sauvegardes             time.Duration
	connecteurs             time.Duration // lot 6
	essaiConnecteurs        string        // lot 6 : essais seulement (boucle locale + KANTAMA_ESSAI)
	essaiHorloge            string        // lot I : essais seulement (KANTAMA_ESSAI) : décalage de l'horloge de la politique
	mesures                 time.Duration // écrans fidèles : relevé des conteneurs (0 : aucun)
	hoteRacine              string        // lot N1 : racine de l'hôte (/proc, statfs)
	securite                time.Duration // lot N9 : relevé de la sécurité de l'hôte
	dns                     time.Duration // lot N10 : résolution des enregistrements DNS attendus
	derive                  time.Duration // lot K : surveillance de la dérive (0 : aucune)
	deriveConfirmation      time.Duration // lot K : délai de confirmation d'un écart nouveau
}

// demandeFichier (lot G) : « appliquer » monte l'agent comme « connecter » (mêmes vérifications, même
// exécuteur), mais n'ouvre aucune connexion ni aucune boucle : il traite un fichier puis s'arrête.
type demandeFichier struct {
	chemin, recu string
}

func connecter(dossier, pem, url, cheminManifeste string, portHTTP, portHTTPS int, proxyNom, reseau string, surveillance time.Duration, so optionsSondes, fichier *demandeFichier) error {
	if so.certificats != "public" && so.certificats != "local" {
		return errors.New("--certificats : public ou local")
	}
	if cheminManifeste == "" {
		return errors.New("usage : agent connecter --central URL --manifeste FICHIER")
	}
	var basesConnecteurs map[string]string // nil : adresses de production, fixes
	if so.essaiConnecteurs != "" {
		b, err := connecteurs.BasesEssai(so.essaiConnecteurs)
		if err != nil {
			return err
		}
		basesConnecteurs = b
		fmt.Printf("ESSAI : les connecteurs visent le serveur factice %s, pas les vraies plateformes.\n", so.essaiConnecteurs)
	}
	id, err := identite.Charger(pem)
	if err != nil {
		return err
	}
	etat, err := central.ChargerEtat(dossier)
	if err != nil {
		return err
	}
	if url != "" && strings.TrimRight(url, "/") != strings.TrimRight(etat.Central, "/") {
		// Changement de domaine principal : la nouvelle adresse n'est retenue que si le central qui y répond reconnaît
		// cet agent (défi signé par son identité). Sinon (autre central, faute de frappe) : refus, rien n'est changé.
		if err := central.Reconnait(context.Background(), url, id, etat.AgentID, version); err != nil {
			return fmt.Errorf("cet agent est enrôlé auprès de %s ; %s ne le reconnaît pas (%v) : adresse inchangée", etat.Central, url, err)
		}
		ancien := etat.Central
		etat.Central = url
		if err := central.EnregistrerEtat(dossier, etat); err != nil {
			return err
		}
		fmt.Printf("Adresse du central changée : %s → %s (ce central reconnaît l'agent %s).\n", ancien, url, etat.AgentID)
	}
	m, err := manifeste.Charger(cheminManifeste)
	if err != nil {
		return err
	}
	l, err := confiance.Charger(filepath.Join(dossier, central.FichierConfiance))
	if err != nil {
		return err
	}
	if l.Taille() == 0 {
		return errors.New("aucune passkey de confiance : l'agent refuserait tout ordre")
	}
	resume, err := central.Resumer(cheminManifeste, m)
	if err != nil {
		return err
	}
	historique := &garde.Historique{Chemin: filepath.Join(dossier, garde.Fichier)}
	etatProjet := garde.ChargerEtat(dossier)
	// Lot D : espace résilié (core.space.close) → plus aucun ordre accepté, sauf la réouverture signée.
	etatEspace := garde.ChargerEspace(dossier)
	if ferme, par := etatEspace.FermePar(); ferme {
		fmt.Printf("Espace Kantama résilié (ordre %s) : cet agent refusera tout ordre, sauf une réouverture signée.\n", par)
	}
	// Lot I : politique de l'agent (gel, plages, règles), relue à chaque ordre, quel que soit le transport.
	regles := politique.Charger(dossier)
	if so.essaiHorloge != "" {
		if os.Getenv(connecteurs.VariableEssai) == "" {
			return fmt.Errorf("--essai-horloge-politique est réservé aux essais (%s doit être posé)", connecteurs.VariableEssai)
		}
		chemin := so.essaiHorloge
		regles.Decalage = func() time.Duration {
			data, err := os.ReadFile(chemin)
			if err != nil {
				return 0
			}
			n, _ := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64)
			return time.Duration(n) * time.Second
		}
		fmt.Printf("ESSAI : l'horloge de la politique est décalée d'après %s (jamais en production).\n", chemin)
	}
	if _, err := regles.Lire(); err != nil {
		fmt.Printf("Politique illisible (%s) : cet agent refusera tout ordre jusqu'à ce qu'une politique signée la remplace.\n", politique.Fichier)
	}
	// Lot G : anti-rejeu écrit sur le disque, partagé entre la connexion et « appliquer ».
	via := ordre.ViaConnexion
	if fichier != nil {
		via = ordre.ViaFichier
	}
	// Lot L : oppositions aux ordres d'urgence, écrites sur le disque, partagées entre les processus.
	oppositions := ordre.NouvellesOppositions(dossier)
	v := ordre.Nouveau(ordre.Options{Agent: id.Empreinte(), Manifeste: m, Confiance: l, Politique: etat.Policy.Webauthn(), Demarrage: time.Now(), Historique: historique, Espace: etatEspace,
		Registre: ordre.NouveauRegistre(dossier), Via: via, Regles: regles, Oppositions: oppositions})
	ctx, annuler := contexteInterruptible()
	defer annuler()
	opts := central.OptionsConnexion{
		Etat: etat, Identite: id, Version: version, Verifieur: v, Sortie: os.Stdout,
		Inventaire: func(ctx context.Context) ([]central.Service, central.ResumeManifeste) {
			return central.ServicesDocker(ctx), resume
		},
		HorsLigne: horsligne.NouvelleBoite(dossier),
	}
	// Lot 4 : actions métier et core.service.restart, exécutées dans les services (argv, jamais de shell).
	// Les chemins compose relatifs partent du dossier de kantama.yaml.
	base, err := filepath.Abs(filepath.Dir(cheminManifeste))
	if err != nil {
		return err
	}
	// Lot 5 : clé de chiffrement (créée à la première connexion d'un agent déjà enrôlé), annoncée signée.
	cle, creee, err := secrets.ChargerOuCreer(filepath.Join(dossier, secrets.FichierCle))
	if err != nil {
		return err
	}
	if creee {
		fmt.Printf("Clé de chiffrement des secrets créée (%s).\n", secrets.FichierCle)
	}
	fmt.Printf("Clé de chiffrement : %s (annoncée signée par l'agent %s).\n", identite.Groupee(cle.ID()), identite.Groupee(id.Empreinte()))
	magasin := &secrets.Magasin{Dossier: dossier, Manifeste: m, Base: base, Externes: secrets.ExternesCompose(base)}
	// Surcouche compose des variables Kantama : réécrite au démarrage (manifeste peut-être changé depuis le dernier lot).
	if err := magasin.EcrireSurcouches(); err != nil {
		fmt.Fprintf(os.Stderr, "Surcouche compose des variables : %v\n", err)
	}
	opts.CleChiffrement, opts.CleChiffrementSignature = cle.Annoncer(id)
	opts.Variables = func() any { return magasin.Inventorier() }
	// Étape 3 : services Docker observés non déclarés et kantama.yaml proposé (lecture seule, aucune valeur de variable).
	dec := &decouverte.Suivi{Lecteur: &decouverte.Lecteur{}, Manifeste: m, Base: base}
	opts.Decouverte = func() any { return dec.Inventaire() }
	// La découverte se lit APRÈS l'inventaire de connexion : dès qu'elle aboutit (ou change), l'inventaire repart.
	demande := make(chan struct{}, 1)
	dec.Changee = func() {
		select {
		case demande <- struct{}{}:
		default: // un renvoi est déjà demandé
		}
	}
	opts.InventaireDemande = demande

	// Lot H : la file d'envoi de la connexion est écrite sur le disque (relue au démarrage, effacée à l'accusé du
	// central) ; `appliquer` garde la sienne en mémoire (son rapport a sa propre boîte, hors-ligne/).
	boite := central.NouvelleBoite()
	if fichier == nil {
		boite, err = central.OuvrirBoite(filepath.Join(dossier, central.DossierFile))
		if err != nil {
			return fmt.Errorf("file d'envoi : %w", err)
		}
		if e := boite.Etat(); e.Attente > 0 {
			fmt.Printf("File d'envoi : %d élément(s) en attente depuis une coupure (dont %d signé(s)) ; ils partiront à la connexion.\n", e.Attente, e.Signes)
		}
	}
	opts.EtatProjet = func() any { return etatProjet.Lire() }
	opts.EtatEspace = func() any { return etatEspace.Lire() }
	// Un projet retiré (core.project.remove) ne remonte plus ni mesures ni sondes.
	posterSiActif := func(msg map[string]any) {
		if r, _ := etatProjet.Lire()["removed"].(bool); !r {
			boite.Poster(msg)
		}
	}
	opts.Confiance = func() any { return l.Resume() }
	opts.Politique = func() any { return regles.Inventaire(time.Now()) }
	ex := &central.Executeur{Identite: id, Boite: boite, Sortie: os.Stdout, Confiance: l, Envs: m.Environments, RPPrincipal: etat.Policy.RPID, Projet: etatProjet, Garde: historique, Espace: etatEspace,
		Politique: regles, Catalogue: m.Catalogue(), Rejuger: v.Rejuger, Oppositions: oppositions, Registre: v.Registre(),
		Coffre: &secrets.Coffre{Cle: cle, Magasin: magasin, Agent: id.Empreinte()},
		Actions: &actions.Executant{Manifeste: m, Base: base, Cmd: actions.Systeme{},
			Secrets: magasin.Valeurs, FichierVariables: magasin.Fichier, Surcouche: magasin.SurcoucheExistante}}
	// Mise à jour de l'agent (core.agent.update) : le binaire en cours, liens résolus, servi par le central.
	if bin, err := os.Executable(); err == nil {
		if reel, err := filepath.EvalSymlinks(bin); err == nil {
			bin = reel
		}
		manif, _ := filepath.Abs(cheminManifeste)
		ex.MiseAJour = &majagent.MiseAJour{Central: etat.Central, Binaire: bin, Version: version, Manifeste: manif}
	}
	if len(m.ServicesDeployables()) > 0 {
		moteur := &deploiement.Moteur{Dossier: dossier, Manifeste: m, Cmd: deploiement.Systeme{Env: []string{"DOCKER_BUILDKIT=1", "GIT_TERMINAL_PROMPT=0"}},
			PortHTTP: portHTTP, PortHTTPS: portHTTPS, Proxy: proxyNom, ReseauDocker: reseau, FichierVariables: magasin.FichierExistant}
		ex.Moteur = moteur
		ex.Actions.EnLigne = moteur.EnLigne // actions d'un service « app » : dans son conteneur en ligne
		opts.Deploiements = func(ctx context.Context, rafraichir bool) any { return moteur.Etats(ctx, rafraichir) }
		if len(m.ServicesPrevisualisables()) > 0 {
			opts.Previsualisations = func(ctx context.Context) any { return moteur.Previsualisations(ctx) }
			// Prévisualisations échues : retirées par l'agent lui-même, signalées par un avis signé.
			if fichier == nil {
				go ex.Surveiller(ctx, surveillance)
			}
		}
	}
	// Déploiement compose (bloc source) : le clone de travail du projet compose, placé sur un commit signé puis
	// reconstruit par Docker Compose avec les fichiers et env_file du manifeste ; gestes après déploiement = actions
	// déclarées, exécutées comme elles (argv dans le service).
	if m.Source != nil {
		pile := &deploiement.Pile{Manifeste: m, Base: base, Dossier: dossier, Surcouche: magasin.SurcoucheExistante,
			Cmd: deploiement.Systeme{Env: []string{"GIT_TERMINAL_PROMPT=0", "DOCKER_BUILDKIT=1", "BUILDKIT_PROGRESS=plain", "COMPOSE_ANSI=never"}}}
		pile.Geste = ex.GesteDeclare(m.Catalogue())
		ex.Pile = pile
		opts.Source = func(ctx context.Context, rafraichir bool) any { return pile.Etat(ctx, rafraichir) }
		// Tests de fumée (source.smoke) : après chaque déploiement réussi, et à la demande (« smoke_check »).
		if sm := m.Source.Smoke; sm != nil {
			ex.Fumee = &fumee.Lanceur{Version: version}
			noms := make([]string, 0, len(sm.Checks))
			for _, c := range sm.Checks {
				noms = append(noms, c.Name)
			}
			opts.FumeeEtat = func() any { return map[string]any{"checks": noms} }
			opts.VerifierFumee = func(ctx context.Context) map[string]any {
				rep := ex.LancerFumee(ctx, nil)
				if rep == nil {
					return nil
				}
				commit, _ := pile.CommitDeploye(ctx)
				return map[string]any{"type": "smoke_report", "commit": commit, "report": rep}
			}
		}
	}
	// Lot 5 : sauvegardes déclarées (bloc backups) : chiffrées pour la clé de l'agent, gardées sur place.
	if len(m.Backups) > 0 {
		g := &sauvegardes.Gestionnaire{Dossier: dossier, Manifeste: m, Base: base, Cle: cle, Agent: id.Empreinte(), Cmd: sauvegardes.Systeme{},
			Masquer: func(s string) string { return actions.Masquer(actions.MasquerValeurs(s, magasin.Valeurs())) },
			// Copies hors site : la clé secrète du stockage S3 est une variable Kantama (page Variables).
			Secret: magasin.Valeur}
		if ex.Moteur != nil {
			g.EnLigne = ex.Moteur.EnLigne
		}
		ex.Sauvegardes = g
		opts.Sauvegardes = func() any { return g.Inventorier() }
	}
	// Lot 6 : connecteurs de plateformes. Le jeton est lu dans les variables chiffrées de bout en bout ;
	// l'agent appelle lui-même l'API fixe du fournisseur, en sortie.
	if len(m.Connectors) > 0 {
		g := &connecteurs.Gestionnaire{Manifeste: m, Client: &connecteurs.Client{Bases: basesConnecteurs, Version: version}, Jeton: magasin.Valeur}
		ex.Connecteurs = g
		opts.Connecteurs = func() any { return g.Inventorier() }
		opts.Rafraichir = func(ctx context.Context) { g.Lire(ctx, true) }
	}
	opts.Boite = boite
	opts.Accepte, opts.Reserver, opts.Liberer = ex.Lancer, ex.Reserver, ex.Liberer
	// Lot J : procédures (empreintes annoncées) ; ordres planifiés gardés sur le disque et exécutés à leur heure par la
	// connexion seule (`appliquer` les refuse : un ordre planifié ne passe pas par fichier).
	procs := central.Procedures(m)
	opts.Procedures = func() any { return procs }
	if fichier == nil {
		planifies, err := central.OuvrirPlanifies(dossier)
		if err != nil {
			return fmt.Errorf("file des ordres planifiés : %w", err)
		}
		ex.Planifies = planifies
		opts.Planifies = func() any { return planifies.Inventaire() }
		if n := len(planifies.Lister()); n > 0 {
			fmt.Printf("%d ordre(s) planifié(s) en attente sur le disque ; chacun s'exécutera à son heure signée.\n", n)
		}
	}
	if len(m.ServicesSondables()) > 0 {
		ex.Sondes = func() []sondes.Cible {
			c := sondes.Cibles(m, base, func(env, service string) bool { return ex.Moteur != nil && ex.Moteur.EnLigne(env, service) != "" }, portHTTP, portHTTPS)
			return c
		}
	}
	// Lot 5 : sondes de santé et certificats, envoyés au central par la même file (non signés : informatifs).
	if so.intervalle > 0 && fichier == nil {
		sd := &sondes.Sondeur{Manifeste: m, Base: base, PortHTTP: portHTTP, PortHTTPS: portHTTPS, Intervalle: so.intervalle, IntervalleC: so.intervalleC, Envoyer: posterSiActif}
		if ex.Moteur != nil {
			sd.EnLigne = func(env, service string) bool { return ex.Moteur.EnLigne(env, service) != "" }
		}
		if so.certificats == "local" && portHTTPS > 0 {
			sd.AdresseTLS = sondes.AdresseLocale(portHTTPS)
		}
		go sd.Tourner(ctx)
	}
	// Écrans fidèles : mesures des conteneurs (et requêtes vues par kamal-proxy), journaux à la
	// demande, carte du projet. Lecture seule ; rien de ce qui part n'est un secret (journaux masqués).
	obs := &observation.Observateur{Manifeste: m, Base: base, Docker: observation.Systeme{}, Envoyer: posterSiActif,
		Masquer: func(s string) string { return actions.Masquer(actions.MasquerValeurs(s, magasin.Valeurs())) },
		Hote:    &hote.Lecteur{Racine: so.hoteRacine}}
	if ex.Moteur != nil {
		obs.Proxy = proxyNom
		if obs.Proxy == "" {
			obs.Proxy = deploiement.ConteneurProxy
		}
	}
	opts.Topologie = func(ctx context.Context) any { return obs.Topologie(ctx) }
	opts.Journaux = func(ctx context.Context, brute json.RawMessage) map[string]any {
		var d observation.Demande
		if json.Unmarshal(brute, &d) != nil {
			return map[string]any{"type": "logs", "error": "demande illisible"}
		}
		return obs.Journaux(ctx, d)
	}
	if so.mesures > 0 && fichier == nil {
		go obs.Tourner(ctx, so.mesures)
	}
	// Lot N10 : enregistrements DNS attendus, résolus depuis le serveur (seuls les noms déclarés).
	if m.DNS != nil && fichier == nil {
		vdns := &dns.Verificateur{Manifeste: m}
		opts.DNS = func(ctx context.Context) map[string]any {
			return map[string]any{"type": "dns_report", "report": vdns.Verifier(ctx)}
		}
		if so.dns > 0 {
			go func() {
				t := time.NewTicker(so.dns)
				defer t.Stop()
				for {
					posterSiActif(opts.DNS(ctx))
					select {
					case <-ctx.Done():
						return
					case <-t.C:
					}
				}
			}()
		}
	}
	// Lot N9 : sécurité de l'hôte, lue sans aucune commande (fichiers d'apt, reboot-required, auth.log, sshd_config, ufw).
	if so.securite > 0 && fichier == nil {
		lsec := &securite.Lecteur{Racine: so.hoteRacine}
		opts.Securite = func() map[string]any { return map[string]any{"type": "host_security", "report": lsec.Lire()} }
		go func() {
			t := time.NewTicker(so.securite)
			defer t.Stop()
			for {
				posterSiActif(opts.Securite())
				select {
				case <-ctx.Done():
					return
				case <-t.C:
				}
			}
		}()
	}
	// Lot N6 : console de base de données en lecture seule (transaction READ ONLY dans le conteneur postgres déclaré).
	if len(m.Databases) > 0 {
		lsql := &lecturesql.Lecteur{Manifeste: m, Base: base,
			Masquer: func(s string) string { return actions.Masquer(actions.MasquerValeurs(s, magasin.Valeurs())) }}
		opts.LireSQL = func(ctx context.Context, brute json.RawMessage) map[string]any {
			var d lecturesql.Demande
			if json.Unmarshal(brute, &d) != nil {
				return map[string]any{"type": "sql", "error": "demande illisible"}
			}
			return lsql.Lire(ctx, d)
		}
		opts.Bases = func() any { return lecturesql.Declarations(m) }
	}
	// Lot N8 : fichiers de configuration (lecture masquée à la demande ; core.config.apply : écrit, testé, rechargé, ou remis).
	if len(m.ConfigFiles) > 0 {
		gf := &fichiers.Gestionnaire{Manifeste: m, Dossier: dossier, Actions: ex.Actions, Secrets: magasin.Valeurs}
		ex.Fichiers = gf
		opts.Fichiers = func() any { return gf.Inventaire() }
		opts.LireFichier = func(_ context.Context, brute json.RawMessage) map[string]any {
			var d fichiers.Demande
			if json.Unmarshal(brute, &d) != nil {
				return map[string]any{"type": "config", "error": "demande illisible"}
			}
			return gf.LireDemande(d)
		}
	}
	// Lot N3 : interrupteurs signés (maintenance, coupure d'une fonction) ; leur état part dans l'inventaire.
	if len(m.Switches) > 0 {
		ex.Interrupteurs = m
		opts.Interrupteurs = func(ctx context.Context) any { return ex.EtatsInterrupteurs(ctx, m) }
	}
	// Lot N2 : pile de suivi du serveur (Prometheus, Loki, GlitchTip, Uptime Kuma, Umami), lue ici, en local seulement.
	if len(m.Observability) > 0 && fichier == nil {
		lect := &suivi.Lecteur{Manifeste: m, Jeton: magasin.Valeur, Docker: observation.Systeme{}, Envoyer: posterSiActif,
			Masquer: func(s string) string { return actions.Masquer(actions.MasquerValeurs(s, magasin.Valeurs())) }}
		opts.ChercherLoki = func(ctx context.Context, brute json.RawMessage) map[string]any {
			var d suivi.Demande
			if json.Unmarshal(brute, &d) != nil {
				return map[string]any{"type": "loki", "error": "demande illisible"}
			}
			return lect.Chercher(ctx, d)
		}
		opts.ActualiserSuivi = lect.Actualiser
		ex.Suivi = func() { lect.Actualiser(ctx) }
		go lect.Tourner(ctx)
	}
	// Lot K : dérive. La référence est reprise après chaque ordre exécuté (y compris par « appliquer ») ; les passages
	// (et l'analyse des vulnérabilités, si un outil local est déclaré) ne tournent qu'avec la connexion.
	surveillant := &derive.Surveillant{Dossier: dossier, Manifeste: m, CheminManifeste: cheminManifeste, Base: base, EnService: resume.SHA256,
		Docker: observation.Systeme{}, Git: derive.GitSysteme{}, Identite: id, Envoyer: boite.Poster, Occupe: ex.Occupe, Confirmation: so.deriveConfirmation,
		Intervalle: so.derive, Sortie: os.Stdout, DemarrageMachine: derive.DemarrageLinux}
	if so.derive > 0 {
		ex.Derive = surveillant
	}
	if fichier != nil {
		return appliquerFichier(opts, ex, fichier)
	}
	// Après chaque exécution, l'inventaire repart : la console voit la nouvelle version en ligne.
	ex.Fin = func() { boite.Poster(opts.MessageInventaire(ctx, false)) }
	// Planning des sauvegardes : chaque opération planifiée part dans un avis signé (puis un inventaire).
	if ex.Sauvegardes != nil && so.sauvegardes > 0 {
		ex.Sauvegardes.Change = func() { boite.Poster(opts.MessageInventaire(ctx, false)) }
		go ex.Sauvegardes.Tourner(ctx, so.sauvegardes, ex.AvisSauvegardes)
	}
	if ex.Connecteurs != nil && so.connecteurs > 0 {
		go ex.Connecteurs.Tourner(ctx, so.connecteurs, func() { boite.Poster(opts.MessageInventaire(ctx, false)) })
	}
	// Déploiement compose : `git fetch` périodique (source.fetch_every) ; un nouvel inventaire part quand la branche bouge.
	if ex.Pile != nil {
		go ex.Pile.Tourner(ctx, func() { boite.Poster(opts.MessageInventaire(ctx, false)) })
	}
	// Lot J : l'agent attend lui-même l'heure de ses ordres planifiés, connecté ou non.
	go ex.Planifier(ctx, time.Second)
	if ex.Derive != nil {
		surveillant.Fin = func() { boite.Poster(opts.MessageInventaire(ctx, false)) }
		if a := derive.NouvellesAnalyses(m); a != nil {
			a.Sortie = func(format string, x ...any) { fmt.Printf(format, x...) }
			surveillant.Analyses = a
			go a.Tourner(ctx)
		}
		opts.Derive = func() any { return surveillant.Inventaire() }
		opts.Images = func() any { return surveillant.Images() }
		opts.VerifierDerive = func() {
			go func() {
				surveillant.Passer(ctx)
				boite.Poster(opts.MessageInventaire(ctx, false))
			}()
		}
		go surveillant.Tourner(ctx)
	}
	// SecureCode (lot 1) : analyse de sécurité des images et du code (Trivy en conteneur, lecture seule), seulement si
	// kantama.yaml déclare `security: {scan: true}`. Les images sont celles des conteneurs en marche au moment de
	// l'analyse (lues par l'analyseur lui-même), pas la liste de la surveillance de la dérive, qui peut dater.
	// Assistant de diagnostic (lot 1) : seulement si kantama.yaml déclare `assistant:` ; la clé de l'API Anthropic est
	// une variable Kantama (cible « assistant »), lue ici et jamais envoyée au central. Lecture seule : il n'exécute rien.
	if m.AssistantActif() && fichier == nil {
		as := &assistant.Assistant{Manifeste: m, Dossier: dossier, Cle: magasin.Valeur, Valeurs: magasin.Valeurs,
			Masquer: actions.Masquer,
			Journaux: func(ctx context.Context, services []string, n int) []string {
				rep := obs.Journaux(ctx, observation.Demande{Services: services, Limite: n})
				lignes, _ := rep["lines"].([]observation.Ligne)
				sortie := make([]string, 0, len(lignes))
				for _, l := range lignes {
					sortie = append(sortie, fmt.Sprintf("%s [%s] %s", time.UnixMilli(l.At).UTC().Format("2006-01-02 15:04:05"), l.Niveau, l.Texte))
				}
				return sortie
			},
			Etat: func(ctx context.Context) any { return obs.Topologie(ctx).Conteneurs }}
		opts.AssistantEtat = func() any {
			cfg := m.Assistant
			_, cle := magasin.Valeur(cfg.Env, manifeste.CibleAssistant, cfg.Anthropic)
			return map[string]any{"enabled": true, "key_set": cle, "env": cfg.Env, "variable": cfg.Anthropic,
				"daily_limit": cfg.Limite(), "remaining": as.Restant(), "model": assistant.Modele}
		}
		opts.Diagnostiquer = func(ctx context.Context, brute json.RawMessage) map[string]any {
			var d assistant.Demande
			if json.Unmarshal(brute, &d) != nil {
				return map[string]any{"type": "diagnostic_result", "status": "error", "error_code": "bad_request", "error": "demande illisible"}
			}
			rep := as.Traiter(ctx, d)
			go boite.Poster(opts.MessageInventaire(ctx, false)) // quota restant à jour dans la console
			return rep
		}
	}
	if an := securecode.Nouveau(m, base, dossier); an != nil {
		an.Sortie = func(format string, x ...any) { fmt.Printf(format, x...) }
		opts.SecuriteEtat = func() any { return an.Etat() }
		opts.AnalyserSecurite = func() {
			an.Demander()
			go boite.Poster(opts.MessageInventaire(ctx, false)) // « en cours » visible dans la console
		}
		go an.Tourner(ctx, func(msg map[string]any) {
			boite.Poster(msg)
			boite.Poster(opts.MessageInventaire(ctx, false))
		})
	}
	// Déploiement préparé à partir de Git (source.watch) : la branche est suivie sur GitHub avec le jeton du connecteur
	// (il reste sur ce serveur). Le central reçoit la proposition (commit, CI, services) ; rien ne se déploie sans
	// signature : l'ordre se prépare au clic dans la console.
	if m.Source != nil && m.Source.Watch != nil && ex.Pile != nil && fichier == nil {
		sg := &surveillancegit.Suivi{Manifeste: m, Base: base, Jeton: magasin.Valeur, Deploye: ex.Pile.CommitDeploye,
			Client: &connecteurs.Client{Bases: basesConnecteurs, Version: version}, Envoyer: posterSiActif,
			Dire: func(format string, x ...any) { fmt.Printf(format, x...) }}
		go sg.Tourner(ctx)
	}
	defer ex.Attendre()
	err = central.Connecter(ctx, opts)
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}

// appliquerFichier (lot G) : vérifie et exécute un ordre remis par fichier, écrit le reçu signé pour
// l'exploitant et le dépose dans la boîte « à remonter ». Code de sortie non nul si l'ordre est refusé.
func appliquerFichier(opts central.OptionsConnexion, ex *central.Executeur, d *demandeFichier) error {
	f, err := horsligne.Lire(d.chemin)
	if err != nil {
		return err
	}
	fmt.Printf("Ordre %s · %s · %s · %s, valable jusqu'au %s (d'après le fichier ; l'agent relit les octets signés).\n",
		f.OrderID, f.Action, f.Project, f.Env, time.Unix(f.ExpiresAt, 0).Format("2006-01-02 15:04:05 MST"))
	ex.Fin = nil
	r, recu, err := central.AppliquerFichier(opts, ex, f)
	if err != nil {
		return err
	}
	if err := opts.HorsLigne.Deposer(r); err != nil {
		return fmt.Errorf("reçu signé, mais impossible à garder pour le central : %w", err)
	}
	if err := horsligne.Ecrire(d.recu, r); err != nil {
		return fmt.Errorf("reçu signé gardé pour le central, mais non écrit dans %s : %w", d.recu, err)
	}
	fmt.Printf("Reçu signé écrit dans %s ; il remontera au central à la prochaine connexion.\n", d.recu)
	if recu.Status != "accepted" {
		return fmt.Errorf("ordre refusé par l'agent : %s", recu.Reason)
	}
	if r.Result != "" {
		var res central.Resultat
		if octets, err := webauthn.Decoder64(r.Result); err == nil && json.Unmarshal(octets, &res) == nil && res.Status != "succeeded" {
			return fmt.Errorf("ordre exécuté, en échec : %s", res.Reason)
		}
	}
	return nil
}

// afficherPolitique : la politique telle que l'agent l'applique (lot I).
func afficherPolitique(dossier string) error {
	e := politique.Charger(dossier)
	p, err := e.Lire()
	if err != nil {
		return fmt.Errorf("%s : %w ; l'agent refuse tout ordre hors gouvernance et gestes de secours", politique.Fichier, err)
	}
	loc, _ := time.LoadLocation(p.Timezone)
	if loc == nil {
		loc = time.UTC
	}
	t := time.Now().Unix()
	fmt.Printf("Fuseau : %s\n", p.Timezone)
	for _, g := range p.Freezes {
		etat := "terminé"
		if g.Until > t {
			etat = "ACTIF"
		}
		fmt.Printf("Gel %-12s jusqu'au %s (%s) — %s\n", g.Env, politique.DateLocale(g.Until, loc), etat, g.Reason)
	}
	for _, w := range p.Windows {
		fmt.Printf("Plage %-12s %s\n", w.Env, politique.ResumePlages([]politique.Plage{w}))
	}
	for _, r := range p.Rules {
		if r.Deny {
			fmt.Printf("Règle %-12s %s : interdite\n", r.Env, r.Action)
		} else {
			fmt.Printf("Règle %-12s %s : %d membres distincts\n", r.Env, r.Action, r.MinSigners)
		}
	}
	if len(p.Freezes)+len(p.Windows)+len(p.Rules) == 0 {
		fmt.Println("Aucun gel, aucune plage horaire, aucune règle.")
	}
	if u := p.Emergency; u != nil {
		// Lot L : accès d'urgence prévu par la politique signée.
		qui := "tout gestionnaire"
		if len(u.Members) > 0 {
			qui = strings.Join(u.Members, ", ")
		}
		fmt.Printf("Urgence en %s : %d gestionnaires distincts (%s), carence %s, fenêtre %s, franchit %s\n", strings.Join(u.Envs, ", "), u.Signers, qui,
			politique.Duree(u.Delay), politique.Duree(u.Duration), strings.Join(u.Bypass, ", "))
	} else {
		fmt.Println("Aucun accès d'urgence : un ordre d'urgence est refusé.")
	}
	fmt.Printf("Toujours permis : la gouvernance, l'état du projet et les gestes de secours (%s).\n", strings.Join(politique.Secours, ", "))
	return nil
}

func afficherManifeste(chemin string) error {
	m, err := manifeste.Charger(chemin)
	if err != nil {
		return err
	}
	fmt.Printf("Projet %s — environnements %v — %d service(s)\nListe fermée :\n", m.Project.Name, m.Environments, len(m.Services))
	c := m.Catalogue()
	ids := make([]string, 0, len(c))
	for id := range c {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		a := c[id]
		fmt.Printf("  %-24s %-6s %s\n", id, a.Level, a.Label)
	}
	// Lot J : procédures, avec l'empreinte que l'ordre signé doit porter.
	for _, p := range m.Procedures {
		niveau, membres := manifeste.NiveauProcedure(p, c, m.Environments[0])
		fmt.Printf("Procédure %s — %s (%s, %d membre(s)) — empreinte %s\n", p.ID, p.Label, niveau, membres, p.Empreinte())
		for i, e := range p.Steps {
			fmt.Printf("  %d. %-24s fixés : %v\n", i+1, e.Action, e.Fixes())
		}
	}
	return nil
}

// decouvrir (étape 3) : propose un kantama.yaml d'après les projets Docker Compose du serveur. Lecture seule.
func decouvrir(composeProjet, projet, env, ecrire string, enJSON bool) error {
	ctx, annuler := contexteInterruptible()
	defer annuler()
	l := &decouverte.Lecteur{}
	pr, ps, err := l.Decouvrir(ctx, composeProjet, projet, env)
	if errors.Is(err, decouverte.ErrPlusieurs) && !enJSON && terminal() {
		fmt.Fprintln(os.Stderr, "Plusieurs projets Docker Compose sur ce serveur :")
		for i, p := range ps {
			fmt.Fprintf(os.Stderr, "  %d. %s (%s)\n", i+1, p.Nom, p.Etat)
		}
		fmt.Fprint(os.Stderr, "Numéro du projet à décrire : ")
		var n int
		if _, e := fmt.Fscan(os.Stdin, &n); e != nil || n < 1 || n > len(ps) {
			return errors.New("choix invalide")
		}
		pr, _, err = l.Decouvrir(ctx, ps[n-1].Nom, projet, env)
	}
	if enJSON {
		candidats := []map[string]any{}
		for _, p := range ps {
			candidats = append(candidats, map[string]any{"nom": p.Nom, "etat": p.Etat, "fichiers": p.Fichiers})
		}
		sortie := map[string]any{"projets": candidats}
		if err != nil {
			sortie["erreur"] = err.Error()
		} else {
			sortie["proposition"] = pr
		}
		b, _ := json.MarshalIndent(sortie, "", "  ")
		fmt.Println(string(b))
		if err != nil {
			os.Exit(3)
		}
		return nil
	}
	if err != nil {
		if errors.Is(err, decouverte.ErrPlusieurs) {
			noms := []string{}
			for _, p := range ps {
				noms = append(noms, p.Nom)
			}
			return fmt.Errorf("%w (%s)", err, strings.Join(noms, ", "))
		}
		return err
	}
	fmt.Fprintf(os.Stderr, "Projet %s (compose %s) : %d service(s) [%s]", pr.Projet, pr.Compose, len(pr.Services), strings.Join(pr.Services, ", "))
	if len(pr.Sauvegardes) > 0 {
		fmt.Fprintf(os.Stderr, ", sauvegarde(s) %s", strings.Join(pr.Sauvegardes, ", "))
	}
	if pr.Source {
		fmt.Fprint(os.Stderr, ", déploiement depuis Git")
	}
	fmt.Fprintln(os.Stderr, ". Manifeste validé.")
	if ecrire == "" {
		fmt.Print(pr.YAML)
		return nil
	}
	if err := ecrireAtomique(ecrire, []byte(pr.YAML)); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "Écrit : %s\n", ecrire)
	return nil
}

// ecrireAtomique : fichier temporaire voisin puis renommage ; l'ancien fichier gardé en .avant-decouverte, mêmes droits.
func ecrireAtomique(chemin string, data []byte) error {
	mode := os.FileMode(0o640)
	if st, err := os.Stat(chemin); err == nil {
		mode = st.Mode().Perm()
		ancien, err := os.ReadFile(chemin)
		if err != nil {
			return err
		}
		if err := os.WriteFile(chemin+".avant-decouverte", ancien, mode); err != nil {
			return err
		}
	}
	tmp, err := os.CreateTemp(filepath.Dir(chemin), ".kantama-decouverte-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(tmp.Name(), mode); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), chemin)
}

func terminal() bool {
	st, err := os.Stdin.Stat()
	if err != nil || st.Mode()&os.ModeCharDevice == 0 {
		return false
	}
	// /dev/null est aussi un périphérique caractère : ce n'est pas un terminal (installation avec --oui).
	if nul, err := os.Stat(os.DevNull); err == nil && os.SameFile(st, nul) {
		return false
	}
	return true
}
