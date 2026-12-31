# Serveur central de Kantama (FastAPI). Applique les migrations Alembic au démarrage, puis sert sur le port 8190.
#   docker build -t kantama-central serveur/
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

# Dépendances d'abord (couche gardée en cache tant que pyproject.toml ne change pas).
COPY pyproject.toml ./
RUN mkdir kantama_central && touch kantama_central/__init__.py \
 && pip install . \
 && pip uninstall -y kantama-serveur \
 && rm -rf kantama_central

# Code exécuté depuis /app (et non depuis site-packages) : alembic et uvicorn importent kantama_central d'ici.
COPY alembic.ini ./
COPY migrations ./migrations
COPY kantama_central ./kantama_central

RUN useradd --system --uid 10001 --home-dir /app kantama && chown -R kantama /app
USER kantama

EXPOSE 8190
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD python -c "import os,urllib.request as u; u.urlopen(u.Request('http://127.0.0.1:8190/v1/sante', headers={'Host': os.environ.get('KANTAMA_RP_ID', 'localhost')}), timeout=4)" || exit 1

CMD ["sh", "-c", "alembic upgrade head && exec uvicorn kantama_central.app:app --app-dir /app --host 0.0.0.0 --port 8190 --ws websockets-sansio --log-level warning"]
