# Kantama

**The production console where nothing ships without your signature.** Your projects, servers and backups on one
screen. Every sensitive action — deploy, rollback, restore, rotate a secret — is signed with a passkey on your own
device and verified by the agent running on your server. The central server only carries signed orders: it cannot
act on its own, and there is no remote shell.

*Français : [LISEZMOI.md](LISEZMOI.md). The console and the documentation are in French for now.*

## Self-host it

One image, one port (**8190**), one volume (**`/data`**), one setting (**`KANTAMA_ADRESSE`**):

```sh
docker run -d --name kantama --restart unless-stopped \
  -p 8190:8190 -v kantama:/data \
  -e KANTAMA_ADRESSE=https://kantama.example.com ghcr.io/moussadjoulde/kantama
```

Passkeys require **https** and a stable host name: put your HTTPS proxy or tunnel in front of port 8190
(`http://localhost:8190` works for a local trial). The image bundles PostgreSQL 16, the central server, the console
and the agent binaries, generates its own keys on first start and keeps a daily backup of the database.

| Platform | Where |
|---|---|
| Docker Compose (separate PostgreSQL) | [`image/compose.yml`](image/compose.yml) |
| Home Assistant (app repository) | [`ha/`](ha) — add this repository's URL under Settings › Apps › ⋮ › Repositories |
| Umbrel, CasaOS, TrueNAS, Unraid | [`plateformes/`](plateformes) |

Agents on your other servers connect to `KANTAMA_ADRESSE`: it must be reachable from them (Internet, VPN or LAN).

## What's inside

| Folder | Content | Licence |
|---|---|---|
| `serveur/` | Central server (FastAPI, PostgreSQL) | AGPL-3.0 |
| `console/` | Web console (Next.js) | AGPL-3.0 |
| `mobile/` | iOS and Android app (Expo) | AGPL-3.0 |
| `agent/` | Agent installed on each server (Go) | Apache-2.0 |
| `spec/`, `exemples/` | `kantama.yaml` schema and an example manifest | Apache-2.0 |
| `image/`, `ha/`, `plateformes/` | All-in-one image and platform packages | AGPL-3.0 |
| `docs/` | Architecture, protocols, developer guide | AGPL-3.0 |

Kantama is free, with no paid plan and no limit. Development: [`docs/developpement.md`](docs/developpement.md).
Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Security reports: [SECURITY.md](SECURITY.md).
