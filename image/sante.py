"""Sonde de santé de l'image : le central répond, à travers le port unique, sous le nom d'hôte de l'adresse publique."""

import os
import sys
import urllib.request
from urllib.parse import urlsplit


def adresse() -> str:
    # demarrer.sh y écrit l'adresse retenue, qu'elle vienne de la variable, de /data/adresse ou des options HA.
    try:
        with open("/tmp/kantama-adresse", encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return os.environ.get("KANTAMA_ADRESSE") or "http://localhost:8190"


hote = urlsplit(adresse()).netloc or "localhost"
try:
    urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8190/v1/sante", headers={"Host": hote}), timeout=4)
except Exception as e:  # noqa: BLE001
    print(e, file=sys.stderr)
    sys.exit(1)
