"""Marque de l'espace dans la console (lot E, §43) : nom affiché, couleur d'accent, logo.

- **Couleur** : `#RRGGBB`, lisible sur le fond sombre de la charte (contraste WCAG ≥ 4,5 avec `--n0`) : c'est
  elle qui colore les liens et les repères. La console en dérive elle-même la teinte des boutons (texte blanc,
  contraste ≥ 4,5) et celle du thème de jour (`console/lib/marque.ts`, même formule).
- **Logo** : PNG (≤ 1024 × 1024) ou SVG, 100 Kio au plus. Un SVG est **assaini** par liste blanche (éléments et
  attributs de dessin seulement : ni script, ni gestionnaire d'événement, ni lien, ni image ou feuille externe,
  ni `foreignObject`, ni DOCTYPE ou entité) ; ce qui a été retiré est dit à la personne. Il est servi avec une
  politique de sécurité stricte (`default-src 'none'`, `sandbox`) et `nosniff`.
- « propulsé par Kantama » reste affiché, discrètement (D158) : la marque du client ne fait pas disparaître
  celle du produit qui signe.
"""

from __future__ import annotations

import hashlib
import re
import struct
import xml.etree.ElementTree as ET

from fastapi import HTTPException

from .config import reglages

COULEUR = re.compile(r"^#[0-9a-fA-F]{6}$")
FOND_SOMBRE = "#08090A"  # --n0 de la charte (console/app/kantama.css)
CONTRASTE_MIN = 4.5
TYPES = ("image/png", "image/svg+xml")
CSP_LOGO = "default-src 'none'; style-src 'unsafe-inline'; sandbox"


# ── Couleur ────────────────────────────────────────────────────────────────
def _lin(c: float) -> float:
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def luminance(hexa: str) -> float:
    r, g, b = (int(hexa[i : i + 2], 16) / 255 for i in (1, 3, 5))
    return 0.2126 * _lin(r) + 0.7152 * _lin(g) + 0.0722 * _lin(b)


def contraste(a: str, b: str) -> float:
    la, lb = sorted((luminance(a), luminance(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def valider_couleur(c: str) -> str:
    if not COULEUR.match(c or ""):
        raise HTTPException(422, {"code": "couleur_invalide", "champ": "couleur", "message": "Couleur attendue au format #RRGGBB."})
    c = c.upper()
    k = contraste(c, FOND_SOMBRE)
    if k < CONTRASTE_MIN:
        raise HTTPException(
            422,
            {
                "code": "couleur_illisible",
                "champ": "couleur",
                "message": f"Cette couleur se lit mal sur le fond de la console (contraste {k:.1f}, il faut au moins {CONTRASTE_MIN}). "
                "Choisissez une teinte plus claire.",
            },
        )
    return c


_CONTROLE = re.compile(r"[\x00-\x1f\x7f]")


def valider_nom(n: str) -> str:
    n = " ".join((n or "").split())
    if not 1 <= len(n) <= 40 or _CONTROLE.search(n):
        raise HTTPException(422, {"code": "nom_invalide", "champ": "nom", "message": "Nom affiché : 1 à 40 caractères."})
    return n


# ── Logo ───────────────────────────────────────────────────────────────────
SVG = "http://www.w3.org/2000/svg"
XLINK = "http://www.w3.org/1999/xlink"
# Éléments de dessin admis (sans nom d'espace : ils sont tous dans l'espace SVG).
ELEMENTS = {
    "svg",
    "g",
    "path",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "title",
    "desc",
    "defs",
    "lineargradient",
    "radialgradient",
    "stop",
    "clippath",
    "mask",
    "text",
    "tspan",
}
ATTRIBUTS = {
    "id",
    "class",
    "viewbox",
    "width",
    "height",
    "x",
    "y",
    "x1",
    "y1",
    "x2",
    "y2",
    "cx",
    "cy",
    "r",
    "rx",
    "ry",
    "d",
    "points",
    "fill",
    "fill-opacity",
    "fill-rule",
    "clip-rule",
    "stroke",
    "stroke-width",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-opacity",
    "opacity",
    "transform",
    "offset",
    "stop-color",
    "stop-opacity",
    "gradientunits",
    "gradienttransform",
    "spreadmethod",
    "fx",
    "fy",
    "clip-path",
    "mask",
    "clippathunits",
    "maskunits",
    "preserveaspectratio",
    "font-family",
    "font-size",
    "font-weight",
    "text-anchor",
    "dominant-baseline",
    "letter-spacing",
    "dx",
    "dy",
    "version",
    "role",
    "aria-label",
    "style",
}
# url(#ancre) seulement : jamais d'adresse externe, de javascript:, d'expression() ni d'@import.
_URL = re.compile(r"url\(\s*(?!['\"]?#)", re.I)
_DANGER = re.compile(r"javascript:|expression\s*\(|@import|behavior\s*:|-moz-binding|<|\\", re.I)


def _local(nom: str) -> tuple[str, str]:
    if nom.startswith("{"):
        ns, _, loc = nom[1:].partition("}")
        return ns, loc
    return "", nom


def assainir_svg(octets: bytes) -> tuple[bytes, list[str]]:
    """Renvoie (SVG assaini, ce qui a été retiré). Refuse (422) ce qui n'est pas un SVG lisible."""
    try:
        texte = octets.decode("utf-8")
    except UnicodeDecodeError as e:
        raise HTTPException(422, {"code": "logo_invalide", "message": "SVG illisible : UTF-8 attendu."}) from e
    bas = texte.lower()
    if "<!doctype" in bas or "<!entity" in bas or "<?xml-stylesheet" in bas:
        raise HTTPException(422, {"code": "logo_invalide", "message": "SVG refusé : DOCTYPE, entités et feuilles de style externes sont interdits."})
    try:
        racine = ET.fromstring(texte)
    except ET.ParseError as e:
        raise HTTPException(422, {"code": "logo_invalide", "message": "SVG illisible (XML mal formé)."}) from e
    ns, loc = _local(racine.tag)
    if ns != SVG or loc != "svg":
        raise HTTPException(422, {"code": "logo_invalide", "message": "Le fichier n'est pas un SVG (élément racine <svg> attendu)."})
    retires: list[str] = []

    def nettoyer(el: ET.Element) -> None:
        for enfant in list(el):
            if not isinstance(enfant.tag, str):  # commentaire, instruction de traitement
                el.remove(enfant)
                continue
            ns_e, loc_e = _local(enfant.tag)
            if ns_e != SVG or loc_e.lower() not in ELEMENTS:
                el.remove(enfant)
                retires.append(f"<{loc_e}>")
                continue
            nettoyer(enfant)
        for a in list(el.attrib):
            ns_a, loc_a = _local(a)
            v = el.attrib[a]
            n = loc_a.lower()
            if ns_a or n not in ATTRIBUTS or n.startswith("on") or _URL.search(v) or _DANGER.search(v):
                del el.attrib[a]
                retires.append(f"{loc_a}=")

    nettoyer(racine)
    for a in list(racine.attrib):
        if _local(a)[1].lower() not in ATTRIBUTS:
            del racine.attrib[a]
    ET.register_namespace("", SVG)
    propre = ET.tostring(racine, encoding="utf-8", xml_declaration=False)
    return propre, sorted(set(retires))


def _png(octets: bytes) -> None:
    if not octets.startswith(b"\x89PNG\r\n\x1a\n") or octets[12:16] != b"IHDR" or len(octets) < 33:
        raise HTTPException(422, {"code": "logo_invalide", "message": "Le fichier n'est pas un PNG."})
    largeur, hauteur = struct.unpack(">II", octets[16:24])
    if not (1 <= largeur <= 1024 and 1 <= hauteur <= 1024):
        raise HTTPException(422, {"code": "logo_invalide", "message": f"Logo de {largeur} × {hauteur} : 1024 × 1024 pixels au plus."})


def valider_logo(octets: bytes, type_: str) -> tuple[bytes, str, list[str]]:
    """(octets à garder, type, retirés). PNG gardé tel quel après contrôle ; SVG assaini."""
    t = (type_ or "").split(";")[0].strip().lower()
    if t not in TYPES:
        raise HTTPException(415, {"code": "logo_type", "message": "Logo : PNG ou SVG seulement."})
    if not octets:
        raise HTTPException(422, {"code": "logo_invalide", "message": "Fichier vide."})
    if len(octets) > reglages().marque_logo_max:
        raise HTTPException(413, {"code": "logo_trop_grand", "message": f"Logo de {len(octets) // 1024} Kio : {reglages().marque_logo_max // 1024} Kio au plus."})
    if t == "image/png":
        _png(octets)
        return octets, t, []
    propre, retires = assainir_svg(octets)
    return propre, t, retires


def empreinte(octets: bytes) -> str:
    return hashlib.sha256(octets).hexdigest()


def vue(m, droit: bool) -> dict | None:
    """Ce que la console affiche (sans les octets du logo, servis à part)."""
    if m is None or not (m.nom or m.couleur or m.logo):
        return None
    return {
        "nom": m.nom,
        "couleur": m.couleur,
        "logo": f"/v1/marque/logo?v={m.logo_sha256[:16]}" if m.logo else None,
        "logo_type": m.logo_type,
        "propulse_par": "Kantama",
        "figee": not droit,
    }
