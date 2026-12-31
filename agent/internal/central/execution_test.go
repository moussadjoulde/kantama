package central

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
)

// commandeur factice : la commande « attend » jusqu'à ce qu'on la libère, puis sort avec `code`.
type commandeurBloquant struct {
	liberer chan struct{}
	code    int
}

func (c *commandeurBloquant) Executer(ctx context.Context, ligne func(string, string), _ string, args ...string) (int, error) {
	ligne(actions.FluxSortie, "bonjour "+args[len(args)-1])
	ligne(actions.FluxErreur, "password=hunter2")
	select {
	case <-c.liberer:
	case <-ctx.Done():
		return -1, ctx.Err()
	}
	return c.code, nil
}

func (c *commandeurBloquant) Sortie(context.Context, string, ...string) ([]byte, error) {
	return []byte("c0ffee\n"), nil
}

const manifesteExec = `version: 1
project: {name: essai}
environments: [production, preproduction]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - id: outil.saluer
    label: Saluer
    level: single
    params: [{name: nom, type: string, required: true}]
    run: {service: outil, command: [echo, "{nom}"], timeout: 30s}
`

func TestExecuteurActionMetier(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "compose.yml"), []byte("services: {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Analyser([]byte(manifesteExec))
	if err != nil {
		t.Fatal(err)
	}
	id, err := identite.Creer(filepath.Join(dir, "id.pem"))
	if err != nil {
		t.Fatal(err)
	}
	cmd := &commandeurBloquant{liberer: make(chan struct{}), code: 2}
	boite := NouvelleBoite()
	ex := &Executeur{Identite: id, Boite: boite, Actions: &actions.Executant{Manifeste: m, Base: dir, Cmd: cmd}}
	accepte := func(oid, env string) *ordre.Accepte {
		return &ordre.Accepte{Ordre: ordre.Ordre{V: 1, ID: oid, Env: env, Action: "outil.saluer"}, Action: m.Catalogue()["outil.saluer"],
			Valeurs: map[string]string{"nom": "Awa"}, SHA256: "ab"}
	}

	// Les actions de confiance ne sont pas exécutées ; les déploiements demandent un moteur.
	if ex.Prend("core.trust.add") || ex.Prend("core.deploy") || !ex.Prend("core.service.restart") || !ex.Prend("outil.saluer") {
		t.Fatal("Prend")
	}

	a1 := accepte("ord-a", "production")
	if err := ex.Reserver(a1); err != nil {
		t.Fatal(err)
	}
	ex.Lancer(a1)
	// Même action, même environnement : refusée tant que la première tourne.
	if err := ex.Reserver(accepte("ord-b", "production")); err == nil || !strings.Contains(err.Error(), "déjà en cours") {
		t.Fatalf("err=%v", err)
	}
	// Autre environnement : permise.
	a3 := accepte("ord-c", "preproduction")
	if err := ex.Reserver(a3); err != nil {
		t.Fatal(err)
	}
	ex.Liberer(a3)

	close(cmd.liberer)
	ex.Attendre()
	if err := ex.Reserver(accepte("ord-d", "production")); err != nil {
		t.Fatalf("la place devait être rendue : %v", err)
	}

	var res Resultat
	var etapes []string
	for _, msg := range boite.prendre() {
		switch msg["type"] {
		case "execution":
			etapes = append(etapes, msg["step"].(string)+":"+msg["line"].(string))
		case "result":
			octets, _ := webauthn.Decoder64(msg["result"].(string))
			sig, _ := webauthn.Decoder64(msg["signature"].(string))
			if !identite.VerifierDomaine(id.Public, sig, identite.DomaineResultat, octets) {
				t.Fatal("signature du résultat invalide")
			}
			if err := json.Unmarshal(octets, &res); err != nil {
				t.Fatal(err)
			}
		}
	}
	if res.Status != "failed" || res.Reason != "code de sortie 2" || res.ExitCode == nil || *res.ExitCode != 2 || res.Lines == nil || *res.Lines != 2 ||
		res.Target != "compose outil" || strings.Join(res.Command, " ") != "echo Awa" || res.DurationMs == nil {
		t.Fatalf("résultat %+v", res)
	}
	if len(res.Tail) != 2 || res.Tail[1] != "password=••••" {
		t.Fatalf("fin %q", res.Tail)
	}
	joint := strings.Join(etapes, "\n")
	for _, attendu := range []string{"debut:outil.saluer · production", "sortie:bonjour Awa", "erreur:password=••••", "fin:échec : code de sortie 2"} {
		if !strings.Contains(joint, attendu) {
			t.Fatalf("%q absent du déroulé :\n%s", attendu, joint)
		}
	}
	if strings.Contains(joint, "hunter2") {
		t.Fatal("secret transmis")
	}
}

// Pendant une coupure, seule la dernière mesure de sondes (et le dernier relevé de certificats)
// attend dans la file ; les résultats et le déroulé ne sont pas touchés.
func TestBoiteGardeLaDerniereMesure(t *testing.T) {
	b := NouvelleBoite()
	b.Poster(map[string]any{"type": "result", "n": 1})
	for i := 0; i < 100; i++ {
		b.Poster(map[string]any{"type": "probes", "n": i})
	}
	b.Poster(map[string]any{"type": "certificates", "n": 1})
	b.Poster(map[string]any{"type": "certificates", "n": 2})
	f := b.prendre()
	if len(f) != 3 || f[0]["type"] != "result" || f[1]["n"] != 99 || f[2]["n"] != 2 {
		t.Fatalf("file : %v", f)
	}
}
