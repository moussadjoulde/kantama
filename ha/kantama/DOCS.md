# Kantama dans Home Assistant

Cette app fait tourner tout Kantama (base PostgreSQL, serveur central, console, binaires de l'agent) dans un seul
conteneur, sur le port **8190**. Ses données sont dans le dossier privé de l'app et partent dans les sauvegardes de
Home Assistant (l'app est arrêtée pendant la sauvegarde, pour que la base reste cohérente).

## Avant d'installer : une adresse en https

Kantama se connecte par **passkey**. Une passkey est liée à un nom de domaine et exige https : Kantama a donc besoin de
**sa propre adresse**, par exemple `https://kantama.maison.fr`, qui mène au port 8190 de Home Assistant :

- un proxy HTTPS (l'app « NGINX Home Assistant SSL proxy », Caddy, Traefik…) ;
- ou un tunnel (Cloudflare Tunnel, Tailscale Funnel…).

L'interface de Home Assistant (« ingress ») ne convient pas : elle sert l'app sous l'adresse de Home Assistant, où les
passkeys de Kantama ne peuvent pas fonctionner.

Pour un simple essai depuis la machine où tourne Home Assistant, `http://localhost:8190` est accepté.

## Réglage

| Option | Rôle |
|---|---|
| `adresse` | L'adresse publique de Kantama (https). Ne la changez pas une fois des passkeys créées : elles ne marcheraient plus. |

C'est le seul réglage : les clés de chiffrement sont créées au premier démarrage et gardées dans les données de l'app.

## Après le démarrage

1. Ouvrez votre adresse et créez votre espace (votre première passkey).
2. Dans **Agents**, ajoutez un serveur : la console donne la commande d'installation de l'agent, servie par votre
   Kantama. Vos serveurs doivent pouvoir joindre l'adresse publique.

## Sauvegardes

En plus des sauvegardes de Home Assistant, l'app garde une sauvegarde quotidienne de la base (les 7 dernières) dans
ses données. Restaurer une sauvegarde Home Assistant restaure aussi les clés : sans elles, les canaux de notification
et les secrets SSO enregistrés seraient illisibles.

## Licence

Kantama est libre : le central et la console sous AGPL-3.0, l'agent et le format des ordres sous Apache-2.0.
