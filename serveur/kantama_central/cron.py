"""Expressions cron à 5 champs (minute, heure, jour du mois, mois, jour de la semaine), en UTC.

Syntaxe : « * », « a », « a-b », chacun suivi ou non de « /pas », séparés par des virgules ; jour de la
semaine 0 ou 7 = dimanche. Comme cron : si le jour du mois ET le jour de la semaine sont restreints, un
jour convient quand l'UN des deux convient. Pas de noms (« mon », « jan ») ni de raccourcis (« @daily »).
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

BORNES = ((0, 59), (0, 23), (1, 31), (1, 12), (0, 7))


class CronInvalide(ValueError):
    pass


def _champ(texte: str, bas: int, haut: int) -> set[int]:
    valeurs: set[int] = set()
    for morceau in texte.split(","):
        plage, _, pas_ = morceau.partition("/")
        pas = 1
        if pas_:
            if not pas_.isdigit() or not 1 <= int(pas_) <= haut:
                raise CronInvalide(f"pas invalide : {morceau}")
            pas = int(pas_)
        if plage == "*":
            a, b = bas, haut
        else:
            debut, _, fin = plage.partition("-")
            if not debut.isdigit() or (fin and not fin.isdigit()):
                raise CronInvalide(f"valeur invalide : {morceau}")
            a = int(debut)
            b = int(fin) if fin else (haut if pas_ else a)
            if not bas <= a <= b <= haut:
                raise CronInvalide(f"hors bornes : {morceau}")
        valeurs.update(range(a, b + 1, pas))
    return valeurs


class Cron:
    def __init__(self, expr: str):
        champs = expr.split()
        if len(champs) != 5:
            raise CronInvalide("5 champs attendus")
        self.minutes, self.heures, self.jours, self.mois, jsem = (_champ(c, *BORNES[i]) for i, c in enumerate(champs))
        self.jours_semaine = {0 if j == 7 else j for j in jsem}
        self.jour_libre = champs[2] == "*"
        self.semaine_libre = champs[4] == "*"

    def _jour_ok(self, d: datetime) -> bool:
        if d.month not in self.mois:
            return False
        dom = d.day in self.jours
        dow = (d.isoweekday() % 7) in self.jours_semaine
        if self.jour_libre and self.semaine_libre:
            return True
        if self.jour_libre:
            return dow
        if self.semaine_libre:
            return dom
        return dom or dow

    def suivante(self, apres: int) -> int:
        """Première occurrence STRICTEMENT après `apres` (secondes Unix), en secondes Unix."""
        t = datetime.fromtimestamp(apres, UTC).replace(second=0, microsecond=0) + timedelta(minutes=1)
        for _ in range(366 * 5):  # au plus 5 ans de jours à parcourir (29 février compris)
            if self._jour_ok(t):
                for h in sorted(x for x in self.heures if x >= t.hour):
                    for m in sorted(self.minutes):
                        if h == t.hour and m < t.minute:
                            continue
                        return int(t.replace(hour=h, minute=m).timestamp())
            t = (t + timedelta(days=1)).replace(hour=0, minute=0)
        raise CronInvalide("aucune occurrence")


def valide(expr: str) -> bool:
    try:
        Cron(expr).suivante(0)
        return True
    except CronInvalide:
        return False
