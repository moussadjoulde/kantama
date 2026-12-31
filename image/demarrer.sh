#!/bin/bash
# Démarrage de l'image tout-en-un : PostgreSQL (sauf base externe), migrations, central, console, Caddy (port 8190)
# et sauvegarde quotidienne. Si l'un des services s'arrête, tout s'arrête : la plateforme (Docker, Home Assistant…)
# relance le conteneur. Toutes les données sont dans $KANTAMA_DONNEES (/data).
set -euo pipefail

export KANTAMA_DONNEES="${KANTAMA_DONNEES:-/data}"
DONNEES="$KANTAMA_DONNEES"

# Lancé en root : on prépare le volume, puis on repart sous l'utilisateur kantama (PostgreSQL refuse root).
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$DONNEES"
  chown kantama:kantama "$DONNEES"
  find "$DONNEES" -maxdepth 1 ! -user kantama -exec chown -R kantama:kantama {} +
  HOME=/opt/kantama exec setpriv --reuid=kantama --regid=kantama --init-groups "$0" "$@"
fi

# Sauvegardes, secrets et base : lisibles par kantama seul.
umask 077

dire() { printf '[kantama] %s\n' "$*"; }

# App Home Assistant (ha/) : le Supervisor écrit les options de l'app dans /data/options.json.
if [ -z "${KANTAMA_ADRESSE:-}" ] && [ -s "$DONNEES/options.json" ]; then
  KANTAMA_ADRESSE="$(python -c 'import json,sys; print((json.load(open(sys.argv[1])).get("adresse") or "").strip())' "$DONNEES/options.json")"
  export KANTAMA_ADRESSE
fi
# Plateformes sans formulaire de variables (Umbrel…) : l'adresse peut aussi être écrite dans /data/adresse.
if [ -z "${KANTAMA_ADRESSE:-}" ] && [ -s "$DONNEES/adresse" ]; then
  KANTAMA_ADRESSE="$(head -n 1 "$DONNEES/adresse" | tr -d '[:space:]')"
  export KANTAMA_ADRESSE
fi
if [ -z "${KANTAMA_ADRESSE:-}" ]; then
  export KANTAMA_ADRESSE="http://localhost:8190"
  dire "KANTAMA_ADRESSE n'est pas posée : essai local sur $KANTAMA_ADRESSE (les passkeys ne marchent qu'à cette adresse). Posez KANTAMA_ADRESSE ou écrivez l'adresse https dans $DONNEES/adresse."
fi
dire "adresse publique : $KANTAMA_ADRESSE"
# Adresse retenue (variable, /data/adresse ou options de Home Assistant), lue par la sonde de santé (sante.py).
printf '%s\n' "$KANTAMA_ADRESSE" > /tmp/kantama-adresse
mkdir -p "$DONNEES/sauvegardes"

PIDS=()
arreter() {
  dire "arrêt…"
  for ((i = ${#PIDS[@]} - 1; i >= 0; i--)); do kill -TERM "${PIDS[$i]}" 2>/dev/null || true; wait "${PIDS[$i]}" 2>/dev/null || true; done
}
trap 'arreter; exit 0' TERM INT

# ── Base ──
PG_INTERNE=0
if [ -z "${KANTAMA_BASE_URL:-}" ]; then
  PG_INTERNE=1
  PGBIN=/usr/lib/postgresql/16/bin
  PGDATA="$DONNEES/postgres"
  SOCKET=/tmp/kantama-pg
  mkdir -p "$SOCKET"
  if [ ! -s "$PGDATA/PG_VERSION" ]; then
    dire "première installation : création de la base dans $PGDATA"
    "$PGBIN/initdb" -D "$PGDATA" -U kantama --auth-local=peer --auth-host=reject -E UTF8 --locale=C.UTF-8 >/dev/null
  fi
  # Aucune écoute réseau : le central se connecte par la socket Unix, rien n'est exposé.
  "$PGBIN/postgres" -D "$PGDATA" -c listen_addresses='' -c unix_socket_directories="$SOCKET" \
    -c shared_buffers=128MB -c max_connections=50 &
  PIDS+=($!)
  for _ in $(seq 1 60); do "$PGBIN/pg_isready" -q -h "$SOCKET" -U kantama && break; sleep 1; done
  "$PGBIN/pg_isready" -q -h "$SOCKET" -U kantama || { dire "PostgreSQL ne démarre pas"; arreter; exit 1; }
  "$PGBIN/psql" -h "$SOCKET" -U kantama -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='kantama'" | grep -q 1 \
    || "$PGBIN/createdb" -h "$SOCKET" -U kantama kantama
  export KANTAMA_BASE_URL="postgresql+asyncpg://kantama@/kantama?host=$SOCKET"
fi

sauvegarder() {
  [ "$PG_INTERNE" = 1 ] || return 0
  local f
  f="$DONNEES/sauvegardes/kantama-$(date -u +%Y%m%dT%H%M%SZ).dump"
  if "$PGBIN/pg_dump" -h "$SOCKET" -U kantama -Fc -f "$f.partiel" kantama; then
    mv "$f.partiel" "$f"
    # Les 7 plus récentes sont gardées.
    ls -1t "$DONNEES"/sauvegardes/kantama-*.dump 2>/dev/null | tail -n +8 | xargs -r rm -f
    dire "sauvegarde : $(basename "$f")"
  else
    rm -f "$f.partiel"
    dire "sauvegarde échouée"
  fi
}

# Une sauvegarde avant les migrations, si la base contient déjà Kantama.
if [ "$PG_INTERNE" = 1 ] && "$PGBIN/psql" -h "$SOCKET" -U kantama -d kantama -tAc "SELECT to_regclass('alembic_version')" | grep -q alembic; then
  sauvegarder
fi

# ── Central ──
cd /opt/kantama/central
dire "migrations…"
alembic upgrade head
uvicorn kantama_central.app:app --app-dir /opt/kantama/central --host 127.0.0.1 --port 8191 --ws websockets-sansio --log-level warning &
PIDS+=($!)

# ── Console ──
# 0.0.0.0 comme en production (console/Dockerfile) : la réécriture « / » → « /accueil » repasse par l'adresse
# d'écoute, que le central refuserait (421) sous 127.0.0.1. Le port 3000 n'est pas publié hors du conteneur.
(cd /opt/kantama/console && KANTAMA_CENTRAL=http://127.0.0.1:8191 KANTAMA_TELECHARGEMENTS=/opt/kantama/telechargements \
  NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 exec node server.js) &
PIDS+=($!)

# ── Port unique ──
caddy run --config /opt/kantama/Caddyfile --adapter caddyfile &
PIDS+=($!)

# ── Sauvegarde quotidienne ──
(while sleep 86400; do sauvegarder; done) &
PIDS+=($!)

dire "Kantama écoute sur le port 8190."
set +e
wait -n
code=$?
dire "un service s'est arrêté (code $code) : arrêt de l'ensemble"
arreter
exit 1
