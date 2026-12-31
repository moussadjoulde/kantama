package ordre_test

// Lot G : ordres « en différé » (deferred: true, jusqu'à 72 h) et anti-rejeu écrit sur le disque.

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
	"kantama/agent/internal/webauthn/webauthntest"
)

// agentDiffere : un vérificateur (via connexion ou fichier) sur un registre écrit partagé.
type agentDiffere struct {
	m       *manifeste.Manifeste
	l       *confiance.Liste
	pc, mac *webauthntest.Authentificateur
	dossier string
	horloge time.Time
}

func nouvelAgentDiffere(t *testing.T) *agentDiffere {
	t.Helper()
	m, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	l, err := confiance.Charger(filepath.Join(t.TempDir(), "confiance.json"))
	if err != nil {
		t.Fatal(err)
	}
	a := &agentDiffere{m: m, l: l, pc: webauthntest.NouveauES256("PC"), mac: webauthntest.NouveauES256("Mac"), dossier: t.TempDir(), horloge: t0}
	for _, x := range []*webauthntest.Authentificateur{a.pc, a.mac} {
		if err := l.Ajouter(x.Cle); err != nil {
			t.Fatal(err)
		}
	}
	return a
}

// demarrer : un processus de l'agent (connexion ou « appliquer »), démarré maintenant.
func (a *agentDiffere) demarrer(via string) *ordre.Verificateur {
	return ordre.Nouveau(ordre.Options{
		Agent: agent, Manifeste: a.m, Confiance: a.l, Politique: pol,
		Demarrage: a.horloge, Maintenant: func() time.Time { return a.horloge },
		Registre: ordre.NouveauRegistre(a.dossier), Via: via,
	})
}

func differe(duree int64) map[string]any {
	o := base()
	o["id"] = "ordre-differe-00000001"
	o["issued_at"] = t0.Unix()
	o["expires_at"] = t0.Unix() + duree
	o["deferred"] = true
	return o
}

func TestDiffereAccepteAvantSonExpirationSignee(t *testing.T) {
	a := nouvelAgentDiffere(t)
	env := enveloppe(octets(differe(72*3600)), a.pc)
	// 71 h 59 plus tard, l'agent ayant redémarré entre-temps : accepté (signé avant le démarrage).
	a.horloge = t0.Add(72*time.Hour - time.Minute)
	acc, err := a.demarrer(ordre.ViaConnexion).Verifier(env)
	if err != nil {
		t.Fatalf("ordre en différé refusé avant son expiration : %v", err)
	}
	if !acc.Ordre.EstDiffere() || acc.Via != ordre.ViaConnexion {
		t.Fatalf("accepté sans le marquer en différé : %+v", acc.Ordre)
	}
	// À l'expiration signée : refusé, même par un agent qui ne l'a jamais vu.
	b := nouvelAgentDiffere(t)
	b.pc, b.l = a.pc, a.l
	b.horloge = t0.Add(72 * time.Hour)
	if _, err := b.demarrer(ordre.ViaFichier).Verifier(env); !errors.Is(err, ordre.ErrExpire) {
		t.Fatalf("ordre en différé accepté à son expiration : %v", err)
	}
}

func TestDiffereValiditeModifieeInvalideLaSignature(t *testing.T) {
	a := nouvelAgentDiffere(t)
	o := differe(3600)
	signe := octets(o)
	assertion := a.pc.Signer(ordre.Defi(signe), opt)
	// Le central (ou quiconque) prolonge la validité après la signature : les octets ne sont plus ceux signés.
	o["expires_at"] = t0.Unix() + 72*3600
	env, _ := json.Marshal(ordre.Enveloppe{Order: webauthn.Encoder64(octets(o)), Approvals: []webauthn.Assertion{assertion}})
	if _, err := a.demarrer(ordre.ViaConnexion).Verifier(env); !errors.Is(err, ordre.ErrSignatures) {
		t.Fatalf("validité modifiée acceptée : %v", err)
	}
	// Retirer « deferred » d'un ordre signé en différé : signature invalide aussi (puis durée refusée).
	o = differe(3600)
	delete(o, "deferred")
	env, _ = json.Marshal(ordre.Enveloppe{Order: webauthn.Encoder64(octets(o)), Approvals: []webauthn.Assertion{assertion}})
	if _, err := a.demarrer(ordre.ViaConnexion).Verifier(env); err == nil {
		t.Fatal("ordre sans « deferred » accepté avec une signature d'ordre en différé")
	}
}

func TestDiffereBornes(t *testing.T) {
	a := nouvelAgentDiffere(t)
	v := a.demarrer(ordre.ViaConnexion)
	cas := []struct {
		nom  string
		o    map[string]any
		want error
	}{
		{"72 h + 1 s", differe(72*3600 + 1), ordre.ErrDuree},
		{"sans deferred, 1 h (format d'avant le lot G)", func() map[string]any { o := differe(3600); delete(o, "deferred"); return o }(), ordre.ErrDuree},
		{"deferred: false", func() map[string]any { o := differe(3600); o["deferred"] = false; return o }(), ordre.ErrFormat},
		{"deferred: 1", func() map[string]any { o := differe(3600); o["deferred"] = 1; return o }(), ordre.ErrFormat},
		{"irréversible", func() map[string]any {
			o := differe(3600)
			o["action"], o["params"] = "escrow.release", map[string]any{"delivery_id": 42, "amount": 1000, "reason": "livraison confirmée"}
			return o
		}(), ordre.ErrDiffere},
		{"confiance", func() map[string]any {
			o := differe(3600)
			o["action"], o["params"] = "core.trust.remove", map[string]any{"credential_id": a.mac.Cle.ID}
			return o
		}(), ordre.ErrDiffere},
		{"pause du projet", func() map[string]any {
			o := differe(3600)
			o["action"], o["params"] = "core.project.pause", map[string]any{}
			return o
		}(), ordre.ErrDiffere},
	}
	for i, c := range cas {
		c.o["id"] = "ordre-differe-borne-" + strings.Repeat("0", 3) + string(rune('a'+i))
		if _, err := v.Verifier(enveloppe(octets(c.o), a.pc, a.mac)); !errors.Is(err, c.want) {
			t.Errorf("%s : %v, attendu %v", c.nom, err, c.want)
		}
	}
	// Un ordre ordinaire (5 min) garde ses règles.
	o := base()
	o["id"] = "ordre-ordinaire-0000001"
	if _, err := v.Verifier(enveloppe(octets(o), a.pc)); !errors.Is(err, ordre.ErrAvantDemarrage) {
		t.Fatalf("ordre ordinaire émis à t0 (= démarrage) : %v", err)
	}
}

// Sans registre écrit, l'agent ne peut pas garantir l'anti-rejeu sur 72 h : il refuse.
func TestDiffereSansRegistreRefuse(t *testing.T) {
	a := nouvelAgentDiffere(t)
	v := ordre.Nouveau(ordre.Options{Agent: agent, Manifeste: a.m, Confiance: a.l, Politique: pol, Demarrage: t0.Add(-time.Hour), Maintenant: func() time.Time { return t0 }})
	if _, err := v.Verifier(enveloppe(octets(differe(3600)), a.pc)); !errors.Is(err, ordre.ErrDiffere) {
		t.Fatalf("ordre en différé accepté sans registre : %v", err)
	}
}

// Le rejeu est refusé sur toute la durée, même après un redémarrage, que l'ordre arrive d'abord par
// fichier puis par la connexion, ou l'inverse (deux processus, un registre).
func TestDiffereRejeuFichierEtConnexion(t *testing.T) {
	for _, sens := range [][2]string{{ordre.ViaFichier, ordre.ViaConnexion}, {ordre.ViaConnexion, ordre.ViaFichier}} {
		a := nouvelAgentDiffere(t)
		env := enveloppe(octets(differe(72*3600)), a.pc)
		a.horloge = t0.Add(time.Hour)
		premier, second := a.demarrer(sens[0]), a.demarrer(sens[1]) // deux processus en même temps
		if _, err := premier.Verifier(env); err != nil {
			t.Fatalf("%s : %v", sens[0], err)
		}
		if _, err := second.Verifier(env); !errors.Is(err, ordre.ErrRejeu) {
			t.Fatalf("%s puis %s : rejeu accepté (%v)", sens[0], sens[1], err)
		}
		// Redémarrage 70 h plus tard : toujours refusé, des deux côtés.
		a.horloge = t0.Add(70 * time.Hour)
		for _, via := range sens {
			_, err := a.demarrer(via).Verifier(env)
			if !errors.Is(err, ordre.ErrRejeu) {
				t.Fatalf("après redémarrage, %s : rejeu accepté (%v)", via, err)
			}
			if sens[0] == ordre.ViaFichier && !strings.Contains(err.Error(), "hors ligne") {
				t.Fatalf("le refus doit dire que l'ordre a été appliqué hors ligne : %v", err)
			}
		}
		// Après l'expiration (et la marge), l'entrée est purgée ; l'ordre, lui, est refusé comme expiré.
		a.horloge = t0.Add(73 * time.Hour)
		if _, err := a.demarrer(sens[1]).Verifier(env); !errors.Is(err, ordre.ErrExpire) {
			t.Fatalf("après expiration : %v", err)
		}
		if n := ordre.NouveauRegistre(a.dossier).Taille(); n != 0 {
			t.Fatalf("%d entrée(s) échue(s) gardée(s) dans le registre", n)
		}
	}
}

// Registre illisible ou impossible à écrire : refus par prudence, jamais une acceptation.
func TestRegistreImpossibleRefuse(t *testing.T) {
	a := nouvelAgentDiffere(t)
	// Un FICHIER à la place du dossier du registre.
	if err := os.WriteFile(filepath.Join(a.dossier, ordre.DossierRegistre), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	a.horloge = t0.Add(time.Minute)
	if _, err := a.demarrer(ordre.ViaConnexion).Verifier(enveloppe(octets(differe(3600)), a.pc)); err == nil {
		t.Fatal("ordre accepté sans pouvoir l'inscrire au registre")
	}
}

// Par fichier, seuls les ordres en différé et la fermeture de l'espace s'appliquent : un ordre ordinaire
// (5 min) passe par la connexion. La règle « émis après le démarrage » ne s'applique pas au fichier.
func TestFichierOrdreOrdinaireRefuse(t *testing.T) {
	a := nouvelAgentDiffere(t)
	o := base()
	o["issued_at"], o["expires_at"] = t0.Unix()+10, t0.Unix()+130
	if _, err := a.demarrer(ordre.ViaFichier).Verifier(enveloppe(octets(o), a.pc)); !errors.Is(err, ordre.ErrDiffere) {
		t.Fatalf("ordre ordinaire accepté par fichier : %v", err)
	}
	f := base()
	f["id"], f["action"], f["params"] = "ordre-fermeture-fichier", "core.space.close", map[string]any{}
	f["issued_at"], f["expires_at"] = t0.Unix()-86400, t0.Unix()+29*86400
	if _, err := a.demarrer(ordre.ViaFichier).Verifier(enveloppe(octets(f), a.pc)); err != nil {
		t.Fatalf("fermeture de l'espace refusée par fichier : %v", err)
	}
	f["id"], f["deferred"] = "ordre-fermeture-differee", true
	if _, err := a.demarrer(ordre.ViaFichier).Verifier(enveloppe(octets(f), a.pc)); !errors.Is(err, ordre.ErrDiffere) {
		t.Fatalf("fermeture « deferred » acceptée : %v", err)
	}
}

// Agent antérieur au lot G : son ordre ne connaissait pas « deferred ». Avec le même décodage strict
// (DecoderStrict, champs inconnus refusés), un ordre en différé est REFUSÉ en entier ; il n'est jamais lu
// comme un ordre de 5 minutes en ignorant le champ. Et sans le champ, plus de 300 s est refusé.
func TestAncienAgentRefuseLeChampInconnu(t *testing.T) {
	type ordreAvantLotG struct {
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
	}
	var ancien ordreAvantLotG
	err := ordre.DecoderStrict(octets(differe(3600)), &ancien)
	if err == nil || !strings.Contains(err.Error(), "deferred") {
		t.Fatalf("un agent ancien aurait lu l'ordre en différé : %v", err)
	}
	if err := ordre.DecoderStrict(octets(base()), &ancien); err != nil {
		t.Fatalf("ordre ordinaire illisible pour l'ancien format : %v", err)
	}
}

// Vecteurs partagés (spec/vecteurs/ordre-differe-v1.json) : vraie passkey P-256, assertions réelles.
func TestVecteursOrdreDiffere(t *testing.T) {
	data, err := os.ReadFile("../../../spec/vecteurs/ordre-differe-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vec struct {
		Agent   string       `json:"agent"`
		Passkey webauthn.Cle `json:"passkey"`
		RPID    string       `json:"rp_id"`
		Origine string       `json:"origin"`
		Cas     []struct {
			Nom       string          `json:"nom"`
			Octets    string          `json:"octets"`
			Defi      string          `json:"defi"`
			Enveloppe json.RawMessage `json:"enveloppe"`
			Verdicts  []struct {
				A      int64  `json:"a"`
				Agent  string `json:"agent"`
				Erreur string `json:"erreur"`
			} `json:"verdicts"`
		} `json:"cas"`
	}
	if err := json.Unmarshal(data, &vec); err != nil {
		t.Fatal(err)
	}
	m, err := manifeste.Charger("../../../exemples/kaloum-shop.kantama.yaml")
	if err != nil {
		t.Fatal(err)
	}
	erreurs := map[string]error{"": nil, "expire": ordre.ErrExpire, "signatures": ordre.ErrSignatures, "duree": ordre.ErrDuree, "format": ordre.ErrFormat, "rejeu": ordre.ErrRejeu}
	if len(vec.Cas) < 4 {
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
				Demarrage: at, Maintenant: func() time.Time { return at }, Registre: ordre.NouveauRegistre(dossier), Via: verdict.Agent})
			want, ok := erreurs[verdict.Erreur]
			if !ok {
				t.Fatalf("%s : verdict %q inconnu", c.Nom, verdict.Erreur)
			}
			_, err := v.Verifier(c.Enveloppe)
			if (want == nil) != (err == nil) || (want != nil && !errors.Is(err, want)) {
				t.Fatalf("%s à %d (%s) : %v, attendu %q", c.Nom, verdict.A, verdict.Agent, err, verdict.Erreur)
			}
		}
	}
}
