package sauvegardes

import "time"

// Planning des sauvegardes et des essais (tout en UTC).

// repriseApresEchec : une sauvegarde planifiée qui a échoué est retentée au plus tard au bout de ce délai
// (ou à sa fréquence normale si elle est plus courte), pour ne pas marteler un service en panne.
const repriseApresEchec = time.Hour

// Prochaine renvoie l'instant de la prochaine sauvegarde planifiée.
//
//   - jamais faite : tout de suite ;
//   - dernière tentative en échec (après la dernière réussite) : tentative + min(every, 1 h) ;
//   - sinon : dernière réussite + every, ramenée sur l'heure `at` (minutes UTC, -1 sans) quand elle est
//     déclarée — la première occurrence de cette heure à partir de « réussite + every − 12 h ».
//
// Un agent arrêté qui a manqué une échéance rattrape une seule fois, à son retour.
func Prochaine(derniereReussite, derniereTentative time.Time, every time.Duration, at int, maintenant time.Time) time.Time {
	if derniereReussite.IsZero() && derniereTentative.IsZero() {
		return maintenant
	}
	if derniereTentative.After(derniereReussite) {
		return derniereTentative.Add(min(every, repriseApresEchec))
	}
	cible := derniereReussite.Add(every)
	if at < 0 {
		return cible
	}
	// La première occurrence de `at` à partir de « réussite + every − 12 h » : une sauvegarde faite hors
	// de son heure (la première, ou un rattrapage) revient sur son heure sans en doubler une.
	c := cible.Add(-12 * time.Hour).UTC()
	aligne := time.Date(c.Year(), c.Month(), c.Day(), 0, 0, 0, 0, time.UTC).Add(time.Duration(at) * time.Minute)
	if aligne.Before(c) {
		aligne = aligne.Add(24 * time.Hour)
	}
	return aligne
}

// ProchainEssai renvoie l'instant de la prochaine restauration d'essai planifiée (zéro : aucune).
// Pas d'essai sans sauvegarde ; le premier suit la première sauvegarde.
func ProchainEssai(dernierEssai, derniereCopie time.Time, testEvery time.Duration) time.Time {
	if testEvery <= 0 || derniereCopie.IsZero() {
		return time.Time{}
	}
	if dernierEssai.IsZero() {
		return derniereCopie
	}
	return dernierEssai.Add(testEvery)
}
