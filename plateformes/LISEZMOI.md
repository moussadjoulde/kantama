# Kantama sur Umbrel, CasaOS, TrueNAS et Unraid

Chaque dossier contient le manifeste d'un magasin d'apps. Tous lancent la même image tout-en-un
(`image/Dockerfile`) : un port, **8190**, et un volume, **`/data`**.

| Plateforme | Fichier | Comment l'installer |
|---|---|---|
| Umbrel | `umbrel/` (magasin communautaire : `umbrel-app-store.yml` + `kantama-console/`) | App Store › ⋯ › Magasins communautaires › adresse du dépôt |
| CasaOS / ZimaOS | `casaos/Apps/Kantama/docker-compose.yml` | App Store › Ajouter une source, ou « Installer une app personnalisée » › Importer ce fichier |
| TrueNAS (24.10 et après) | `truenas/kantama.yaml` | Apps › Découvrir › ⋮ › Installer via YAML : coller le fichier, remplacer le chemin du dataset |
| Unraid | `unraid/kantama.xml` | Docker › Ajouter un conteneur › Modèle (ou dépôt de modèles dans Community Applications) |

## La seule chose à régler : l'adresse https

Kantama se connecte par **passkey**. Les navigateurs ne permettent les passkeys qu'en **https**, sous un nom
stable (seule exception : `http://localhost`). L'adresse locale de ces plateformes (`http://umbrel.local:8190`,
`http://casaos.local:8190`, `http://tower:8190`…) ne suffit donc pas : donnez à Kantama une adresse https qui
mène au port 8190 (tunnel Cloudflare ou Tailscale, proxy HTTPS de la plateforme), puis :

- là où la plateforme a un formulaire de variables (CasaOS, TrueNAS, Unraid) : `KANTAMA_ADRESSE=https://…` ;
- sinon (Umbrel) : écrivez l'adresse sur la première ligne du fichier `adresse` des données de l'app
  (`/data/adresse` dans le conteneur), puis redémarrez l'app.

Ne changez plus l'adresse une fois des passkeys créées : elles y sont liées.

Désinstaller l'app efface ses données sur CasaOS (le dossier `/DATA/AppData/kantama/data` est vidé) : gardez une
copie de `sauvegardes/` et de `secrets.json` avant.

## Nom de l'image

L'image `ghcr.io/moussadjoulde/kantama` est publiée à chaque version (amd64 et arm64). Umbrel demande en
plus une image épinglée par empreinte (`@sha256:…`), à ajouter à la publication.
