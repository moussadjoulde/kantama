"""Validation des paramètres d'une action, à l'identique de l'agent (agent/internal/manifeste).

Le central valide AVANT de faire signer, pour épargner une signature inutile ; l'agent
revalide de toute façon : c'est lui qui décide.
"""

from __future__ import annotations

import re


class ParametreInvalide(ValueError):
    def __init__(self, nom: str, raison: str):
        super().__init__(f"« {nom} » : {raison}")
        self.nom, self.raison = nom, raison


def _texte(nom: str, v, p: dict) -> str:
    if not isinstance(v, str):
        raise ParametreInvalide(nom, "texte attendu")
    if any(ord(c) < 0x20 or ord(c) == 0x7F for c in v):
        raise ParametreInvalide(nom, "caractère de contrôle interdit")
    if p.get("type") == "choice":
        if v not in (p.get("choices") or []):
            raise ParametreInvalide(nom, "valeur hors des choix")
        return v
    if v == "" and p.get("required"):
        raise ParametreInvalide(nom, "obligatoire")
    if p.get("max_length") and len(v) > p["max_length"]:
        raise ParametreInvalide(nom, f"plus de {p['max_length']} caractères")
    if p.get("pattern") and not re.fullmatch(f"(?:{p['pattern']})", v):
        raise ParametreInvalide(nom, "ne respecte pas le format attendu")
    return v


def valider(declaration: dict, recus: dict) -> dict:
    """Renvoie les paramètres typés, prêts à être placés dans l'ordre signé."""
    params = {p["name"]: p for p in declaration.get("params", [])}
    for nom in recus:
        if nom not in params:
            raise ParametreInvalide(nom, "paramètre inconnu")
    sortie: dict = {}
    for nom, p in params.items():
        v = recus.get(nom)
        if v is None or (v == "" and p.get("type") != "string"):
            if p.get("required"):
                raise ParametreInvalide(nom, "obligatoire")
            continue
        t = p.get("type")
        if t in ("string", "choice"):
            sortie[nom] = _texte(nom, v, p)
        elif t == "int":
            if isinstance(v, bool):
                raise ParametreInvalide(nom, "entier attendu")
            try:
                n = int(v) if not isinstance(v, float) or v.is_integer() else None
            except (TypeError, ValueError):
                n = None
            if n is None or (isinstance(v, str) and not re.fullmatch(r"-?[0-9]+", v.strip())):
                raise ParametreInvalide(nom, "entier attendu")
            if p.get("min") is not None and n < p["min"]:
                raise ParametreInvalide(nom, f"inférieur à {p['min']}")
            if p.get("max") is not None and n > p["max"]:
                raise ParametreInvalide(nom, f"supérieur à {p['max']}")
            sortie[nom] = n
        elif t == "bool":
            if not isinstance(v, bool):
                raise ParametreInvalide(nom, "oui ou non attendu")
            sortie[nom] = v
        else:
            raise ParametreInvalide(nom, "type inconnu")
    return sortie
