package central_test

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/coder/websocket"

	"kantama/agent/internal/central"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/webauthn"
)

// centralQuiConnait : défi, puis « ready » seulement si la signature vient de la clé `pub` pour l'agent `agent`.
func centralQuiConnait(t *testing.T, agent string, pub ed25519.PublicKey) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/agents/connexion" {
			http.NotFound(w, r)
			return
		}
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		nonce := make([]byte, 32)
		_, _ = rand.Read(nonce)
		ctx := r.Context()
		_ = wsjson(ctx, c, map[string]any{"type": "challenge", "nonce": webauthn.Encoder64(nonce)})
		var a struct {
			AgentID   string `json:"agent_id"`
			Signature string `json:"signature"`
		}
		if lireJSON(ctx, c, &a) != nil {
			return
		}
		sig, _ := webauthn.Decoder64(a.Signature)
		if a.AgentID != agent || !identite.VerifierDomaine(pub, sig, identite.DomaineConnexion, nonce) {
			c.Close(central.FermeturePreuve, "preuve invalide")
			return
		}
		_ = wsjson(ctx, c, map[string]any{"type": "ready", "heartbeat": 15})
		_, _, _ = c.Read(ctx)
	}))
}

func TestReconnaitLeBonCentralSeulement(t *testing.T) {
	id := nouvelleIdentite(t, t.TempDir())
	srv := centralQuiConnait(t, "agt_test", id.Public)
	defer srv.Close()
	if err := central.Reconnait(context.Background(), srv.URL, id, "agt_test", "test"); err != nil {
		t.Fatalf("le central de l'agent doit le reconnaître : %v", err)
	}
	if central.Reconnait(context.Background(), srv.URL, id, "agt_autre", "test") == nil {
		t.Fatal("un autre agent ne doit pas être reconnu")
	}
	autre := nouvelleIdentite(t, t.TempDir())
	if central.Reconnait(context.Background(), srv.URL, autre, "agt_test", "test") == nil {
		t.Fatal("une autre clé ne doit pas être reconnue")
	}
	if central.Reconnait(context.Background(), "http://127.0.0.1:9", id, "agt_test", "test") == nil {
		t.Fatal("une adresse injoignable doit être refusée")
	}
}
