package central

import "testing"

func TestAnalyserDockerPS(t *testing.T) {
	sortie := []byte(`{"Names":"redis","Image":"redis:7","State":"running","Status":"Up 3 hours"}
{"Names":"api_core","Image":"kaloumshop/api-core:06d7f6b","State":"running","Status":"Up 2 hours (healthy)"}
pas du json
{"Names":"worker","Image":"w:1","State":"restarting","Status":"Up 1 second (unhealthy)"}`)
	s := analyserDockerPS(sortie)
	if len(s) != 3 || s[0].Name != "api_core" || s[0].Health != "healthy" || s[2].Health != "unhealthy" || s[1].Health != "" {
		t.Fatalf("services : %+v", s)
	}
	if v := analyserDockerPS(nil); v == nil || len(v) != 0 {
		t.Fatal("liste vide attendue (pas nil)")
	}
}
