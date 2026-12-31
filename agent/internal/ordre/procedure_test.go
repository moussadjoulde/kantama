package ordre_test

// Lot J : procédures (étapes exactes signées en un seul ordre) et ordres planifiés (heure signée, attendue par
// l'agent). Vecteurs partagés avec le central et la console : spec/vecteurs/ordre-procedure-v1.json.

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
)

type vecteursProcedure struct {
	Agent     string       `json:"agent"`
	Passkey   webauthn.Cle `json:"passkey"`
	RPID      string       `json:"rp_id"`
	Origine   string       `json:"origin"`
	Manifeste string       `json:"manifeste"`
	Fenetre   int64        `json:"fenetre_max_s"`
	Procedure struct {
		ID     string `json:"id"`
		SHA256 string `json:"sha256"`
	} `json:"procedure"`
	Cas []struct {
		Nom       string          `json:"nom"`
		Octets    string          `json:"octets"`
		Defi      string          `json:"defi"`
		Etapes    int             `json:"etapes"`
		Ancien    bool            `json:"ancien"`
		Enveloppe json.RawMessage `json:"enveloppe"`
		Verdicts  []struct {
			A        int64  `json:"a"`
			Agent    string `json:"agent"`
			Mode     string `json:"mode"`
			Erreur   string `json:"erreur"`
			Planifie bool   `json:"planifie"`
		} `json:"verdicts"`
	} `json:"cas"`
}

func lireVecteursProcedure(t *testing.T) (vecteursProcedure, *manifeste.Manifeste) {
	t.Helper()
	data, err := os.ReadFile("../../../spec/vecteurs/ordre-procedure-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vec vecteursProcedure
	if err := json.Unmarshal(data, &vec); err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Analyser([]byte(vec.Manifeste))
	if err != nil {
		t.Fatal(err)
	}
	return vec, m
}

// L'empreinte calculée par le générateur Python est celle que l'agent calcule sur SON manifeste.
func TestEmpreinteProcedureCommeLeGenerateur(t *testing.T) {
	vec, m := lireVecteursProcedure(t)
	p := m.ProcedureNommee(vec.Procedure.ID)
	if p == nil || p.Empreinte() != vec.Procedure.SHA256 {
		t.Fatalf("empreinte : %v", p)
	}
	if vec.Fenetre != ordre.FenetreMax {
		t.Fatalf("fenêtre %d", vec.Fenetre)
	}
}

// Vecteurs : vraie passkey P-256, assertions réelles. Une étape ajoutée, retirée ou réordonnée après la signature
// invalide la signature ; signée mais différente de la procédure de l'agent, elle est refusée ; l'heure d'un ordre
// planifié est attendue (rien avant, rien après la fenêtre), il ne passe ni deux fois ni par fichier.
func TestVecteursOrdreProcedure(t *testing.T) {
	vec, m := lireVecteursProcedure(t)
	erreurs := map[string]error{"": nil, "expire": ordre.ErrExpire, "signatures": ordre.ErrSignatures, "format": ordre.ErrFormat, "rejeu": ordre.ErrRejeu,
		"procedure": ordre.ErrProcedure, "planifie": ordre.ErrPlanifie}
	if len(vec.Cas) < 10 {
		t.Fatalf("%d cas seulement", len(vec.Cas))
	}
	for _, c := range vec.Cas {
		octetsOrdre, _ := webauthn.Decoder64(c.Octets)
		if webauthn.Encoder64(ordre.Defi(octetsOrdre)) != c.Defi {
			t.Fatalf("%s : défi différent", c.Nom)
		}
		l, _ := confiance.Charger(filepath.Join(t.TempDir(), "c.json"))
		if err := l.Ajouter(vec.Passkey); err != nil {
			t.Fatal(err)
		}
		dossier := t.TempDir()
		for _, verdict := range c.Verdicts {
			at := time.Unix(verdict.A, 0)
			v := ordre.Nouveau(ordre.Options{Agent: vec.Agent, Manifeste: m, Confiance: l, Politique: webauthn.Politique{RPID: vec.RPID, Origines: []string{vec.Origine}, ExigerUV: true},
				Demarrage: at.Add(-time.Hour), Maintenant: func() time.Time { return at }, Registre: ordre.NouveauRegistre(dossier), Via: verdict.Agent})
			want, ok := erreurs[verdict.Erreur]
			if !ok {
				t.Fatalf("%s : verdict %q inconnu", c.Nom, verdict.Erreur)
			}
			var acc *ordre.Accepte
			var err error
			if verdict.Mode == "execution" {
				acc, err = v.Rejuger(c.Enveloppe, at)
			} else {
				acc, err = v.Verifier(c.Enveloppe)
			}
			if (want == nil) != (err == nil) || (want != nil && !errors.Is(err, want)) {
				t.Fatalf("%s à %d (%s, %s) : %v, attendu %q", c.Nom, verdict.A, verdict.Mode, verdict.Agent, err, verdict.Erreur)
			}
			if err == nil {
				if acc.Planifie != verdict.Planifie {
					t.Fatalf("%s à %d : planifié %v, attendu %v", c.Nom, verdict.A, acc.Planifie, verdict.Planifie)
				}
				if len(acc.Etapes) != c.Etapes {
					t.Fatalf("%s : %d étapes acceptées, %d signées", c.Nom, len(acc.Etapes), c.Etapes)
				}
			}
		}
	}
}

// Agent antérieur au lot J : son ordre ne connaissait ni « steps » ni « not_before ». Avec le même décodage strict, un
// ordre qui les porte est REFUSÉ en entier : jamais une procédure à moitié comprise, jamais un ordre planifié exécuté
// tout de suite. Les ordres sans ces champs ne changent pas.
func TestAncienAgentRefuseProcedureEtPlanifie(t *testing.T) {
	type ordreAvantLotJ struct {
		V         int              `json:"v"`
		ID        string           `json:"id"`
		Agent     string           `json:"agent"`
		Project   string           `json:"project"`
		Env       string           `json:"env"`
		Action    string           `json:"action"`
		Params    map[string]any   `json:"params"`
		IssuedAt  int64            `json:"issued_at"`
		ExpiresAt int64            `json:"expires_at"`
		Nonce     string           `json:"nonce"`
		Verified  map[string]int64 `json:"verified,omitempty"`
		Deferred  *bool            `json:"deferred,omitempty"`
	}
	vec, _ := lireVecteursProcedure(t)
	refuses := 0
	for _, c := range vec.Cas {
		octetsOrdre, _ := webauthn.Decoder64(c.Octets)
		var ancien ordreAvantLotJ
		err := ordre.DecoderStrict(octetsOrdre, &ancien)
		if c.Ancien {
			if err == nil || !(strings.Contains(err.Error(), "steps") || strings.Contains(err.Error(), "not_before")) {
				t.Fatalf("%s : un agent ancien aurait lu l'ordre : %v", c.Nom, err)
			}
			refuses++
		} else if err != nil {
			t.Fatalf("%s : illisible pour l'ancien format : %v", c.Nom, err)
		}
	}
	if refuses < 10 {
		t.Fatalf("%d cas refusés par un agent ancien seulement", refuses)
	}
	if err := ordre.DecoderStrict(octets(base()), &ordreAvantLotJ{}); err != nil {
		t.Fatalf("ordre ordinaire illisible pour l'ancien format : %v", err)
	}
}

// Manifeste : une étape interdite (gouvernance, procédure dans une procédure, secrets, garde « montant inhabituel »),
// un paramètre fixé hors des règles de l'action, ou une action indisponible dans l'environnement de la procédure.
func TestManifesteProceduresControlees(t *testing.T) {
	base := `version: 1
project: {name: boutique}
environments: [production, preproduction]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - id: cache.clear
    label: Vider le cache
    level: single
    environments: [preproduction]
    run: {service: outil, command: [clear]}
  - id: payments.refund
    label: Rembourser
    level: single
    params: [{name: amount, type: int, required: true, unusual: {above: 100}}]
    run: {service: outil, command: [refund, "{amount}"]}
procedures:
  - id: p
    label: P
`
	cas := map[string]string{
		"gouvernance":   "    steps: [{action: core.trust.remove, params: {credential_id: abc}}]\n",
		"imbriquee":     "    steps: [{action: core.procedure.run}]\n",
		"annulation":    "    steps: [{action: core.schedule.cancel}]\n",
		"pause":         "    steps: [{action: core.project.pause}]\n",
		"garde":         "    steps: [{action: payments.refund}]\n",
		"inconnue":      "    steps: [{action: rien.du.tout}]\n",
		"indisponible":  "    environments: [production]\n    steps: [{action: cache.clear}]\n",
		"param_inconnu": "    environments: [preproduction]\n    steps: [{action: cache.clear, params: {x: 1}}]\n",
		"vide":          "    steps: []\n",
		"choix_faux":    "    steps: [{action: core.service.restart, params: {service: autre}}]\n",
	}
	for nom, etapes := range cas {
		if _, err := manifeste.Analyser([]byte(base + etapes)); err == nil {
			t.Fatalf("%s : procédure acceptée", nom)
		}
	}
	m, err := manifeste.Analyser([]byte(base + "    environments: [preproduction]\n    steps: [{action: cache.clear}, {action: core.service.restart, params: {service: outil}}]\n"))
	if err != nil {
		t.Fatal(err)
	}
	if m.Catalogue()[manifeste.ActionProcedure] == nil || m.Catalogue()[manifeste.ActionAnnulation] == nil {
		t.Fatal("core.procedure.run et core.schedule.cancel attendus dans la liste fermée")
	}
	if manifeste.Differable(m.Catalogue()[manifeste.ActionAnnulation]) == nil {
		t.Fatal("une annulation ne se diffère pas")
	}
}
