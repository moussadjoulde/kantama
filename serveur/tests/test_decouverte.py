"""Étape 3 : la découverte annoncée par l'agent est gardée bornée, et rien d'inattendu n'y passe."""

from kantama_central.ws import _decouverte


def test_decouverte_bornee_et_nettoyee():
    brut = {
        "at": 1795000000,
        "projects": 3,
        "other_projects": ["autre", 42, {"x": 1}],
        "untracked": [{"projet": "boutique", "service": "cache", "image": "redis:7", "etat": "running", "construit": False, "postgres": False, "env": ["A=b"]}]
        + ["pas un dict"],
        "proposal": {"compose_projet": "boutique", "services": ["web"], "backups": ["base"], "source": True, "yaml": "x" * 70000, "secret": "non"},
        "inconnu": "ignoré",
    }
    d = _decouverte(brut)
    assert d is not None
    assert d["at"] == 1795000000 and d["projects"] == 3 and d["error"] is None
    assert d["other_projects"] == ["autre", "42", ""]
    assert d["untracked"] == [{"projet": "boutique", "service": "cache", "image": "redis:7", "etat": "running", "construit": False, "postgres": False}]
    assert len(d["proposal"]["yaml"]) == 65536 and "secret" not in d["proposal"] and "inconnu" not in d
    assert _decouverte(None) is None and _decouverte("x") is None
    assert _decouverte({"error": "docker compose ls : refusé"})["proposal"] is None
