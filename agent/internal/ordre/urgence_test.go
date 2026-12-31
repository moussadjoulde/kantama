package ordre_test

// Lot L : ordres d'urgence. Vecteurs partagés avec le central et la console : spec/vecteurs/ordre-urgence-v1.json (vraies
// passkeys P-256 du propriétaire et d'une gestionnaire, politique de l'agent avec gel et section emergency).

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"kantama/agent/internal/confiance"
	"kantama/agent/internal/manifeste"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/politique"
	"kantama/agent/internal/webauthn"
)

type vecteursUrgence struct {
	Agent     string             `json:"agent"`
	RPID      string             `json:"rp_id"`
	Origine   string             `json:"origin"`
	Manifeste string             `json:"manifeste"`
	Politique json.RawMessage    `json:"politique"`
	Membres   []confiance.Membre `json:"membres"`
	Passkeys  []webauthn.Cle     `json:"passkeys"`
	Cas       []struct {
		Nom       string          `json:"nom"`
		Octets    string          `json:"octets"`
		Defi      string          `json:"defi"`
		Ancien    bool            `json:"ancien"`
		Enveloppe json.RawMessage `json:"enveloppe"`
		Verdicts  []struct {
			A       int64    `json:"a"`
			Agent   string   `json:"agent"`
			Erreur  string   `json:"erreur"`
			Franchi []string `json:"franchi"`
		} `json:"verdicts"`
	} `json:"cas"`
}

func lireVecteursUrgence(t *testing.T) (vecteursUrgence, *manifeste.Manifeste) {
	t.Helper()
	data, err := os.ReadFile("../../../spec/vecteurs/ordre-urgence-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vec vecteursUrgence
	if err := json.Unmarshal(data, &vec); err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Analyser([]byte(vec.Manifeste))
	if err != nil {
		t.Fatal(err)
	}
	return vec, m
}

// Vecteurs : l'agent accepte l'ordre d'urgence malgré le gel, après la carence, une seule fois, et dit la règle franchie ;
// il refuse une seule signature, une justification changée ou vide, un ordre expiré, une carence trop courte, une fenêtre
// trop longue, la gouvernance, le transport par fichier ; l'ordre ordinaire reste refusé par le gel.
func TestVecteursOrdreUrgence(t *testing.T) {
	vec, m := lireVecteursUrgence(t)
	erreurs := map[string]error{"": nil, "expire": ordre.ErrExpire, "signatures": ordre.ErrSignatures, "rejeu": ordre.ErrRejeu,
		"urgence": ordre.ErrUrgence, "politique": politique.ErrUrgence, "gel": politique.ErrPolitique}
	if len(vec.Cas) < 8 {
		t.Fatalf("%d cas seulement", len(vec.Cas))
	}
	for _, c := range vec.Cas {
		octetsOrdre, _ := webauthn.Decoder64(c.Octets)
		if webauthn.Encoder64(ordre.Defi(octetsOrdre)) != c.Defi {
			t.Fatalf("%s : défi différent", c.Nom)
		}
		dossier := t.TempDir()
		if err := os.WriteFile(filepath.Join(dossier, politique.Fichier), vec.Politique, 0o600); err != nil {
			t.Fatal(err)
		}
		regles := politique.Charger(dossier)
		if _, err := regles.Lire(); err != nil {
			t.Fatalf("politique des vecteurs illisible : %v", err)
		}
		l, _ := confiance.Charger(filepath.Join(dossier, "c.json"))
		for _, p := range vec.Passkeys {
			if p.Member == "" {
				if err := l.Ajouter(p); err != nil {
					t.Fatal(err)
				}
			}
		}
		for _, mb := range vec.Membres {
			if err := l.DefinirMembre(mb, m.Environments); err != nil {
				t.Fatal(err)
			}
		}
		for _, p := range vec.Passkeys {
			if p.Member != "" {
				if err := l.Ajouter(p); err != nil {
					t.Fatal(err)
				}
			}
		}
		for _, verdict := range c.Verdicts {
			at := time.Unix(verdict.A, 0)
			v := ordre.Nouveau(ordre.Options{Agent: vec.Agent, Manifeste: m, Confiance: l, Politique: webauthn.Politique{RPID: vec.RPID, Origines: []string{vec.Origine}, ExigerUV: true},
				Demarrage: at.Add(-time.Hour), Maintenant: func() time.Time { return at }, Registre: ordre.NouveauRegistre(dossier), Via: verdict.Agent,
				Regles: regles, Oppositions: ordre.NouvellesOppositions(dossier)})
			want, ok := erreurs[verdict.Erreur]
			if !ok {
				t.Fatalf("%s : verdict %q inconnu", c.Nom, verdict.Erreur)
			}
			acc, err := v.Verifier(c.Enveloppe)
			if (want == nil) != (err == nil) || (want != nil && !errors.Is(err, want)) {
				t.Fatalf("%s à %d (%s) : %v, attendu %q", c.Nom, verdict.A, verdict.Agent, err, verdict.Erreur)
			}
			if err == nil && (acc.Urgence == nil || !slices.Equal(acc.Urgence.Regles, verdict.Franchi)) {
				t.Fatalf("%s : règles franchies %v, attendu %v", c.Nom, acc.Urgence, verdict.Franchi)
			}
		}
	}
}

// ordreAvantLotL : l'ordre tel que le décode un agent d'avant le lot L (lots G, J et écrans fidèles compris).
type ordreAvantLotL struct {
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
	Steps     []ordre.Etape    `json:"steps,omitempty"`
	NotBefore *int64           `json:"not_before,omitempty"`
}

// Un agent ancien (décodage strict) refuse EN ENTIER tout ordre qui porte « emergency » : il ne l'exécute jamais comme un
// ordre ordinaire (et le gel de son lot I le refuserait de toute façon). Le central ne lui en prépare pas (« emergency_v »).
func TestAncienAgentRefuseLUrgence(t *testing.T) {
	vec, _ := lireVecteursUrgence(t)
	refuses := 0
	for _, c := range vec.Cas {
		octetsOrdre, _ := webauthn.Decoder64(c.Octets)
		var ancien ordreAvantLotL
		err := ordre.DecoderStrict(octetsOrdre, &ancien)
		if c.Ancien {
			if err == nil {
				t.Fatalf("%s : un agent ancien aurait lu l'ordre", c.Nom)
			}
			refuses++
		} else if err != nil {
			t.Fatalf("%s : illisible pour l'ancien format : %v", c.Nom, err)
		}
	}
	if refuses < 8 {
		t.Fatalf("%d cas refusés par un agent ancien seulement", refuses)
	}
	// Une politique jointe avec « emergency » est aussi refusée par un agent du lot I (pièce décodée strictement).
	type documentAvantLotL struct {
		Version  int               `json:"version"`
		Timezone string            `json:"timezone"`
		Windows  []politique.Plage `json:"windows"`
		Rules    []politique.Regle `json:"rules"`
	}
	var doc documentAvantLotL
	if err := politique.Decoder([]byte(`{"version":1,"timezone":"UTC","windows":[],"rules":[],"emergency":{"envs":["production"]}}`), &doc); err == nil {
		t.Fatal("un agent du lot I aurait lu une politique avec accès d'urgence")
	}
}
