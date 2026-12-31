package central

// Lot G : ordre remis PAR FICHIER (`kantama agent appliquer FICHIER`), quand le serveur ne joint pas le
// central. Même vérification que par la connexion (Traiter : signatures, confiance, rôles, espace résilié,
// domaines, expiration, anti-rejeu écrit), même exécution (Executeur), même reçu et même résultat signés,
// marqués « via: file ». Le rapport part dans la boîte « à remonter » ; la connexion l'envoie à son retour.

import (
	"encoding/json"
	"errors"

	"kantama/agent/internal/horsligne"
	"kantama/agent/internal/identite"
	"kantama/agent/internal/ordre"
	"kantama/agent/internal/webauthn"
)

// AppliquerFichier vérifie l'enveloppe du fichier, l'exécute si elle est acceptée (en attendant la fin), et
// renvoie le rapport signé avec le reçu. `o.Verifieur` doit être créé avec Via = ordre.ViaFichier.
func AppliquerFichier(o OptionsConnexion, ex *Executeur, f *horsligne.Fichier) (horsligne.Rapport, Recu, error) {
	if ex == nil || ex.Boite == nil || ex.Identite == nil {
		return horsligne.Rapport{}, Recu{}, errors.New("exécuteur incomplet")
	}
	o.Via = ordre.ViaFichier
	o.Reserver, o.Liberer = ex.Reserver, ex.Liberer
	recu, acc := o.Traiter(f.Envelope, "")
	octets, _ := json.Marshal(recu)
	sig := o.Identite.SignerDomaine(identite.DomaineRecu, octets)
	r := horsligne.Rapport{Format: horsligne.FormatRapport, OrderID: recu.OrderID, Receipt: webauthn.Encoder64(octets), ReceiptSignature: webauthn.Encoder64(sig)}
	if recu.OrderID == "" {
		return r, recu, errors.New("ordre illisible : aucun identifiant")
	}
	if acc != nil {
		ex.Lancer(acc)
		ex.Attendre()
		for _, m := range ex.Boite.prendre() {
			switch m["type"] {
			case "execution":
				if m["order_id"] != acc.Ordre.ID {
					continue
				}
				l := horsligne.Ligne{}
				l.Seq, _ = m["seq"].(int)
				l.At, _ = m["at"].(int64)
				l.Step, _ = m["step"].(string)
				l.Line, _ = m["line"].(string)
				r.Lines = append(r.Lines, l)
			case "result":
				r.Result, _ = m["result"].(string)
				r.ResultSignature, _ = m["signature"].(string)
			}
		}
	}
	return r, recu, nil
}
