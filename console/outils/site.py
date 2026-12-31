"""Recopie le SITE PUBLIC validé (docs/ecrans/site) dans la console : textes, structure et styles.

    python console/outils/site.py      (ou : pnpm site)

Comme outils/styles.py pour la planche v8 : on ne redessine rien ici. Les générateurs du site
(docs/ecrans/site/*.py) font foi ; ce script les exécute et écrit, pour chaque page, un module
TypeScript dans console/app/(site)/_genere/ (HTML du corps, styles propres à la page, titre).
Toute retouche visuelle se fait dans docs/ecrans/site, puis on régénère.

Transformations, et seulement celles-ci :
- les icônes Lucide (<i data-lucide>) deviennent leur SVG (même rendu que lucide.createIcons,
  lu dans lucide-react 0.460.0, la version de la planche) : pas de script tiers dans la console ;
- les liens entre pages (« produit.html#agent ») deviennent les routes (« /produit#agent ») ; les pages de la
  documentation (« documentation-concepts.html ») deviennent /documentation/concepts ; les flux « journal.xml » et
  « statut.xml » deviennent /journal/rss.xml et /statut/rss.xml ; un lien vide (href="#") arrête la génération ;
- les <script> des pages sont retirés : leurs comportements (et la couche « site vivant » de base.SCRIPT) vivent
  dans ComportementSite.tsx ;
- la CSS de la planche v8 n'est pas recopiée (c'est déjà app/kantama.css, chargée partout) ; les
  pages qui ne la chargeaient pas (CONSOLE = False) en sont protégées par (site)/_site/site.css ;
- la pastille d'état du pied (« Tous les systèmes fonctionnent ») est remplacée par un repère :
  la console y met l'état RÉEL du service (PageSite.tsx), jamais une phrase figée.
La page « statut » n'exporte que ses styles : son corps est écrit en React sur des données réelles.
Connexion et inscription n'exportent que leurs styles (entree.ts) : leurs formulaires restent ceux de
la console (passkeys, code de secours), dans le cadre et aux mesures de la maquette (components/Entree.tsx).
"""
from __future__ import annotations

import importlib.util
import json
import pathlib
import re
import sys

RACINE = pathlib.Path(__file__).resolve().parents[2]
SITE = RACINE / "docs" / "ecrans" / "site"
CONSOLE = RACINE / "console"
SORTIE = CONSOLE / "app" / "(site)" / "_genere"
ICONES = CONSOLE / "node_modules" / "lucide-react" / "dist" / "esm" / "icons"

sys.path.insert(0, str(SITE))
import base  # noqa: E402

PAGES = ["accueil", "produit", "securite", "tarifs", "documentation", "apprendre", "journal", "statut", "legal"]
ROUTES = {"index": "/", "accueil": "/", "produit": "/produit", "securite": "/securite", "tarifs": "/tarifs", "documentation": "/documentation", "apprendre": "/apprendre",
          "journal": "/journal", "statut": "/statut", "legal": "/legal", "connexion": "/connexion", "inscription": "/inscription"}
ETAT_PIED = '<a class="lp-st2" href="statut.html"><i></i>Tous les systèmes fonctionnent</a>'
REPERE_ETAT = "<!--kantama:etat-->"
EN_TETE = "// GÉNÉRÉ par console/outils/site.py depuis docs/ecrans/site — ne pas modifier à la main.\n"

_cache_icones: dict[str, str] = {}


def svg_icone(nom: str, cls: str) -> str:
    """Le SVG que produirait lucide.createIcons() pour <i data-lucide="nom" class="cls">."""
    if nom not in _cache_icones:
        f = ICONES / f"{nom}.js"
        if not f.exists():
            raise SystemExit(f"icône Lucide introuvable dans lucide-react : {nom} (pnpm install dans console/ ?)")
        noeuds = re.findall(r'\[\s*"(\w+)",\s*\{([^}]*)\}\s*\]', f.read_text(encoding="utf-8"))
        enfants = ""
        for balise, attrs in noeuds:
            paires = re.findall(r'(\w+):\s*"([^"]*)"', attrs)
            enfants += f"<{balise}" + "".join(f' {k}="{v}"' for k, v in paires if k != "key") + "></" + balise + ">"
        _cache_icones[nom] = enfants
    classes = " ".join(c for c in ("lucide", f"lucide-{nom}", cls) if c)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '
            f'stroke-linecap="round" stroke-linejoin="round" data-lucide="{nom}" class="{classes}">{_cache_icones[nom]}</svg>')


def adapter(html: str) -> str:
    html = re.sub(r'<i data-lucide="([a-z0-9-]+)" class="([^"]*)"></i>', lambda m: svg_icone(m.group(1), m.group(2)), html)
    if "data-lucide=\"" in re.sub(r'<svg [^>]*data-lucide="[^"]*"', "", html):
        raise SystemExit("une icône n'a pas été convertie (forme <i data-lucide> inattendue)")

    def lien(m: re.Match) -> str:
        attr, page, ancre = m.group(1), m.group(2), m.group(3) or ""
        if page.startswith("documentation-"):
            return f'{attr}="/documentation/{page.removeprefix("documentation-")}{ancre}"'
        if page.startswith("apprendre-"):  # parcours guidé : un chapitre par page
            return f'{attr}="/apprendre/{page.removeprefix("apprendre-")}{ancre}"'
        if page not in ROUTES:
            raise SystemExit(f"lien vers une page inconnue : {page}.html")
        return f'{attr}="{ROUTES[page]}{ancre}"'

    html = re.sub(r'(href|value)="([a-z-]+)\.html(#[^"]*)?"', lien, html)
    html = re.sub(r'href="(journal|statut)\.xml"', lambda m: f'href="/{m.group(1)}/rss.xml"', html)
    if 'href="#"' in html:
        raise SystemExit('lien vide (href="#") dans le site : lui donner une vraie destination')
    return re.sub(r"<script>.*?</script>", "", html, flags=re.S)


def charger(nom: str):
    s = importlib.util.spec_from_file_location(f"page_{nom}", SITE / f"{nom}.py")
    m = importlib.util.module_from_spec(s)
    s.loader.exec_module(m)
    return m


def ecrire(nom: str, valeurs: dict[str, object]) -> int:
    lignes = [EN_TETE]
    for cle, v in valeurs.items():
        lignes.append(f"export const {cle} = {json.dumps(v, ensure_ascii=False)};\n")
    texte = "".join(lignes)
    (SORTIE / f"{nom}.ts").write_text(texte, encoding="utf-8", newline="\n")
    return len(texte.encode("utf-8"))


def main() -> None:
    if not ICONES.exists():
        raise SystemExit("lucide-react absent : lancez « pnpm install » dans console/")
    SORTIE.mkdir(parents=True, exist_ok=True)
    pied = base.pied()
    if ETAT_PIED not in pied:
        raise SystemExit("pastille d'état introuvable dans le pied du site : mettre à jour outils/site.py")
    menus = {k: adapter(base.nav(k)) for k in ["", *(m[0] for m in base.MENU)]}
    taille = ecrire("commun", {
        "CSS_SOCLE": (SITE / "base.css").read_text(encoding="utf-8") + base.COQUE_CSS,
        "MENUS": menus,
        "PIED": adapter(pied.replace(ETAT_PIED, REPERE_ETAT)),
        "REPERE_ETAT": REPERE_ETAT,
    })
    print(f"commun.ts : {taille // 1024} Ko")
    connexion, inscription = charger("connexion"), charger("inscription")
    css_inscription = re.sub(r"</?style>", "", inscription.CSS_EN_PLUS).strip() + "\n"
    taille = ecrire("entree", {"CSS_ENTREE": connexion.AUTH_CSS, "CSS_INSCRIPTION": css_inscription})
    print(f"entree.ts : {taille // 1024} Ko")
    for nom in PAGES:
        m = charger(nom)
        appel = getattr(m, "APPEL", None)
        valeurs: dict[str, object] = {"TITRE": m.TITRE, "DESCRIPTION": m.DESCRIPTION, "ACTIF": m.ACTIF, "CONSOLE": bool(getattr(m, "CONSOLE", False)),
                                      "CSS": getattr(m, "CSS", "")}
        if nom != "statut":
            valeurs["CORPS"] = adapter(m.corps())
            valeurs["APPEL"] = "" if appel is False else adapter(base.appel(*(appel or ())))
        if hasattr(m, "sous_pages"):  # documentation : une page par entrée du menu ; apprendre : un chapitre par page
            valeurs["PAGES"] = {page: {"TITRE": titre, "DESCRIPTION": description, "CORPS": adapter(corps)}
                                for page, _, titre, description, corps in m.sous_pages()}
        if hasattr(m, "entrees_rss"):  # journal des versions : entrées du flux RSS
            valeurs["RSS"] = m.entrees_rss()
        # Référencement (lib/seo.ts) : la FAQ affichée devient une FAQPage, les formules des offres (Product/Offer).
        if hasattr(m, "FAQ"):
            valeurs["FAQ"] = [{"q": q, "r": r} for q, r in m.FAQ]
        if hasattr(m, "FORMULES"):
            valeurs["FORMULES"] = [{"cle": f[0], "nom": f[1], "description": f[2], "mois": f[3], "an": f[4], "unite": f[5], "inclus": f[9]}
                                   for f in m.FORMULES]
        taille = ecrire(nom, valeurs)
        print(f"{nom}.ts : {taille // 1024} Ko")


if __name__ == "__main__":
    main()
