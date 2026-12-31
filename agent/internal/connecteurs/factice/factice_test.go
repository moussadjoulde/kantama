package factice

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Lot M : /factice/charges fait monter les coûts du projet d'essai ; une charge mal formée est refusée.
func TestChargesAjoutees(t *testing.T) {
	f := Nouveau("jeton-essai")
	srv := httptest.NewServer(f)
	defer srv.Close()
	poster := func(corps string) int {
		r, err := http.Post(srv.URL+"/factice/charges", "application/json", strings.NewReader(corps))
		if err != nil {
			t.Fatal(err)
		}
		r.Body.Close()
		return r.StatusCode
	}
	if c := poster(`{"debut": "2026-11-20T00:00:00Z", "cout": 2.3}`); c != 200 {
		t.Fatalf("charge refusée : %d", c)
	}
	for _, mauvais := range []string{`{"debut": "hier", "cout": 1}`, `{"debut": "2026-11-20T00:00:00Z", "cout": -1}`, `pas du json`} {
		if c := poster(mauvais); c != 400 {
			t.Fatalf("%s : %d", mauvais, c)
		}
	}
	req, _ := http.NewRequest("GET", srv.URL+"/vercel/v1/billing/charges?from=2026-11-01&to=2026-12-01", nil)
	req.Header.Set("Authorization", "Bearer jeton-essai")
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if lignes := strings.Split(strings.TrimSpace(string(b)), "\n"); len(lignes) != 5 || !strings.Contains(lignes[4], `"BilledCost":2.3`) || !strings.Contains(lignes[4], `"ProjectId":"prj_essai"`) {
		t.Fatalf("lignes : %s", b)
	}
}
