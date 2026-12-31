package assistant

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/anthropics/anthropic-sdk-go/v2/option"

	"kantama/agent/internal/actions"
	"kantama/agent/internal/manifeste"
)

const manifesteEssai = `version: 1
project: {name: boutique}
environments: [production]
services:
  - {name: api, kind: compose, compose: [/srv/boutique/compose.yml]}
  - {name: web, kind: compose, compose: [/srv/boutique/compose.yml]}
actions:
  - {id: nginx.reload, label: Recharger nginx, level: single, run: {service: web, command: [nginx, -s, reload], timeout: 30s}}
assistant: {anthropic: ANTHROPIC_API_KEY, daily_limit: 2}
`

// Secrets d'essai : rien de tout cela ne doit atteindre l'API.
const (
	secretVariable = "valeur-tres-secrete-123456"
	cleAPI         = "sk-ant-cle-de-test-0000"
)

var journalPiege = []string{
	"2026-11-27 09:20:56 ERROR connexion refusée à postgres:5432",
	"DATABASE_URL=postgresql://app:" + secretVariable + "@db:5432/app",
	"Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123",
	"client marie.diallo@example.gn depuis 41.223.10.7, appel +224 620 00 00 00",
	"token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
	"aws AKIAABCDEFGHIJKLMNOP",
	"-----BEGIN RSA PRIVATE KEY-----", "MIIEpAIBAAKCAQEAxxx", "-----END RSA PRIVATE KEY-----",
}

func nouvel(t *testing.T, srv *httptest.Server, manif string) *Assistant {
	t.Helper()
	m, err := manifeste.Analyser([]byte(manif))
	if err != nil {
		t.Fatal(err)
	}
	a := &Assistant{
		Manifeste: m,
		Dossier:   t.TempDir(),
		Cle: func(env, cible, nom string) (string, bool) {
			if env == "production" && cible == manifeste.CibleAssistant && nom == "ANTHROPIC_API_KEY" {
				return cleAPI, true
			}
			return "", false
		},
		Valeurs:  func() []string { return []string{secretVariable, cleAPI} },
		Masquer:  func(s string) string { return actions.Masquer(s) },
		Journaux: func(context.Context, []string, int) []string { return journalPiege },
		Etat: func(context.Context) any {
			return map[string]any{"containers": []map[string]string{{"service": "api", "state": "restarting"}}}
		},
		Maintenant: func() time.Time { return time.Date(2026, 11, 27, 10, 0, 0, 0, time.UTC) },
	}
	if srv != nil {
		a.OptionsClient = []option.RequestOption{option.WithBaseURL(srv.URL), option.WithMaxRetries(2)}
	}
	return a
}

// reponseClaude : une réponse Messages minimale dont le texte est le JSON structuré donné.
func reponseClaude(texte, stop string) string {
	b, _ := json.Marshal(map[string]any{
		"id": "msg_essai", "type": "message", "role": "assistant", "model": "claude-opus-5-5",
		"content":     []map[string]any{{"type": "text", "text": texte}},
		"stop_reason": stop, "usage": map[string]any{"input_tokens": 1200, "output_tokens": 300},
	})
	return string(b)
}

const jsonValide = `{"resume":"api redémarre en boucle : la base refuse la connexion.",
 "causes_probables":[{"cause":"postgres arrêté","indices":["connexion refusée à postgres:5432"]}],
 "verifications":["état du conteneur postgres"],
 "actions_suggerees":[
   {"action_id":"nginx.reload","params":[],"pourquoi":"après réparation"},
   {"action_id":"core.service.restart","params":[{"nom":"service","valeur":"api"}],"pourquoi":"relancer api"},
   {"action_id":"rm.rf","params":[],"pourquoi":"inventée"},
   {"action_id":"core.service.restart","params":[{"nom":"service","valeur":"inconnu"}],"pourquoi":"mauvais service"}],
 "confiance":"moyenne"}`

func serveur(t *testing.T, gestion func(w http.ResponseWriter, corps []byte, n int32)) (*httptest.Server, *[]byte) {
	var dernier []byte
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		corps, _ := io.ReadAll(r.Body)
		dernier = corps
		// La clé du projet, et elle seule (le SDK v2 l'envoie en « Authorization: Bearer »).
		if r.Header.Get("X-Api-Key") != cleAPI && r.Header.Get("Authorization") != "Bearer "+cleAPI {
			t.Errorf("la clé du projet n'est pas celle envoyée")
		}
		w.Header().Set("Content-Type", "application/json")
		gestion(w, corps, n.Add(1))
	}))
	t.Cleanup(srv.Close)
	return srv, &dernier
}

func TestDiagnosticStructureEtFiltre(t *testing.T) {
	srv, corps := serveur(t, func(w http.ResponseWriter, _ []byte, _ int32) {
		_, _ = io.WriteString(w, reponseClaude(jsonValide, "end_turn"))
	})
	a := nouvel(t, srv, manifesteEssai)
	rep := a.Traiter(context.Background(), Demande{ID: "d1", Sujet: "order", Ref: "ord_1",
		Contexte: map[string]any{"reason": "api : healthcheck en échec"}, Question: "pourquoi ?"})
	if rep["status"] != "ok" {
		t.Fatalf("réponse : %+v", rep)
	}
	res := rep["result"].(Resultat)
	if len(res.Actions) != 2 || res.Actions[0].ActionID != "nginx.reload" || res.Actions[1].Params["service"] != "api" {
		t.Fatalf("actions gardées : %+v", res.Actions)
	}
	if len(res.ActionsRetires) != 2 {
		t.Fatalf("actions retirées : %+v", res.ActionsRetires)
	}
	if rep["quota_remaining"] != 1 {
		t.Fatalf("quota : %v", rep["quota_remaining"])
	}
	// Ce qui est parti chez Anthropic : modèle, repli, effort, format ; aucun secret.
	envoye := string(*corps)
	for _, attendu := range []string{`"claude-opus-5-5"`, `"fallbacks":"default"`, `"effort":"medium"`, `"json_schema"`} {
		if !strings.Contains(envoye, attendu) {
			t.Errorf("absent de la requête : %s", attendu)
		}
	}
	if strings.Contains(envoye, `"thinking"`) || strings.Contains(envoye, "budget_tokens") {
		t.Error("thinking ou budget_tokens envoyé (400 sur claude-opus-5-5)")
	}
	for _, fuite := range []string{secretVariable, cleAPI, "abcdefghijklmnopqrstuvwxyz0123", "marie.diallo@example.gn",
		"41.223.10.7", "620 00 00 00", "ghp_ABCDEFGHIJ", "AKIAABCDEFGHIJKLMNOP", "MIIEpAIBAAKCAQEAxxx"} {
		if strings.Contains(envoye, fuite) {
			t.Errorf("valeur envoyée à Anthropic : %q", fuite)
		}
	}
	if !strings.Contains(envoye, "09:20:56") || !strings.Contains(envoye, "connexion refusée à postgres:5432") {
		t.Error("le masquage a détruit des informations utiles (heure, message d'erreur)")
	}
	// Le contexte ne repart pas vers le central.
	sortie, _ := json.Marshal(rep)
	if strings.Contains(string(sortie), "Dernières lignes des journaux") {
		t.Error("le contexte envoyé à Anthropic repart vers le central")
	}
}

func TestRefus(t *testing.T) {
	srv, _ := serveur(t, func(w http.ResponseWriter, _ []byte, _ int32) {
		b, _ := json.Marshal(map[string]any{"id": "m", "type": "message", "role": "assistant", "model": "claude-opus-5-5",
			"content": []any{}, "stop_reason": "refusal",
			"stop_details": map[string]any{"type": "refusal", "category": "cyber", "explanation": "non"},
			"usage":        map[string]any{"input_tokens": 1, "output_tokens": 0}})
		_, _ = w.Write(b)
	})
	rep := nouvel(t, srv, manifesteEssai).Traiter(context.Background(), Demande{ID: "d", Sujet: "alert", Ref: "alr_1"})
	if rep["status"] != "error" || rep["error_code"] != "refused" || !strings.Contains(rep["error"].(string), "cyber") {
		t.Fatalf("refus : %+v", rep)
	}
}

func TestRessaiApres429(t *testing.T) {
	srv, _ := serveur(t, func(w http.ResponseWriter, _ []byte, n int32) {
		if n == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(429)
			_, _ = io.WriteString(w, `{"type":"error","error":{"type":"rate_limit_error","message":"lent"}}`)
			return
		}
		_, _ = io.WriteString(w, reponseClaude(jsonValide, "end_turn"))
	})
	rep := nouvel(t, srv, manifesteEssai).Traiter(context.Background(), Demande{ID: "d", Sujet: "drift", Ref: "drv_1"})
	if rep["status"] != "ok" {
		t.Fatalf("429 puis succès : %+v", rep)
	}
}

func TestCleRefusee(t *testing.T) {
	srv, _ := serveur(t, func(w http.ResponseWriter, _ []byte, _ int32) {
		w.WriteHeader(401)
		_, _ = io.WriteString(w, `{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`)
	})
	rep := nouvel(t, srv, manifesteEssai).Traiter(context.Background(), Demande{ID: "d", Sujet: "order", Ref: "o"})
	if rep["error_code"] != "api" || !strings.Contains(rep["error"].(string), "clé de l'API Anthropic refusée") {
		t.Fatalf("401 : %+v", rep)
	}
}

func TestQuotaEtDesactive(t *testing.T) {
	srv, _ := serveur(t, func(w http.ResponseWriter, _ []byte, _ int32) {
		_, _ = io.WriteString(w, reponseClaude(jsonValide, "end_turn"))
	})
	a := nouvel(t, srv, manifesteEssai)
	for i := 0; i < 2; i++ {
		if rep := a.Traiter(context.Background(), Demande{ID: "d", Sujet: "order", Ref: "o"}); rep["status"] != "ok" {
			t.Fatalf("essai %d : %+v", i, rep)
		}
	}
	if rep := a.Traiter(context.Background(), Demande{ID: "d", Sujet: "order", Ref: "o"}); rep["error_code"] != "quota" {
		t.Fatalf("quota dépassé : %+v", rep)
	}
	if _, err := os.Stat(filepath.Join(a.Dossier, FichierQuota)); err != nil {
		t.Fatal("quota non persistant")
	}
	// Le lendemain, le compteur repart.
	a.Maintenant = func() time.Time { return time.Date(2026, 11, 28, 0, 1, 0, 0, time.UTC) }
	if a.Restant() != 2 {
		t.Fatalf("quota du lendemain : %d", a.Restant())
	}
	// Sans bloc assistant : refus, aucun appel.
	sans := nouvel(t, srv, strings.Replace(manifesteEssai, "assistant: {anthropic: ANTHROPIC_API_KEY, daily_limit: 2}\n", "", 1))
	if rep := sans.Traiter(context.Background(), Demande{ID: "d", Sujet: "order", Ref: "o"}); rep["error_code"] != "disabled" {
		t.Fatalf("désactivé : %+v", rep)
	}
}

func TestManifesteAssistant(t *testing.T) {
	m, err := manifeste.Analyser([]byte(manifesteEssai))
	if err != nil || m.Assistant.Env != "production" || m.Assistant.Limite() != 2 {
		t.Fatalf("assistant valide : %v %+v", err, m.Assistant)
	}
	// La clé est une cible de variables (core.secrets.apply).
	if ac := m.Catalogue()["core.secrets.apply"]; ac == nil || !strings.Contains(strings.Join(ac.Params[0].Choices, ","), manifeste.CibleAssistant) {
		t.Fatal("cible « assistant » absente de core.secrets.apply")
	}
	for nom, bloc := range map[string]string{
		"nom invalide":  "assistant: {anthropic: 'cle avec espace'}",
		"préfixe":       "assistant: {anthropic: KANTAMA_CLE}",
		"limite":        "assistant: {anthropic: K, daily_limit: 900}",
		"env inconnu":   "assistant: {anthropic: K, env: recette}",
		"sans variable": "assistant: {daily_limit: 3}",
	} {
		if _, err := manifeste.Analyser([]byte(strings.Replace(manifesteEssai, "assistant: {anthropic: ANTHROPIC_API_KEY, daily_limit: 2}", bloc, 1))); err == nil {
			t.Errorf("%s : accepté", nom)
		}
	}
}
