"""Recopie les feuilles de style VALIDÉES de la planche v8 dans la console.

    python console/outils/styles.py      (ou : pnpm styles)

Même concaténation que docs/ecrans/v8/generer.py:css() : v5 → v6 → v7 → commun → ecrans_*.
On ne retouche pas ces feuilles ici : toute retouche visuelle se fait dans la planche, puis on
régénère. Les seules adaptations propres à l'application (plein écran, interactions) vivent dans
console/app/console.css.
"""
from __future__ import annotations

import pathlib

RACINE = pathlib.Path(__file__).resolve().parents[2]
ECRANS = RACINE / "docs" / "ecrans"
SORTIE = RACINE / "console" / "app" / "kantama.css"


def main() -> None:
    v8 = ECRANS / "v8"
    sources = [ECRANS / v / "styles.css" for v in ("v5", "v6", "v7")] + [v8 / "commun.css", *sorted(v8.glob("ecrans_*.css"))]
    morceaux = ["/* GÉNÉRÉ par console/outils/styles.py depuis docs/ecrans/v8 — ne pas modifier à la main. */\n"]
    for s in sources:
        morceaux.append(f"\n/* ── {s.relative_to(RACINE).as_posix()} ── */\n")
        morceaux.append(s.read_text(encoding="utf-8"))
    SORTIE.write_text("".join(morceaux), encoding="utf-8", newline="\n")
    print(f"{SORTIE.relative_to(RACINE).as_posix()} : {len(sources)} feuilles, {SORTIE.stat().st_size // 1024} Ko")


if __name__ == "__main__":
    main()
