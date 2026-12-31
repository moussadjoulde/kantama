# syntax=docker/dockerfile:1
# Kantama tout-en-un : PostgreSQL 16, central, console et binaires de l'agent
# dans une seule image, un seul port (8190), toutes les données dans /data. Seul réglage : KANTAMA_ADRESSE (§69).
#
#   docker build -f image/Dockerfile -t kantama .          (depuis la racine du dépôt)
#   docker run -d -p 8190:8190 -v kantama:/data -e KANTAMA_ADRESSE=https://kantama.maison.fr kantama
#
# Multi-architecture : docker buildx build --platform linux/amd64,linux/arm64 -f image/Dockerfile .
ARG AGENT_VERSION=1.9.1

# ── Agent : compilé une fois sur la machine de construction, pour les systèmes que sert /installer.sh ──
FROM --platform=$BUILDPLATFORM golang:1.27.3-bookworm AS agent
ARG AGENT_VERSION
WORKDIR /src
COPY agent/go.mod agent/go.sum ./
RUN go mod download
COPY agent/ ./
RUN set -eu; d=/sortie/$AGENT_VERSION; mkdir -p "$d"; \
    for cible in linux/amd64 linux/arm64 windows/amd64; do \
      os=${cible%/*}; arch=${cible#*/}; ext=""; [ "$os" = windows ] && ext=".exe"; \
      CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -buildvcs=false \
        -ldflags "-s -w -buildid= -X main.version=$AGENT_VERSION" -o "$d/kantama-$os-$arch$ext" ./cmd/kantama; \
    done; \
    cd "$d" && sha256sum kantama-* > SHA256SUMS && chmod 644 ./*; \
    { printf '{"version": "%s", "commit": "image", "publie_le": %s, "fichiers": {' "$AGENT_VERSION" "$(date +%s)"; \
      awk 'NR>1{printf ", "} {printf "\"%s\": \"%s\"", $2, $1}' SHA256SUMS; printf '}}\n'; } > /sortie/dernier.json

# ── Console (Next.js « standalone ») : construite pour l'architecture visée (dépendances natives) ──
FROM node:24-bookworm-slim AS console
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10 --activate
COPY console/package.json console/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY console/ ./
ENV NEXT_TELEMETRY_DISABLED=1 KANTAMA_STANDALONE=1
RUN pnpm build

FROM node:24-bookworm-slim AS node
FROM caddy:2.10-alpine AS caddy

# ── Image finale ──
FROM python:3.12-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
    NEXT_TELEMETRY_DISABLED=1 KANTAMA_DONNEES=/data
# PostgreSQL 16 depuis le dépôt officiel PGDG (Debian bookworm n'a que la 15).
RUN set -eu; apt-get update; apt-get install -y --no-install-recommends ca-certificates curl gnupg tini; \
    install -d /usr/share/postgresql-common/pgdg; \
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /usr/share/postgresql-common/pgdg/apt.gpg; \
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.gpg] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; apt-get install -y --no-install-recommends postgresql-16; \
    apt-get purge -y gnupg; apt-get autoremove -y; rm -rf /var/lib/apt/lists/*; \
    useradd --system --uid 10001 --home-dir /opt/kantama --shell /usr/sbin/nologin kantama
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=caddy /usr/bin/caddy /usr/local/bin/caddy

WORKDIR /opt/kantama/central
COPY serveur/pyproject.toml ./
RUN mkdir kantama_central && touch kantama_central/__init__.py && pip install . && pip uninstall -y kantama-serveur && rm -rf kantama_central
COPY serveur/alembic.ini ./
COPY serveur/migrations ./migrations
COPY serveur/kantama_central ./kantama_central

COPY --from=console /app/.next/standalone /opt/kantama/console
COPY --from=console /app/.next/static /opt/kantama/console/.next/static
COPY --from=console /app/public /opt/kantama/console/public
COPY --from=agent /sortie /opt/kantama/telechargements
COPY image/Caddyfile image/demarrer.sh image/sante.py /opt/kantama/
RUN chmod 755 /opt/kantama/demarrer.sh && chown -R kantama:kantama /opt/kantama

VOLUME /data
EXPOSE 8190
HEALTHCHECK --interval=30s --timeout=5s --start-period=90s --retries=3 CMD ["python", "/opt/kantama/sante.py"]
ENTRYPOINT ["tini", "--", "/opt/kantama/demarrer.sh"]
