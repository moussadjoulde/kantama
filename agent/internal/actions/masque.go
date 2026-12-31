package actions

import (
	"regexp"
	"strings"
)

// Masquage des sorties (lot 4, provisoire).
//
// La sortie d'une action métier traverse le central en clair (le chiffrement de bout en bout
// arrive au lot 5) : avant de partir, chaque ligne passe par ces motifs, qui remplacent les
// valeurs les plus évidentes par « •••• ». C'est un filet, pas une garantie : une commande qui
// affiche un secret sans motif reconnaissable le laisse passer. La règle reste de ne pas afficher
// de secret dans la sortie d'une action.

const masque = "••••"

var motifsMasques = []struct {
	re   *regexp.Regexp
	repl string
}{
	// clé = valeur, clé: valeur, "clé": "valeur" (password, token, secret, api_key…)
	{regexp.MustCompile(`(?i)((?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|cookie|dsn)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?)([^\s"',;&\])}>]+)`), "${1}" + masque},
	// En-tête Authorization : Bearer / Basic
	{regexp.MustCompile(`(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}`), "${1} " + masque},
	// Mot de passe dans une URL : scheme://utilisateur:motdepasse@hote
	{regexp.MustCompile(`([a-zA-Z][a-zA-Z0-9+.-]*://[^/\s:@]+:)[^/\s@]+@`), "${1}" + masque + "@"},
	// Jetons à préfixe connu (Stripe, GitHub, Slack, AWS) et JWT
	{regexp.MustCompile(`\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}`), masque},
	{regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{20,}`), masque},
	{regexp.MustCompile(`\bxox[abprs]-[A-Za-z0-9-]{10,}`), masque},
	{regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`), masque},
	{regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`), masque},
}

var (
	reDebutPEM = regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY-----`)
	reFinPEM   = regexp.MustCompile(`-----END [A-Z ]*PRIVATE KEY-----`)
)

// Masquer remplace dans une ligne les valeurs qui ressemblent à des secrets.
func Masquer(ligne string) string {
	for _, m := range motifsMasques {
		ligne = m.re.ReplaceAllString(ligne, m.repl)
	}
	return ligne
}

// MasquerValeurs remplace chaque occurrence des valeurs données (les plus longues d'abord).
func MasquerValeurs(ligne string, valeurs []string) string {
	for _, v := range valeurs {
		if v != "" && strings.Contains(ligne, v) {
			ligne = strings.ReplaceAll(ligne, v, masque)
		}
	}
	return ligne
}

// Masqueur : Masquer, plus les blocs de clé privée PEM, masqués en entier de « BEGIN » à « END ».
// Lot 5 : d'abord les valeurs exactes des secrets que l'agent connaît (Secrets), quel que soit leur
// format, puis les motifs.
type Masqueur struct {
	Secrets []string
	dansPEM bool
}

// Ligne masque une ligne de sortie (à appeler dans l'ordre des lignes d'un même flux).
func (m *Masqueur) Ligne(ligne string) string {
	if m.dansPEM {
		if reFinPEM.MatchString(ligne) {
			m.dansPEM = false
		}
		return masque
	}
	if reDebutPEM.MatchString(ligne) {
		m.dansPEM = !reFinPEM.MatchString(ligne)
		return masque
	}
	return Masquer(MasquerValeurs(ligne, m.Secrets))
}
