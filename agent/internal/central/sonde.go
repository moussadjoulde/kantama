package central

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"kantama/agent/internal/ordre"
	"kantama/agent/internal/sondes"
)

// SondeDelaiDefaut (lot J) : core.probe.check sans « timeout » attend une minute au plus.
const SondeDelaiDefaut = 60 * time.Second

// sondePas : intervalle entre deux appels de la sonde.
var sondePas = 2 * time.Second

// attendreSonde (lot J, core.probe.check) : interroge la sonde de santé du service dans l'environnement de l'ordre
// jusqu'à une réponse saine, au plus `timeout` secondes. Lecture seule : rien n'est changé sur le serveur.
func (e *Executeur) attendreSonde(acc *ordre.Accepte, r *Resultat, rapport func(etape, ligne string)) error {
	service, env := acc.Valeurs["service"], acc.Ordre.Env
	delai := SondeDelaiDefaut
	if s := acc.Valeurs["timeout"]; s != "" {
		n, err := strconv.Atoi(s)
		if err != nil {
			return errors.New("délai illisible")
		}
		delai = time.Duration(n) * time.Second
	}
	var cibles []sondes.Cible
	for _, c := range e.Sondes() {
		if c.Service == service && (c.Env == "" || c.Env == env) {
			cibles = append(cibles, c)
		}
	}
	r.Target, r.Service = service, service
	rapport("debut", fmt.Sprintf("%s · %s · %s · %d sonde(s), %s au plus", acc.Ordre.Action, env, service, len(cibles), delai))
	if len(cibles) == 0 {
		return fmt.Errorf("aucune sonde de %s en %s (pas de health.http, ou aucune version en ligne)", service, env)
	}
	ctx, annuler := context.WithTimeout(context.Background(), delai)
	defer annuler()
	essai := 0
	for {
		essai++
		saines := 0
		var derniere sondes.Mesure
		for _, c := range cibles {
			m := sondes.Sonder(ctx, c, sondes.DelaiDefaut)
			if m.OK {
				saines++
			} else {
				derniere = m
			}
		}
		if saines == len(cibles) {
			rapport("sortie", fmt.Sprintf("sonde saine au %de essai : %s", essai, cibles[0].Cle))
			return nil
		}
		raison := derniere.Erreur
		if raison == "" {
			raison = "réponse inattendue"
		}
		rapport("sortie", fmt.Sprintf("essai %d : %s", essai, raison))
		select {
		case <-ctx.Done():
			return fmt.Errorf("sonde de %s toujours en échec après %s (%s)", service, delai, raison)
		case <-time.After(sondePas):
		}
	}
}
