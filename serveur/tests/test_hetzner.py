"""Lot N5 : connecteur Hetzner Cloud côté central (§57) — l'inventaire « connectors » d'un connecteur hetzner est gardé, ses
gestes proposés (snapshot, suppression d'un snapshot) aussi ; un geste inconnu est écarté. Ce que l'AGENT garantit (seul le
serveur déclaré, snapshot d'un autre serveur jamais supprimé, prix catalogue) est essayé en Go (internal/connecteurs)."""

from kantama_central import budgets, connecteurs


def test_inventaire_hetzner_nettoye():
    brut = [
        {
            "name": "hebergeur",
            "provider": "hetzner",
            "env": "production",
            "token": "HCLOUD_TOKEN",
            "token_set": True,
            "target": "serveur kaloum-shop-prod",
            "status": "ok",
            "summary": "kaloum-shop-prod · running · Falkenstein · 1 snapshot(s)",
            "sections": [
                {
                    "kind": "server",
                    "title": "Serveur",
                    "total": 1,
                    "items": [
                        {
                            "id": "4242",
                            "title": "kaloum-shop-prod",
                            "status": "ok",
                            "actions": [
                                {"id": "core.hetzner.snapshot", "label": "Prendre un snapshot", "params": {"connector": "hebergeur"}},
                                {"id": "core.hetzner.poweroff", "label": "Éteindre", "params": {"connector": "hebergeur"}},
                            ],
                        },
                    ],
                },
                {
                    "kind": "snapshots",
                    "title": "Snapshots",
                    "total": 1,
                    "items": [
                        {
                            "id": "9101",
                            "title": "avant migration",
                            "status": "ok",
                            "actions": [{"id": "core.hetzner.snapshot_delete", "label": "Supprimer ce snapshot", "params": {"connector": "hebergeur", "image": "9101"}}],
                        },
                    ],
                },
            ],
            "costs": [{"month": "2026-11", "amount": 8.092, "currency": "EUR", "source": "api", "detail": "prix mensuel catalogue TTC"}],
            "costs_mode": "api",
        }
    ]
    c = connecteurs.nettoyer(brut)[0]
    assert c["provider"] == "hetzner" and c["status"] == "ok"
    serveur = c["sections"][0]["items"][0]
    assert [a["id"] for a in serveur["actions"]] == ["core.hetzner.snapshot"]  # « éteindre » n'existe pas : écarté
    assert c["sections"][1]["items"][0]["actions"][0]["params"] == {"connector": "hebergeur", "image": "9101"}
    assert c["costs"][0]["amount"] == 8.092 and c["costs"][0]["currency"] == "EUR"
    assert budgets.ACTIONS_QUI_COUTENT["core.hetzner.snapshot"] == "hetzner" and "hetzner" in budgets.PLATEFORMES
