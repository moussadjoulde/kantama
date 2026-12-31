# Image tout-en-un de Kantama

Une seule image pour héberger Kantama chez soi : PostgreSQL 16, le serveur central, la console et les binaires de
l'agent (Linux amd64 et arm64, Windows amd64), servis sur **un seul port, 8190**. Toutes les données vivent dans
**`/data`** : la base (`postgres/`), les secrets générés (`secrets.json`) et les sauvegardes (`sauvegardes/`).

## Démarrer

```sh
docker build -f image/Dockerfile -t kantama .            # depuis la racine du dépôt
docker run -d --name kantama --restart unless-stopped \
  -p 8190:8190 -v kantama:/data \
  -e KANTAMA_ADRESSE=https://kantama.maison.fr kantama
```

Puis ouvrez `KANTAMA_ADRESSE` et créez votre espace. Avec PostgreSQL à part : `docker compose up -d` (voir
`compose.yml`).

## Un seul réglage : `KANTAMA_ADRESSE`

L'adresse publique de Kantama, telle que vos navigateurs et vos agents la joignent. Les passkeys sont liées à ce
nom : il doit être **en https** et **stable** (le changer rend inutilisables les passkeys déjà créées). Devant le port
8190, placez votre proxy HTTPS (Caddy, Traefik, Nginx) ou un tunnel. Seule exception : `http://localhost:8190`, pour
un essai sur la machine elle-même (c'est la valeur prise si `KANTAMA_ADRESSE` est absente).

Tous les autres réglages du central restent possibles (`KANTAMA_…`, voir `production/.env.example`) et gardent la
main sur ce qui est déduit de l'adresse (docs/protocole-central-agent.md §69).

## Ce que fait le conteneur

- Au premier démarrage : crée la base dans `/data/postgres` (aucune écoute réseau, socket Unix seulement) et les
  clés de chiffrement dans `/data/secrets.json` (lisible par l'utilisateur `kantama` seul).
- À chaque démarrage : une sauvegarde de la base (si elle existe déjà), puis les migrations.
- Chaque jour : une sauvegarde `pg_dump` ; les 7 plus récentes sont gardées dans `/data/sauvegardes`.
- Les agents de vos autres serveurs ouvrent une connexion vers `KANTAMA_ADRESSE` : elle doit être joignable depuis
  ces serveurs (Internet, VPN ou réseau local).
- Si un service s'arrête, le conteneur s'arrête : `--restart unless-stopped` le relance.

## Sauvegarder

Sauvegardez le volume `/data` en entier : sans `secrets.json`, les canaux de notification et les secrets SSO déjà
enregistrés deviennent illisibles.
