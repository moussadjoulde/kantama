package central

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"kantama/agent/internal/identite"
	"kantama/agent/internal/webauthn"
)

// ErrRefuse : le dev a refusé l'agent dans la console (empreintes différentes).
var ErrRefuse = errors.New("enrôlement refusé dans la console")

// OptionsEnrolement de Enroler.
type OptionsEnrolement struct {
	Central    string
	Code       string
	Dossier    string
	Identite   *identite.Identite
	Hostname   string
	Version    string
	OS         string
	Intervalle time.Duration // 0 → 3 s
	Client     *http.Client  // nil → client avec délai de 15 s
	Sortie     io.Writer     // messages pour l'opérateur ; nil → rien
	// Verifications : constat du serveur joint à la demande (planche v8, C:enrol-verifs) ; nil → aucun.
	Verifications *Verifications
	// Reprendre : identifiant d'un agent déjà inscrit avec CETTE identité (enrôlement interrompu après
	// l'échange du code, qui est consommé). Saute la demande et reprend l'attente de l'approbation ; l'état
	// se lit avec la preuve de l'identité, comme d'habitude, et la liste de confiance existante n'est jamais
	// remplacée (même terminaison).
	Reprendre string
}

type demandeEnrolement struct {
	Code        string `json:"code"`
	PublicKey   string `json:"public_key"`
	Fingerprint string `json:"fingerprint"`
	Hostname    string `json:"hostname"`
	Version     string `json:"version"`
	OS          string `json:"os"`
	Proof       string `json:"proof"`
	// Informatif, hors preuve : version de Docker, conteneurs, kantama.yaml, horloge, binaire.
	Checks *Verifications `json:"checks,omitempty"`
}

type reponseEnrolement struct {
	AgentID string `json:"agent_id"`
	Status  string `json:"status"`
}

type fichierConfiance struct {
	Version int            `json:"version"`
	Keys    []webauthn.Cle `json:"keys"`
}

type reponseEtat struct {
	Status string            `json:"status"`
	Trust  *fichierConfiance `json:"trust"`
	Policy *Politique        `json:"policy"`
}

// Enroler échange le code à usage unique contre une place d'agent, puis attend
// l'approbation du dev (comparaison des empreintes). Renvoie l'état enregistré.
func Enroler(ctx context.Context, o OptionsEnrolement) (*Etat, error) {
	if o.Intervalle == 0 {
		o.Intervalle = 3 * time.Second
	}
	if o.Client == nil {
		o.Client = &http.Client{Timeout: 15 * time.Second}
	}
	dire := func(format string, a ...any) {
		if o.Sortie != nil {
			fmt.Fprintf(o.Sortie, format, a...)
		}
	}
	central := normaliser(o.Central)
	code := strings.ToUpper(strings.TrimSpace(o.Code))
	emp := o.Identite.Empreinte()

	if o.Reprendre != "" {
		if !strings.HasPrefix(o.Reprendre, "agt_") {
			return nil, errors.New("reprise : identifiant d'agent invalide (agt_…)")
		}
		dire("Reprise de l'enrôlement de l'agent %s…\n", o.Reprendre)
		return attendre(ctx, o, central, o.Reprendre, dire)
	}

	dem := demandeEnrolement{
		Code: code, PublicKey: webauthn.Encoder64(o.Identite.Public), Fingerprint: emp,
		Hostname: o.Hostname, Version: o.Version, OS: o.OS,
		Proof:  webauthn.Encoder64(o.Identite.SignerDomaine(identite.DomaineEnrolement, []byte(code), []byte(emp))),
		Checks: o.Verifications,
	}
	corps, _ := json.Marshal(dem)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, central+"/v1/agents/enrolement", bytes.NewReader(corps))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	var rep reponseEnrolement
	if err := appeler(o.Client, req, http.StatusCreated, &rep); err != nil {
		return nil, fmt.Errorf("enrôlement : %w", err)
	}
	if rep.AgentID == "" {
		return nil, errors.New("enrôlement : agent_id absent de la réponse")
	}
	dire("Agent %s en attente d'approbation dans la console…\n", rep.AgentID)
	return attendre(ctx, o, central, rep.AgentID, dire)
}

// attendre interroge l'état de l'enrôlement jusqu'à l'approbation (ou au refus), puis termine.
func attendre(ctx context.Context, o OptionsEnrolement, central, agentID string, dire func(string, ...any)) (*Etat, error) {
	for {
		etat, err := interroger(ctx, o.Client, central, agentID, o.Identite)
		if err != nil {
			return nil, err
		}
		switch etat.Status {
		case "pending":
		case "refused":
			return nil, ErrRefuse
		case "approved":
			return terminer(o, central, agentID, etat, dire)
		default:
			return nil, fmt.Errorf("état d'enrôlement inconnu : %q", etat.Status)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(o.Intervalle):
		}
	}
}

func interroger(ctx context.Context, c *http.Client, central, agentID string, id *identite.Identite) (*reponseEtat, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, central+"/v1/agents/enrolement/"+agentID, nil)
	if err != nil {
		return nil, err
	}
	at := strconv.FormatInt(time.Now().Unix(), 10)
	req.Header.Set("X-Kantama-Agent-Time", at)
	req.Header.Set("X-Kantama-Agent-Proof", webauthn.Encoder64(id.SignerDomaine(identite.DomaineEnrolementEtat, []byte(agentID), []byte(at))))
	var rep reponseEtat
	if err := appeler(c, req, http.StatusOK, &rep); err != nil {
		return nil, fmt.Errorf("état de l'enrôlement : %w", err)
	}
	return &rep, nil
}

// terminer écrit la liste de confiance initiale (seulement si elle n'existe pas)
// et central.json.
func terminer(o OptionsEnrolement, central, agentID string, etat *reponseEtat, dire func(string, ...any)) (*Etat, error) {
	if etat.Policy == nil || etat.Policy.RPID == "" || len(etat.Policy.Origins) == 0 {
		return nil, errors.New("approbation sans politique WebAuthn (rp_id, origines)")
	}
	// Chaque origine doit avoir une forme admise (console https, app Android native) : une politique
	// fabriquée ou mal saisie est refusée ici, avant d'être épinglée pour toute la vie de l'agent.
	for _, o := range etat.Policy.Origins {
		if err := webauthn.ControlerOrigine(o); err != nil {
			return nil, fmt.Errorf("politique WebAuthn refusée : %w", err)
		}
	}
	chemin := filepath.Join(o.Dossier, FichierConfiance)
	if _, err := os.Stat(chemin); err == nil {
		dire("Liste de confiance existante conservée (%s) : elle ne change que par des ordres signés.\n", chemin)
	} else if errors.Is(err, os.ErrNotExist) {
		if etat.Trust == nil || etat.Trust.Version != 1 || len(etat.Trust.Keys) == 0 {
			return nil, errors.New("approbation sans liste de confiance initiale")
		}
		vus := map[string]bool{}
		for _, c := range etat.Trust.Keys {
			if _, err := c.ClePublique(); err != nil {
				return nil, fmt.Errorf("passkey %q reçue invalide : %w", c.Label, err)
			}
			if vus[c.ID] {
				return nil, fmt.Errorf("passkey %q reçue en double", c.ID)
			}
			vus[c.ID] = true
		}
		data, _ := json.MarshalIndent(etat.Trust, "", "  ")
		if err := ecrireAtomique(chemin, data); err != nil {
			return nil, err
		}
		dire("Passkeys de confiance reçues (vérifiez-les dans la console) :\n")
		for _, c := range etat.Trust.Keys {
			court := c.ID
			if len(court) > 8 {
				court = court[:8]
			}
			dire("  %s  %s…\n", c.Label, court)
		}
	} else {
		return nil, err
	}
	e := &Etat{Central: central, AgentID: agentID, Policy: *etat.Policy}
	if err := EnregistrerEtat(o.Dossier, e); err != nil {
		return nil, err
	}
	dire("Agent approuvé. Lancez « kantama agent connecter ».\n")
	return e, nil
}

func appeler(c *http.Client, req *http.Request, attendu int, cible any) error {
	res, err := c.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	corps, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode != attendu {
		msg := strings.TrimSpace(string(corps))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		return fmt.Errorf("HTTP %d : %s", res.StatusCode, msg)
	}
	if err := json.Unmarshal(corps, cible); err != nil {
		return fmt.Errorf("réponse illisible : %w", err)
	}
	return nil
}
