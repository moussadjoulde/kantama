"""Lot N7 : conteneurs (§59, D356 à D361) — ce que fait le CENTRAL : gestes du socle préparés comme tout ordre (paramètres
bornés, l'agent revérifie les bornes DÉCLARÉES), topologie avec ports, volumes et noms de variables relayée telle quelle.
Ce que l'AGENT garantit (argv exact, --no-deps, bornes, refus d'un agent ancien) est essayé en Go."""

import json

import pytest
from test_connexion import _agent_approuve, _attendre, _ouvrir

SERVICE = {"name": "service", "type": "choice", "required": True, "choices": ["celery_worker", "nginx"]}
DECLARATIONS = [
    {"id": "core.service.stop", "label": "Arrêter un service", "level": "single", "environments": [], "params": [SERVICE]},
    {"id": "core.service.start", "label": "Démarrer un service", "level": "single", "environments": [], "params": [SERVICE]},
    {
        "id": "core.service.scale",
        "label": "Mettre un service à l'échelle",
        "level": "single",
        "environments": [],
        "params": [{**SERVICE, "choices": ["celery_worker"]}, {"name": "replicas", "type": "int", "required": True, "min": 0, "max": 20}],
    },
]
TOPOLOGIE = {
    "machine": None,
    "compose": [],
    "proxy": "",
    "containers": [
        {
            "name": "kaloum-shop-nginx-1",
            "service": "nginx",
            "env": "",
            "image": "nginx:1.27-alpine",
            "state": "running",
            "ports": ["0.0.0.0:443→443/tcp"],
            "mounts": ["bind /var/lib/kaloumshop-urgence → /etc/nginx/urgence (ro)"],
            "env_names": ["TZ"],
        }
    ],
}


@pytest.mark.asyncio
async def test_gestes_et_topologie(serveur, http):
    pk, auth, a = _agent_approuve(http, "conteneurs")
    ws = await _ouvrir(serveur, a)
    await ws.recv()
    await ws.send(
        json.dumps(
            {
                "type": "inventory",
                "services": [],
                "topology": TOPOLOGIE,
                "manifest": {"project": "demo", "label": "Démo", "sha256": "ab" * 32, "environments": ["production"], "declarations": DECLARATIONS},
            }
        )
    )
    assert await _attendre(lambda: http.get("/v1/projets", headers=auth).json() != [])
    p = http.get("/v1/projets/demo", headers=auth).json()
    c = p["topologie"]["containers"][0]
    assert c["ports"] == ["0.0.0.0:443→443/tcp"] and c["env_names"] == ["TZ"]

    def preparer(action, params):
        return http.post("/v1/ordres/preparation", json={"projet": "demo", "env": "production", "action": action, "params": params}, headers=auth)

    assert preparer("core.service.stop", {"service": "celery_worker"}).status_code == 201
    assert preparer("core.service.start", {"service": "inconnu"}).status_code == 422
    assert preparer("core.service.scale", {"service": "celery_worker", "replicas": 25}).status_code == 422
    assert preparer("core.service.scale", {"service": "nginx", "replicas": 2}).status_code == 422
    assert preparer("core.service.scale", {"service": "celery_worker", "replicas": 3}).status_code == 201
    await ws.close()
