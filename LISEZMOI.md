# Kantama

**La console de production où rien ne part sans votre signature.** Vos projets, vos serveurs et vos sauvegardes sur
un seul écran. Chaque geste sensible — déployer, revenir en arrière, restaurer, changer un secret — est signé par
passkey sur votre appareil et vérifié par l'agent installé sur votre serveur. Le central ne fait que transporter des
ordres signés : il ne peut rien faire de lui-même, et il n'y a pas de shell à distance.

*English: [README.md](README.md).*

## L'héberger chez soi

Une image, un port (**8190**), un volume (**`/data`**), un réglage (**`KANTAMA_ADRESSE`**) :

```sh
docker run -d --name kantama --restart unless-stopped \
  -p 8190:8190 -v kantama:/data \
  -e KANTAMA_ADRESSE=https://kantama.maison.fr ghcr.io/moussadjoulde/kantama
```

Les passkeys exigent **https** et un nom stable : placez votre proxy HTTPS ou un tunnel devant le port 8190
(`http://localhost:8190` suffit pour un essai sur la machine). L'image contient PostgreSQL 16, le central, la console
et les binaires de l'agent ; elle crée ses clés au premier démarrage et garde une sauvegarde quotidienne de la base.

| Plateforme | Où |
|---|---|
| Docker Compose (PostgreSQL à part) | [`image/compose.yml`](image/compose.yml) |
| Home Assistant (dépôt d'apps) | [`ha/`](ha) — ajoutez l'adresse de ce dépôt dans Paramètres › Apps › ⋮ › Dépôts |
| Umbrel, CasaOS, TrueNAS, Unraid | [`plateformes/`](plateformes) |

Les agents de vos autres serveurs se connectent à `KANTAMA_ADRESSE` : elle doit être joignable depuis eux.

## Contenu et licences

Central, console, app mobile et paquets des plateformes : **AGPL-3.0** ([LICENSE](LICENSE)). Agent, schéma de
`kantama.yaml` et exemples : **Apache-2.0** (`agent/LICENSE`, `spec/LICENSE`, `exemples/LICENSE`).

Kantama est gratuit, sans formule payante ni limite. Développer : [`docs/developpement.md`](docs/developpement.md).
Contribuer : [CONTRIBUTING.md](CONTRIBUTING.md). Signaler une faille : [SECURITY.md](SECURITY.md).
