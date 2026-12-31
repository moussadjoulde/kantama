package central

// Lot K : dérive. « Accepter comme nouvelle référence » est un ordre signé (core.drift.accept), vérifié par l'agent
// comme tout ordre (gouvernance, deux appareils), qui ne vaut que pour l'état exact que les signataires ont relu.

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kantama/agent/internal/derive"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
)

// dockerVide : un serveur sans conteneur (seuls les fichiers sont surveillés ici ; les conteneurs le sont dans
// internal/derive et dans l'essai Docker réel).
type dockerVide struct{}

func (dockerVide) Lancer(context.Context, ...string) ([]byte, []byte, error) { return nil, nil, nil }

func TestAccepterUneDeriveParOrdreSigne(t *testing.T) {
	b := nouveauBancPolitique(t)
	base := t.TempDir()
	compose := filepath.Join(base, "compose.yml")
	_ = os.WriteFile(compose, []byte("services:\n  outil:\n    image: busybox:1.37.0\n"), 0o600)
	_ = os.WriteFile(filepath.Join(base, "kantama.yaml"), []byte(manifestePolitique), 0o600)
	p := b.demarrer(ordre.ViaConnexion)
	s := &derive.Surveillant{Dossier: b.dossier, Manifeste: b.m, CheminManifeste: filepath.Join(base, "kantama.yaml"), Base: base, Docker: dockerVide{},
		Identite: b.id, Envoyer: p.ex.Boite.Poster, Confirmation: -1, Maintenant: func() time.Time { return b.horloge }, Occupe: p.ex.Occupe}
	p.ex.Derive = s
	if l := s.Passer(context.Background()); len(l) != 0 {
		t.Fatalf("référence initiale : %v", l)
	}
	_ = os.WriteFile(compose, []byte("services:\n  outil:\n    image: busybox:latest\n"), 0o600)
	l := s.Passer(context.Background())
	if len(l) != 1 || l[0].Subject != "compose-file/compose.yml" {
		t.Fatalf("dérive attendue : %v", l)
	}
	e := l[0]
	accepter := func(observe string) []byte {
		return b.ordre("production", "core.drift.accept", map[string]any{"drifts": e.ID, "observed": observe}, 0)
	}
	// Une seule passkey : refusé par l'agent (gouvernance, deux appareils).
	attendu(t, p.traiter(enveloppePol(accepter(e.Observed), b.pc), nil), "refused", "2 passkey(s) distincte(s) requise(s)")
	// Un état observé autre que celui que l'agent constate : refusé, rien ne change.
	attendu(t, p.traiter(enveloppePol(accepter("0123456789abcdef"), b.pc, b.mac), nil), "refused", "a changé depuis la relecture")
	if l := s.Passer(context.Background()); len(l) != 1 {
		t.Fatal("la dérive a disparu sans ordre valable")
	}
	p.ex.Boite.prendre()
	// Deux appareils, état relu exact : accepté ; la référence change avant le reçu ; un avis de fin signé part.
	attendu(t, p.traiter(enveloppePol(accepter(e.Observed), b.pc, b.mac), nil), "accepted", "")
	var fin derive.Avis
	var res Resultat
	for _, msg := range p.ex.Boite.prendre() {
		switch msg["type"] {
		case "notice":
			o, _ := webauthn.Decoder64(msg["notice"].(string))
			_ = json.Unmarshal(o, &fin)
		case "result":
			o, _ := webauthn.Decoder64(msg["result"].(string))
			_ = json.Unmarshal(o, &res)
		}
	}
	if fin.Status != "resolved" || fin.Resolution != "accepted" || fin.OrderID != res.OrderID || res.Status != "succeeded" || res.Target != "référence de dérive" {
		t.Fatalf("avis %+v, résultat %+v", fin, res)
	}
	if l := s.Passer(context.Background()); len(l) != 0 {
		t.Fatalf("après acceptation : %v", l)
	}
	// L'inventaire ne compte plus la dérive comme ouverte.
	if !strings.Contains(string(mustJSON(t, s.Inventaire())), `"open":[]`) {
		t.Fatal("inventaire : dérive encore ouverte")
	}
}

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
