# Kantama — guide du développeur

La console qui centralise tous les projets d'un dev, quelle que soit la plateforme, avec un espace propre à chaque projet. Et le panneau qui ne peut pas le trahir.

- **Tous les projets, toutes les plateformes** : VPS, Vercel, Cloudflare, Supabase, EAS…
- **Un espace par projet** : chaque projet déclare ses actions métier dans `kantama.yaml`, et la console génère l'interface.
- **Le central est aveugle** : chaque action est signée par passkey sur l'appareil du dev et **vérifiée par l'agent** ; liste fermée d'actions, jamais de shell.

## Dépôt

| Dossier | Contenu |
|---|---|
| `agent/` | Agent Go installé sur chaque serveur (Apache-2.0) |
| `serveur/` | Serveur central (FastAPI + PostgreSQL), AGPL-3.0 |
| `console/` | Console web (Next.js) : relire et signer, le central ne fait que transporter (AGPL-3.0) |
| `mobile/` | App iOS et Android (Expo) : relire et signer par passkey native, ordres à signer, alertes (`mobile/README.md`) |
| `spec/` | Schéma de `kantama.yaml` (Apache-2.0) |
| `exemples/` | Exemple de manifeste (KALOUM-SHOP) |
| `docs/` | Architecture et protocoles |
| `image/`, `ha/`, `plateformes/` | Image tout-en-un, app Home Assistant, manifestes Umbrel, CasaOS, TrueNAS, Unraid |

## Agent

```sh
cd agent
go test ./...
go run ./cmd/kantama agent manifeste ../exemples/kaloum-shop.kantama.yaml
go run ./cmd/kantama agent enroler   --central https://central.exemple --code K7Q-4M2-XP9
go run ./cmd/kantama agent connecter --central https://central.exemple --manifeste ../exemples/kaloum-shop.kantama.yaml
KANTAMA_DOCKER=1 go test ./internal/deploiement/ -run Reel -v   # essais réels Git + Docker + kamal-proxy (lots 3a et 3b)
KANTAMA_DOCKER=1 go test ./internal/actions/ -run Reel -v       # essai réel des actions métier (lot 4)
KANTAMA_DOCKER=1 go test ./internal/central/ -run Reel -v       # essai réel des variables chiffrées (lot 5)
KANTAMA_DOCKER=1 go test ./internal/sauvegardes/ -run Reel -v   # essai réel des sauvegardes (lot 5)
go build -o kantama-factice ./cmd/kantama-factice              # serveur factice des plateformes, pour les essais (lot 6)
```

## Serveur central (lots 1 et 2)

```sh
docker compose -p kantama -f serveur/docker-compose.yml up -d   # PostgreSQL sur 127.0.0.1:5510
cd serveur
python -m venv .venv && .venv/Scripts/python -m pip install -e ".[dev]"   # bin/ sous Linux
.venv/Scripts/alembic upgrade head
.venv/Scripts/uvicorn kantama_central.app:app --host 127.0.0.1 --port 8180
.venv/Scripts/python -m pytest                                          # tous les tests du central, vraie base
.venv/Scripts/python outils/bout_en_bout.py CHEMIN/kantama(.exe) ../exemples/kaloum-shop.kantama.yaml
.venv/Scripts/python outils/deploiement_bout_en_bout.py CHEMIN/kantama(.exe)                     # lot 3 : Docker requis
.venv/Scripts/python outils/actions_bout_en_bout.py CHEMIN/kantama(.exe)                         # lot 4 : Docker requis
```

Réglages (`KANTAMA_…`) : `BASE_URL`, `RP_ID`, `ORIGINES` (liste JSON), `COOKIE_SECURISE`, `URL_PUBLIQUE`
(adresse du central telle que l'agent la joint, reprise dans la commande d'enrôlement).
L'essai de bout en bout lance le vrai serveur et le vrai binaire de l'agent : enrôlement par code,
approbation par empreinte, connexion sortante, puis cinq ordres signés (acceptés ou refusés par l'agent).

## Console web (lot 2)

```sh
cd console
pnpm install
pnpm styles                      # recopie les feuilles validées de docs/ecrans/v8 dans app/kantama.css
pnpm build && KANTAMA_CENTRAL=http://127.0.0.1:8180 pnpm start   # http://localhost:3000
node outils/bout_en_bout.mjs CHEMIN/kantama(.exe) ../exemples/kaloum-shop.kantama.yaml DOSSIER_CAPTURES
node outils/deploiement_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES                     # lot 3 : Docker requis
node outils/previsualisation_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES                # lot 3b : Docker requis, ~4 min
node outils/actions_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES                         # lot 4 : Docker requis
node outils/secrets_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES                         # lot 5 : Docker requis
pnpm test                        # chiffrement WebCrypto contre les vecteurs partagés avec l'agent
```

Les essais prennent le port 3100 pour la console (`KANTAMA_PORT_CONSOLE`), le central sur un port libre.

`/v1/*` est relayé au central par la console elle-même (`app/v1/[...chemin]/route.ts`, adresse lue à
l'exécution) : même origine pour le cookie de session et pour WebAuthn (`localhost` en local).
L'essai de bout en bout pilote un vrai Chrome (deux authentificateurs WebAuthn virtuels, « PC » et
« téléphone ») contre le vrai central et le vrai agent : création d'espace, second appareil, enrôlement,
action préparée depuis le formulaire généré, relue et signée, action « double », journal, reconnexion.

## Déployer un service (lot 3a)

Un service construit et mis en ligne par l'agent se déclare `kind: app` :

```yaml
services:
  - name: web
    kind: app
    deploy:
      repo: git@github.com:vous/projet.git   # clé de déploiement en lecture seule, sur le serveur
      branch: main                           # seuls les commits de main sont déployables
      context: .                             # dossier de build ; dockerfile: Dockerfile par défaut
      port: 3000
      health: /up                            # le trafic ne bascule qu'une fois ce chemin en 200
      hosts: { production: [projet.exemple.com] }
      tls: true                              # Let's Encrypt automatique
      env_file: /etc/kantama/projet/web.env  # facultatif
```

La console liste les derniers commits de la branche ; « Déployer » prépare un ordre `core.deploy` qui
fige le SHA complet, signé par passkey. L'agent construit l'image sur le serveur, démarre le conteneur
et bascule kamal-proxy (ports 80/443 ; `--port-http` / `--port-https` pour les essais). « Revenir à »
rebascule sur la version précédente, gardée arrêtée, sans reconstruire.

## Prévisualiser une branche (lot 3b)

Ajoutez `previews` au bloc `deploy` : toute autre branche que `branch` peut alors être mise en ligne sur
sa propre adresse, à côté de la production.

```yaml
    deploy:
      branch: main
      previews:
        environment: preproduction            # environnement où se signent les ordres de prévisualisation
        host: "{branch}.preview.exemple.com"  # {branch} = la branche en slug DNS (feature/x → feature-x)
        max: 5                                # en ligne à la fois (défaut 3)
        ttl: 72h                              # retirée d'office 72 h après sa dernière mise en ligne
```

La page Déploiements liste les branches du dépôt (hors production) avec leur dernier commit ;
« Prévisualiser » prépare un ordre `core.preview.deploy` qui fige la branche **et** le SHA complet, signé
par passkey ; l'agent vérifie que le commit est sur cette branche, construit l'image et la sert par un
service kamal-proxy distinct, sans toucher à la production. « Retirer » (`core.preview.remove`) enlève
l'adresse, le conteneur et l'image. À l'échéance, l'agent retire de lui-même et le signale (avis signé,
visible dans Activité). Avec `tls: true`, prévoyez un DNS générique `*.preview.exemple.com`.

Construire pour un serveur Linux depuis Windows ou macOS :

```sh
GOOS=linux GOARCH=amd64 go build -trimpath -o bin/kantama-linux-amd64 ./cmd/kantama
```

## Exécuter une action métier (lot 4)

Chaque action déclarée dans `kantama.yaml` s'exécute **dans son service**, en argv, jamais par un shell :

```yaml
services:
  - name: api_payment
    kind: compose
    compose: infra/docker-compose.prod.yml   # relatif au dossier de kantama.yaml
actions:
  - id: payments.reconcile
    label: Relancer la vérification d'un paiement
    level: single
    params: [{name: reference, type: string, required: true, pattern: "PAY-[0-9]{1,12}"}]
    run:
      service: api_payment                   # docker compose -f … exec -T api_payment …
      command: [python, -m, app.ops.paiements, reconcile, --reference, "{reference}"]
      timeout: 2m                            # puis SIGTERM, puis SIGKILL après 10 s
```

Pour un service `kind: app`, la commande tourne dans le conteneur en ligne de l'environnement choisi
(`docker exec`). `core.service.restart` redémarre le service (compose) ou ce conteneur. Une action ne
tourne qu'une fois à la fois par environnement : un second ordre est refusé par l'agent. La console
montre la sortie en direct puis le résultat signé (code de sortie, durée, lignes) ; `succeeded`
seulement si le code vaut 0.

> La sortie passe par le central **en clair**. L'agent y masque les valeurs des variables qu'il a écrites
> (lot 5) et les motifs évidents (mots de passe, jetons, clés), mais une action ne doit pas afficher de secret.
> Pour l'arrêt sur délai, l'agent utilise l'image `busybox:1.37.0` (tirée au premier dépassement).

## Surveiller (lot 5)

L'agent sonde depuis le serveur, en sortie, toutes les 30 s : `health.http` des services, et `deploy.health`
des services « app » en ligne à travers kamal-proxy. Il relève aussi l'échéance et l'émetteur des
certificats des domaines de `deploy.hosts` (toutes les 6 h).

```yaml
services:
  - name: api
    kind: compose
    compose: infra/docker-compose.prod.yml
    health: {http: "http://127.0.0.1:8080/health", expect: 200}   # sondé tel quel, sans suivre les redirections
```

```sh
kantama agent connecter --central URL --manifeste kantama.yaml --sondes 30s --certificats public   # ou local (kamal-proxy)
```

Le central ouvre une alerte quand une sonde échoue 3 fois de suite, quand un agent ne bat plus depuis 45 s,
quand un certificat expire dans 14 jours (panne à 3), ou quand un ordre échoue. États : ouverte, prise en
main, en sommeil, résolue (d'elle-même au retour du service). Page **Alertes** de la console ; réglages :
un **webhook** par espace, signé HMAC-SHA256 (secret montré une seule fois), et une **page de statut
publique** `/statut/<espace>` où l'on publie les projets un par un, sans aucune donnée sensible.
Une alerte ne déclenche jamais d'ordre. Détails : `docs/protocole-central-agent.md` §9.

```sh
node outils/surveillance_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES   # lot 5 : sans Docker
```

Réglages du central (`KANTAMA_…`) : `SONDE_ECHECS`, `MUET_S`, `SURVEILLANCE_S`, `CERT_ALERTE_J`, `CERT_PANNE_J`,
`WEBHOOK_DELAI_S`, `WEBHOOK_ESSAIS`, `WEBHOOK_RESEAU_LOCAL` (essais seulement).

## Variables et secrets (lot 5)

Page **Variables** d'un projet : par environnement et par service, des noms, des versions, des auteurs —
jamais une valeur. Chaque valeur est **chiffrée dans votre navigateur** pour la clé de l'agent du projet
(clé annoncée signée par l'agent ; son empreinte est affichée, comparez-la avec `kantama agent
empreinte`). Le serveur central ne voit que des chiffrés et ne peut ni les lire, ni les modifier.

Les changements forment un **lot** (ajouts, remplacements, suppressions), relu puis signé par passkey
(`core.secrets.apply` ; **deux appareils** dans un environnement `prod…`). L'agent vérifie que le lot est
celui que vous avez signé, le déchiffre, écrit `<dossier de l'agent>/variables/<env>/<service>.env`
(lisible par lui seul), puis :

- service `kind: app` : remet en ligne la version actuelle dans un nouveau conteneur qui lit le fichier
  (sans reconstruire, bascule après contrôle de santé) ;
- service `kind: compose` : le recrée, **à condition** que son fichier compose cite le fichier :

```yaml
services:
  api_payment:
    env_file:
      - path: /var/lib/kantama-agent/variables/production/api_payment.env   # chemin affiché sur la page Variables
        required: false
        format: raw          # Compose ≥ 2.30 : valeurs prises telles quelles
```

Les valeurs connues de l'agent sont masquées (`••••`) dans toute sortie d'action envoyée au central.
Une valeur tient sur une ligne (4 096 octets au plus) : encodez en base64 une clé sur plusieurs lignes.

## Sauvegardes, tâches planifiées, erreurs (lot 5)

**Sauvegardes** — l'agent les fait sur le serveur, les chiffre pour sa propre clé (elle ne quitte pas le
serveur) et les garde sur place, avec rotation. Le central n'en voit que des métadonnées.

```yaml
backups:
  - {name: base, kind: postgres, service: postgres, database: cas, every: 24h, at: "04:00", keep: 7,
     test_every: 168h, check: "select count(*) from orders"}
  - {name: medias, kind: files, volume: kaloumshop_medias, every: 24h}   # ou path: /srv/medias
```

Page **Sauvegardes** (projet et vue d'ensemble) : « Lancer une sauvegarde » (`core.backup.run`) et « Essai de
restauration » (`core.backup.test`) sont des ordres signés (une passkey). L'essai restaure dans un conteneur
jetable sans réseau, compte tables et lignes, lance la requête témoin, puis détruit le conteneur. La
restauration réelle n'est pas encore proposée. `kantama agent connecter … --sauvegardes 30s` (0 : sur ordre).

**Déploiements reconnus** — depuis l'agent 1.9.0, une mise en production faite sur le serveur hors de Kantama
(`git pull` + `docker compose up --build`) n'ouvre plus une alerte par écart : l'agent relit la copie Git du projet
compose (propre, commit sur la branche suivie) et l'écran **Dérive** propose « Accepter ce déploiement », une seule
alerte par déploiement. Protocole §66.

**Vu d'Internet** — page d'un projet : le central interroge ses adresses publiques depuis Internet (et non depuis le
serveur). Après 2 échecs, une alerte « Injoignable depuis Internet » dit si l'agent est muet aussi (serveur coupé) ou
connecté (tunnel, DNS, proxy). Certificat vu de l'extérieur surveillé. Protocole §67.

**Entretiens planifiés** — **Alertes › Entretiens planifiés** : pendant une intervention annoncée, les alertes du projet
s'ouvrent en sommeil, sans notification, et se réveillent si elles durent après la fin. Sécurité, signalements et coûts
jamais mis en sourdine. Protocole §68.

**Mise à jour de l'agent** — depuis la version 1.8.0, page **Agents** : « Mettre à jour » prépare l'ordre signé
`core.agent.update` (version et empreinte du binaire de ce système, lues dans `/telecharger/dernier.json`) ;
l'agent télécharge, vérifie l'empreinte signée, essaie la nouvelle version sur son `kantama.yaml`, garde l'ancienne
(`kantama.<version>`) et se relance. Protocole §65.

**Copies hors site** — un bloc `offsite` (stockage compatible S3 : R2, Hetzner, B2, MinIO, AWS) et `offsite: <nom>`
sur une sauvegarde : après chaque réussite, l'agent la rechiffre pour une **clé de secours** dont la clé privée
n'est jamais sur le serveur, la dépose et relit sa taille (rotation `keep`, échec retenté toutes les heures,
alerte « copie hors site en échec »). La clé secrète du stockage est une variable Kantama (cible du nom de la
destination). `kantama agent secours generer` crée la paire ; `kantama agent secours dechiffrer COPIE.ksv`
relit une copie sans le serveur. Protocole §11.7.

**Tâches planifiées** — déclarées dans `jobs` (`every` ou `cron` UTC, `grace`). Page **Tâches planifiées** :
« Obtenir l'URL » (montrée une fois), à appeler depuis la tâche :

```sh
curl -fsS -m 10 --retry 3 "$URL/start"; commande && curl -fsS -m 10 "$URL" || curl -fsS -m 10 "$URL/fail"
```

**Erreurs** — page **Erreurs** d'un projet : « Créer le DSN », à donner au SDK Sentry de l'application
(`sentry_sdk.init(dsn=…)`). Erreurs regroupées, données personnelles jetées ou masquées. Détails :
`docs/protocole-central-agent.md` §11 à §13.

```sh
KANTAMA_DOCKER=1 go test ./internal/sauvegardes/ -run Reel -v                     # vraie base PostgreSQL (Docker)
node outils/sauvegardes_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES      # lot 5 : Docker requis
```

Réglages du central : `URL_RECEPTION` (adresse publique des signaux et des DSN, défaut `URL_PUBLIQUE`),
`ERREUR_CORPS_MAX`, `ERREUR_EVENEMENT_MAX`, `ERREUR_DEBIT_MIN`, `ERREUR_RECRUDESCENCE`, `ERREUR_RETENTION_J`,
`ERREUR_GROUPE_RETENTION_J`.

## Plateformes et coûts (lot 6)

Un projet relie ses plateformes gérées — **Vercel, Cloudflare, Supabase, Expo (EAS), GitHub** — par des
**connecteurs** déclarés dans `kantama.yaml`. C'est l'agent qui les lit et y fait les gestes signés, avec un
jeton qu'il est **seul à connaître** : le serveur central ne le voit jamais.

```yaml
connectors:
  - {name: front, label: Site vitrine, provider: vercel, env: production, token: VERCEL_TOKEN, project: prj_8Kq…, team: team_X1…, costs: api}
  - {name: dns, provider: cloudflare, env: production, token: CF_TOKEN, zones: [exemple.com]}
  - {name: base, provider: supabase, env: production, token: SB_TOKEN, project: abcdefghijklmnopqrst}
  - {name: mobile, provider: eas, env: production, token: EXPO_TOKEN, app: 0f6c1d2e-8b7a-45e1-9c3d-2a1b0c9d8e7f}
  - {name: depot, provider: github, env: production, token: GH_TOKEN, repo: vous/projet, workflows: [deploy.yml], costs: "org:vous"}
```

1. **Le jeton** (`token` est le NOM de la variable, jamais sa valeur) se saisit sur la page **Variables**,
   cible du connecteur (« Saisir le jeton » depuis la vue du projet) : chiffré dans votre navigateur pour
   l'agent, lot relu et signé, comme toute variable. Donnez-lui les droits les plus réduits possibles.
2. **La vue du projet** montre, par plateforme, ce que l'API a rendu : déploiements et domaines (Vercel), zones
   et DNS (Cloudflare), santé et usage (Supabase), builds et soumissions (Expo), commits, PR et workflows
   (GitHub). L'agent relit toutes les 5 min (`--connecteurs 5m`) ou sur « Relire les plateformes ».
3. **Les gestes** (liste fermée, aucun destructif) se relisent et se signent dans le tiroir : redéployer ou
   promouvoir sur Vercel, purger le cache Cloudflare, relancer ou lancer un workflow GitHub. Deux appareils
   dans un environnement `prod…` (sauf la purge). L'agent n'appelle que des adresses **fixes**
   (`https://api.vercel.com`…), jamais une URL venue du manifeste ou du central.
4. **La page Coûts** (projet et espace) donne, par plateforme et par mois, chaque chiffre **avec sa source** :
   lu par l'API de facturation (Vercel, GitHub) ou coût mensuel fixe saisi (Cloudflare, Supabase, Expo, serveur…).
   Aucun chiffre estimé, aucune conversion de devise.

**Projet sans serveur** (site sur Vercel, base sur Supabase…) : installez l'agent où vous voulez (petit VPS,
machine de l'équipe toujours allumée, conteneur) avec un `kantama.yaml` qui ne déclare que des connecteurs ;
ni services ni Docker nécessaires, un accès sortant suffit. Détails : `docs/protocole-central-agent.md` §14 à §19.

```sh
KANTAMA_ESSAI=c6 node outils/connecteurs_navigateur.mjs CHEMIN/kantama(.exe) CHEMIN/kantama-factice(.exe) DOSSIER_CAPTURES   # sans Docker
```

Les essais visent le serveur factice local (`kantama-factice`, `--essai-connecteurs`, accepté seulement si
`KANTAMA_ESSAI` est posé) : jamais un compte, un jeton ou une API réels.

## Brancher un assistant (lot 6, serveur MCP)

Le central expose un serveur **MCP** (Model Context Protocol) sur `/mcp` (Streamable HTTP). Un assistant
(Claude Code, Claude Desktop…) y **consulte** projets, agents, déploiements, alertes, erreurs, sauvegardes,
journal et ordres, et peut **préparer** un ordre : jamais le signer. L'ordre préparé arrive dans **À signer**,
marqué « préparé par l'assistant », et attend votre passkey comme n'importe quel autre (5 minutes).

1. Console → **Assistants (MCP)** → « Créer le jeton » : nom, portée (lecture seule, ou lecture + préparation),
   échéance (7 à 365 jours). Le jeton `kmcp_…` n'est montré qu'une fois ; il se révoque d'un clic.
2. Brancher le client :

```sh
# Claude Code
claude mcp add --transport http kantama https://central.exemple/mcp --header "Authorization: Bearer kmcp_…"
```

```jsonc
// .mcp.json d'un projet (le jeton reste dans l'environnement : KANTAMA_MCP_JETON)
{ "mcpServers": { "kantama": { "type": "http", "url": "https://central.exemple/mcp",
  "headers": { "Authorization": "Bearer ${KANTAMA_MCP_JETON}" } } } }
```

Un client de bureau qui ne sait lancer que des commandes locales passe par le pont stdio, un seul fichier
sans dépendance (Python 3.10+) : `serveur/outils/pont_mcp.py`.

```json
{ "mcpServers": { "kantama": { "command": "python", "args": ["chemin/vers/pont_mcp.py", "https://central.exemple/mcp"],
  "env": { "KANTAMA_MCP_JETON": "kmcp_…" } } } }
```

Outils : `lister_projets`, `lister_agents`, `voir_projet`, `lister_deploiements`, `lister_alertes`, `lister_erreurs`,
`lister_sauvegardes`, `lire_journal`, `lister_ordres`, `voir_ordre`, `preparer_ordre`. Chaque appel est inscrit au
journal chaîné (`assistant.appel`, avec le nom du jeton, jamais sa valeur). Détails : `docs/protocole-central-agent.md` §20 à §23.

```sh
cd serveur && .venv/Scripts/python -m pytest -q tests/test_assistants.py         # vrai client MCP (SDK officiel)
cd console && node outils/assistants_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES   # Docker requis
```

Réglages du central : `URL_MCP` (adresse publique du point, défaut `URL_PUBLIQUE/mcp`), `URL_CONSOLE` (liens
« relire et signer », défaut : première origine), `MCP_ORIGINES`, `MCP_APPELS_MIN`, `MCP_PREPARATIONS_MIN`,
`MCP_BROUILLONS_MAX`.

Lire d'abord : `docs/architecture.md`, `docs/protocole-ordres-signes.md`, `docs/protocole-central-agent.md`.

## App mobile (iOS et Android)

`mobile/` : l'écran de confiance du téléphone (Expo SDK 58, passkeys natives). Le téléphone se lie depuis la
console (**Appareils › Ajouter un appareil › Lier un téléphone avec l'app Kantama** : QR à usage unique, code
d'appairage comparé, ajout signé), relit chaque ordre dans ses octets, retrouve le nombre affiché par la console
et signe ; les notifications ne portent jamais le contenu d'un ordre. Avant le premier build EAS : domaine,
Team ID Apple, empreinte du certificat Android, origines du central — tout est dans `mobile/README.md`.

```sh
cd mobile && pnpm install --frozen-lockfile && pnpm exec tsc --noEmit && pnpm exec eslint . && pnpm test
npx expo export --platform ios --output-dir dist-ios && npx expo export --platform android --output-dir dist-android
cd ../console && pnpm build && node outils/mobile_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
```

Réglages du central : `KANTAMA_ORIGINES` (ajouter `android:apk-key-hash:…`), `KANTAMA_URL_MOBILE`,
`KANTAMA_PUSH_URL`, `KANTAMA_PUSH_JETON`. Console : `KANTAMA_APPLE_TEAM_ID`, `KANTAMA_IOS_BUNDLE_ID`,
`KANTAMA_ANDROID_PACKAGE`, `KANTAMA_ANDROID_SHA256` (fichiers `/.well-known/…`).

## L'espace d'un projet (écrans fidèles)

Le menu d'un projet suit la planche : Vue du projet, Architecture, Observer, Journaux, Actions, Déploiements,
Variables, Sauvegardes, Réglages (tâches, erreurs, coûts et activité restent rangés sous leur entrée).

- **Architecture** : la carte est tirée de l'inventaire de l'agent (machine, services des fichiers compose et leurs
  `depends_on`, services `app` derrière kamal-proxy, plateformes) ; cliquer un service montre son état et ses actions.
- **Observer** : séries réelles (`--mesures 30s` côté agent) : processeur, mémoire, latences des sondes, requêtes
  vues par kamal-proxy ; les ordres signés sont gravés dans les courbes.
- **Journaux** : lus à la demande par l'agent dans `docker logs`, masqués avant l'envoi ; rien n'est gardé par le central.
- **Montant inhabituel** : déclarer sur un paramètre entier

```yaml
      - {name: amount, label: Montant, type: int, required: true, unusual: {above: 5000000, times_average: 3, unit: GNF}}
```

  Au-delà, « J'ai vérifié ce montant » se coche à la relecture et entre dans l'ordre signé ; l'agent le revérifie.
- **Réglages** : mettre en pause (une signature) ou retirer le projet (nom exact, puis deux appareils) ; rien n'est
  effacé sur le serveur.
