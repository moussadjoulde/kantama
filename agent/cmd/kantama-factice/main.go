// Commande kantama-factice : serveur LOCAL qui imite les API de Vercel, Cloudflare, Supabase, Expo et
// GitHub, pour les essais de bout en bout des connecteurs (lot 6). Jamais un vrai compte ni un vrai jeton.
//
//	kantama-factice --jeton JETON_D_ESSAI [--port 0]
//
// Écoute sur 127.0.0.1 seulement et affiche « factice http://127.0.0.1:PORT ». L'agent s'y branche avec
// --essai-connecteurs http://127.0.0.1:PORT (accepté seulement si KANTAMA_ESSAI est posé).
package main

import (
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"

	"kantama/agent/internal/connecteurs/factice"
)

func main() {
	jeton := flag.String("jeton", "", "jeton attendu (tout autre reçoit 401)")
	port := flag.Int("port", 0, "port d'écoute sur 127.0.0.1 (0 : libre)")
	flag.Parse()
	if *jeton == "" {
		fmt.Fprintln(os.Stderr, "usage : kantama-factice --jeton JETON [--port 0]")
		os.Exit(2)
	}
	l, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
	if err != nil {
		fmt.Fprintln(os.Stderr, "erreur :", err)
		os.Exit(1)
	}
	fmt.Printf("factice http://%s\n", l.Addr())
	if err := http.Serve(l, factice.Nouveau(*jeton)); err != nil {
		fmt.Fprintln(os.Stderr, "erreur :", err)
		os.Exit(1)
	}
}
