package identite

// Empreinte en MOTS : une autre écriture des MÊMES 64 bits que l'empreinte hexadécimale (16 caractères), plus
// facile à comparer à l'œil entre le terminal du serveur et la console. Rien n'est réduit : 6 mots de 11 bits = 66
// bits = les 64 bits de l'empreinte suivis de 2 bits de contrôle (somme des 8 octets modulo 4), qui font repérer
// une faute de recopie. Le calcul de l'empreinte, le protocole et ce qui est signé ne changent pas.
//
// Liste figée (mots.txt, 2048 mots en minuscules ASCII) : la liste française de BIP-39 (bitcoin/bips,
// bip-0039/french.txt, licence BSD-2) — choisie pour ses 4 premières lettres toutes différentes —, accents retirés
// (toujours 2048 mots distincts) et 4 mots remplacés à la même place par des mots neutres : armement → verger,
// malheur → tilleul, pleurer → jasmin, larme → muguet. La console (console/lib/mots.ts) en garde une copie
// identique, vérifiée par les essais des deux côtés (vecteurs communs : mots_vecteurs.json).

import (
	_ "embed"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"strings"
)

//go:embed mots.txt
var motsTexte string

// Mots est la liste figée, dans l'ordre (l'index d'un mot est sa valeur sur 11 bits).
var Mots = strings.Fields(motsTexte)

var indexMots = func() map[string]int {
	m := make(map[string]int, len(Mots))
	for i, w := range Mots {
		m[w] = i
	}
	return m
}()

// EnMots écrit une empreinte hexadécimale de 16 caractères (8 octets) en 6 mots.
func EnMots(empreinte string) ([]string, error) {
	b, err := hex.DecodeString(strings.ReplaceAll(empreinte, " ", ""))
	if err != nil || len(b) != 8 {
		return nil, errors.New("empreinte attendue : 16 caractères hexadécimaux")
	}
	somme := 0
	for _, o := range b {
		somme += int(o)
	}
	// N = 64 bits de l'empreinte suivis de 2 bits de contrôle ; 6 tranches de 11 bits, de la plus haute à la plus basse.
	n := new(big.Int).SetBytes(b)
	n.Lsh(n, 2).Or(n, big.NewInt(int64(somme&3)))
	masque := big.NewInt(2047)
	mots := make([]string, 6)
	for i := 0; i < 6; i++ {
		x := new(big.Int).Rsh(n, uint(11*(5-i)))
		mots[i] = Mots[x.And(x, masque).Int64()]
	}
	return mots, nil
}

// DepuisMots retrouve l'empreinte hexadécimale à partir de 6 mots (casse, accents et espaces tolérés), en
// vérifiant les 2 bits de contrôle.
func DepuisMots(saisie string) (string, error) {
	champs := strings.Fields(strings.ToLower(sansAccents(saisie)))
	if len(champs) != 6 {
		return "", errors.New("6 mots attendus")
	}
	n := new(big.Int)
	for _, w := range champs {
		i, ok := indexMots[w]
		if !ok {
			return "", fmt.Errorf("mot inconnu : %q", w)
		}
		n.Lsh(n, 11).Or(n, big.NewInt(int64(i)))
	}
	controle := int(new(big.Int).And(n, big.NewInt(3)).Int64())
	v := new(big.Int).Rsh(n, 2)
	b := v.FillBytes(make([]byte, 8))
	somme := 0
	for _, o := range b {
		somme += int(o)
	}
	if somme&3 != controle {
		return "", errors.New("mots incohérents : vérifiez la recopie")
	}
	return hex.EncodeToString(b), nil
}

// AvecMots : « c41e 9a07 5d2f 7be0 · cedre lampe … » (l'empreinte seule si elle n'est pas sur 16 caractères).
func AvecMots(empreinte string) string {
	m, err := EnMots(empreinte)
	if err != nil {
		return Groupee(empreinte)
	}
	return Groupee(empreinte) + " · " + strings.Join(m, " ")
}

func sansAccents(s string) string {
	r := strings.NewReplacer(
		"à", "a", "â", "a", "ä", "a", "é", "e", "è", "e", "ê", "e", "ë", "e", "î", "i", "ï", "i",
		"ô", "o", "ö", "o", "ù", "u", "û", "u", "ü", "u", "ç", "c",
		"À", "a", "Â", "a", "É", "e", "È", "e", "Ê", "e", "Î", "i", "Ô", "o", "Ù", "u", "Û", "u", "Ç", "c",
	)
	return r.Replace(s)
}
