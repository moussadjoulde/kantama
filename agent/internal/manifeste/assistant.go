package manifeste

import (
	"slices"
	"strings"
)

// Assistant de diagnostic (lot 1) : explique un ordre en échec, une alerte ou une dérive à partir d'un contexte
// rassemblé et masqué par l'agent, envoyé à l'API Claude d'Anthropic avec la clé du projet.
//
//	assistant:
//	  anthropic: ANTHROPIC_API_KEY   # nom de la variable Kantama (page Variables) qui porte la clé de l'API
//	  daily_limit: 20                # facultatif (défaut 20, 1 à 500) : diagnostics par jour sur cet agent
//
// L'assistant N'EXÉCUTE RIEN : il explique et peut suggérer des actions existantes du catalogue, que l'utilisateur
// prépare puis signe comme tout ordre. Sans ce bloc, l'agent refuse toute demande de diagnostic.
type Assistant struct {
	Anthropic  string `yaml:"anthropic"`
	DailyLimit int    `yaml:"daily_limit"`
	// Env : environnement où vit la clé (page Variables, cible « assistant »). Défaut : le premier environnement.
	Env string `yaml:"env"`
}

const (
	// AssistantLimiteDefaut : diagnostics par jour quand daily_limit n'est pas donné.
	AssistantLimiteDefaut = 20
	// CibleAssistant : nom de la cible de variables qui porte la clé de l'API (page Variables).
	CibleAssistant = "assistant"
	// KindAssistant : genre de cette cible dans l'inventaire des variables.
	KindAssistant = "assistant"
)

// AssistantActif : l'assistant est déclaré ; c'est aussi une cible de variables (sa clé).
func (m *Manifeste) AssistantActif() bool { return m != nil && m.Assistant.Active() }

// EstCibleAssistant : ce nom de cible de variables est celui de la clé de l'assistant.
func (m *Manifeste) EstCibleAssistant(nom string) bool {
	return m.AssistantActif() && nom == CibleAssistant
}

// Active : l'assistant est déclaré.
func (a *Assistant) Active() bool { return a != nil && a.Anthropic != "" }

// Limite : diagnostics autorisés par jour (UTC).
func (a *Assistant) Limite() int {
	if a == nil || a.DailyLimit <= 0 {
		return AssistantLimiteDefaut
	}
	return a.DailyLimit
}

func (m *Manifeste) validerAssistant() error {
	a := m.Assistant
	if a == nil {
		return nil
	}
	if err := a.valider(); err != nil {
		return err
	}
	if a.Env == "" && len(m.Environments) > 0 {
		a.Env = m.Environments[0]
	}
	if !slices.Contains(m.Environments, a.Env) {
		return echec("assistant.env %q : pas un environnement déclaré", a.Env)
	}
	// La cible « assistant » (clé de l'API) ne doit pas se confondre avec un service, un connecteur ou une source.
	if m.ServiceNomme(CibleAssistant) != nil || m.ConnecteurNomme(CibleAssistant) != nil || m.SourceSuiviNommee(CibleAssistant) != nil {
		return echec("assistant : le nom %q est réservé à la clé de l'assistant (service, connecteur ou source de suivi à renommer)", CibleAssistant)
	}
	return nil
}

func (a *Assistant) valider() error {
	if a == nil {
		return nil
	}
	if a.Anthropic == "" {
		return echec("assistant.anthropic : nom de la variable qui porte la clé de l'API Anthropic (ex. ANTHROPIC_API_KEY)")
	}
	if !reNomVariable.MatchString(a.Anthropic) || strings.HasPrefix(strings.ToUpper(a.Anthropic), "KANTAMA_") {
		return echec("assistant.anthropic %q : nom de variable invalide (lettres, chiffres, _ ; pas de préfixe KANTAMA_)", a.Anthropic)
	}
	if a.DailyLimit < 0 || a.DailyLimit > 500 {
		return echec("assistant.daily_limit %d : entre 1 et 500", a.DailyLimit)
	}
	return nil
}
