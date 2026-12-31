# Protocole serveur central ↔ agent — v1 (lots 1 à 6, app mobile, formules, équipe, facturation, cycle de vie, domaine, SSO, hors ligne, fiabilité et accès, politiques, procédures, dérive et conformité, accès d'urgence et revue des accès, budgets de coûts, déploiement compose)

Le central est **aveugle** : il transporte et mémorise, il ne peut rien ordonner seul.
Ce document fixe ce que l'agent et le central échangent. Tous les binaires sont en
**base64url sans remplissage** ; toutes les dates en **secondes Unix**.

## 1. Domaines de signature de l'agent

L'agent signe avec sa clé Ed25519 (la clé privée ne quitte jamais la machine).
Chaque usage a son préfixe, pour qu'une signature ne serve jamais à autre chose :

| Usage | Message signé |
|---|---|
| Preuve d'enrôlement | `"kantama/enrolement/v1" ‖ 0x00 ‖ code ‖ 0x00 ‖ empreinte` |
| Interrogation de l'enrôlement | `"kantama/enrolement-etat/v1" ‖ 0x00 ‖ agent_id ‖ 0x00 ‖ horodatage décimal` |
| Connexion WebSocket | `"kantama/connexion/v1" ‖ 0x00 ‖ nonce (octets bruts)` |
| Reçu d'exécution | `"kantama/recu/v1" ‖ 0x00 ‖ octets exacts du reçu (JSON)` |
| Résultat d'exécution (lot 3) | `"kantama/resultat/v1" ‖ 0x00 ‖ octets exacts du résultat (JSON)` |
| Avis sans ordre (lot 3b ; sauvegardes planifiées, lot 5 ; dérive et son attestation, lot K, §49) | `"kantama/avis/v1" ‖ 0x00 ‖ octets exacts de l'avis (JSON)` |
| Annonce de la clé de chiffrement (lot 5) | `"kantama/cle-chiffrement/v1" ‖ 0x00 ‖ octets exacts de l'annonce (JSON)` |

`empreinte` = 16 caractères hexadécimaux = les 8 premiers octets de SHA-256(clé publique brute de 32 octets).

## 2. Enrôlement

1. Dans la console, le dev crée un **code à usage unique** (`POST /v1/agents/codes`) :
   format `XXX-XXX-XXX` (alphabet sans `0 O 1 I`), valable **15 minutes**, stocké haché (SHA-256).
2. Sur le serveur : `kantama agent enroler --central URL --code K7Q-4M2-XP9`.
   L'agent crée son identité si besoin, puis envoie :

   `POST /v1/agents/enrolement`
   ```json
   {
     "code": "K7Q-4M2-XP9",
     "public_key": "<Ed25519 brute, 32 octets>",
     "fingerprint": "c41e9a075d2f7be0",
     "hostname": "cas-prod-2",
     "version": "0.4.2",
     "os": "linux/amd64",
     "proof": "<signature Ed25519, domaine « enrolement »>",
     "checks": {
       "at": 1763020800,
       "binary_sha256": "<SHA-256 du binaire en cours d'exécution>",
       "docker": { "version": "27.3.1" },
       "manifest": { "project": "kaloum-shop", "actions": 4, "environments": ["production"] },
       "containers": [{ "name": "api_core", "image": "api-core:06d7f6b", "state": "running" }]
     }
   }
   ```
   `checks` (facultatif, **hors preuve**, informatif) : ce que l'agent constate sur son serveur
   (planche v8, C:enrol-verifs) — horloge (le central en déduit l'écart), empreinte de son binaire,
   version de Docker ou l'erreur rencontrée, résumé de `kantama.yaml` si `--manifeste` est passé à
   `enroler`, 50 conteneurs au plus. Le central ne garde que ces champs, bornés, dans l'inventaire de
   l'agent jusqu'au premier inventaire réel ; ils n'autorisent rien.
   Le central vérifie : code existant, non expiré, non utilisé ; `fingerprint` recalculée
   depuis `public_key` ; preuve valide. Il **consomme le code** (même en cas d'échec de preuve,
   le code est brûlé après 5 tentatives) et crée l'agent à l'état `pending`.
   Réponse `201` : `{ "agent_id": "agt_…", "status": "pending" }`.

3. L'agent affiche son empreinte groupée par 4 : `c41e 9a07 5d2f 7be0`. La console affiche
   celle reçue. Le dev **compare les deux** puis approuve en recopiant l'empreinte :
   `POST /v1/agents/{id}/approbation` `{ "fingerprint": "c41e9a075d2f7be0", "confirmation": {…} }` (session requise).
   `confirmation` (planche v8 : « Approuver avec ma passkey ») : `{ defi_id, credential }`, assertion
   WebAuthn fraîche sur un défi demandé par `POST /v1/confirmations/options`
   `{ "but": "agent.approbation", "cible": "<agent_id>" }` ; vérifiée si présente (la console l'envoie toujours ;
   les outils d'essai en ligne de commande s'en passent).
   Une empreinte différente → `409`, l'agent reste `pending` ; « Elles diffèrent » → `POST …/refus`.

4. L'agent interroge l'état toutes les 3 s (`GET /v1/agents/enrolement/{agent_id}` avec les en-têtes
   `X-Kantama-Agent-Time` et `X-Kantama-Agent-Proof`, horodatage à ± 60 s). Réponses :
   - `{ "status": "pending" }`
   - `{ "status": "refused" }` → l'agent s'arrête
   - `{ "status": "approved", "trust": { "version": 1, "keys": [ … ] }, "policy": { "rp_id": "…", "origins": ["…"] } }`

   `trust` a exactement le format du fichier `confiance.json` de l'agent (lot 0). L'agent
   **affiche chaque passkey reçue** (libellé + 8 premiers caractères de l'identifiant) et l'écrit
   **seulement si le fichier n'existe pas encore**. Ensuite, la liste ne change que par
   `core.trust.add` / `core.trust.remove`, signés. Le central ne renvoie plus jamais `trust`
   pour cet agent (`trust_delivered = true`).

   > Limite assumée : la liste initiale est remise par le central (premier contact). Elle est
   > visible des deux côtés au moment de l'enrôlement ; un central compromis à cet instant précis
   > pourrait y glisser une passkey, que le dev verrait dans la sortie de l'agent.

## 3. Connexion WebSocket (sortante)

`GET /v1/agents/connexion` en WebSocket (`wss://` en production). Messages JSON, un par trame.

1. Central → agent : `{ "type": "challenge", "nonce": "<32 octets>" }`
2. Agent → central : `{ "type": "auth", "agent_id": "agt_…", "signature": "<domaine « connexion »>", "version": "0.4.2" }`
3. Central → agent : `{ "type": "ready", "heartbeat": 15 }` ou fermeture `4401` (preuve invalide),
   `4403` (agent non approuvé ou révoqué), `4409` (une autre connexion du même agent est déjà ouverte :
   l'ancienne est fermée, la nouvelle gagne).

Ensuite :

| Sens | Message | Rôle |
|---|---|---|
| agent → central | `{ "type": "heartbeat", "at": 1794… }` | toutes les `heartbeat` s ; sans nouvelle depuis 3 × `heartbeat`, l'agent est « muet » |
| agent → central | `{ "type": "inventory", "services": [ { "name", "image", "state", "health" } ], "manifest": { "project", "sha256", "actions": [ "escrow.release", … ] } }` | à la connexion puis à chaque changement |
| central → agent | `{ "type": "order", "envelope": { "order": "…", "approvals": [ … ] } }` | enveloppe transmise **telle quelle** (protocole des ordres signés v1) |
| agent → central | `{ "type": "receipt", "receipt": "<octets du reçu>", "signature": "<domaine « reçu »>" }` | un reçu par ordre, accepté ou refusé |
| agent → central | `{ "type": "probes", … }`, `{ "type": "certificates", … }` | mesures des sondes et relevés des certificats, non signés (lot 5, §9) |
| agent → central | `{ "type": "offline", "report": { … } }` | rapport signé d'un ordre appliqué par fichier pendant une coupure (lot G, §45), avant l'inventaire |
| central → agent | `{ "type": "offline_ack", "order_id", "receipt_sha256" }` | rapport inscrit (ou écarté) : l'agent l'efface (lot G, §45) |

### Reçu (octets signés par l'agent)

```json
{
  "v": 1,
  "order_id": "0f6c…",
  "order_sha256": "<SHA-256 des octets exacts de l'ordre>",
  "agent": "c41e9a075d2f7be0",
  "status": "refused",
  "reason": "ordre expiré",
  "at": 1794300012
}
```

`status` ∈ `accepted` (vérifié ; l'agent l'exécute ensuite, §6 et §7), `refused` (vérification ratée, ou
même action déjà en cours dans cet environnement, §7).
Le central vérifie la signature avec la clé publique de l'agent avant de l'inscrire au journal.

## 4. Journal chaîné

Chaque événement d'un espace (compte créé, passkey ajoutée, code créé, agent enrôlé / approuvé /
refusé / révoqué, connexion, ordre transmis, reçu) est une ligne :

```
empreinte = SHA-256( precedente ‖ 0x00 ‖ JSON canonique { "seq", "type", "at", "data" } )
```

`precedente` vaut 32 octets nuls pour la première ligne d'un espace. JSON canonique : clés triées,
séparateurs `,` et `:`, UTF-8, sans espace. `GET /v1/journal/verification` recalcule toute la
chaîne et renvoie la première rupture éventuelle. Le central ne modifie aucune ligne ; il n'en efface que le **début**, à
la rétention de la formule, après un point de reprise inscrit dans la chaîne (§42).

## 5. Ordres préparés par la console (lot 2)

Au lot 1, la console devait construire elle-même l'enveloppe. Au lot 2, c'est le **central** qui
prépare les octets de l'ordre à partir de la déclaration de l'action, et chaque appareil les signe :

1. **Inventaire enrichi.** L'agent joint à son inventaire la déclaration complète de chaque action
   (`declarations` : libellé, niveau `single`/`double`, environnements, paramètres typés, service,
   commande). Le central ne s'en sert que pour afficher et préparer ; l'agent revérifie tout contre
   **son propre** manifeste.
2. **Préparation** — `POST /v1/ordres/preparation {projet, env, action, params}`. Le central vérifie
   que l'action est dans la liste fermée et autorisée dans cet environnement, valide les paramètres
   comme l'agent (motif ancré `^(?:…)$`, bornes, longueur, choix, caractères de contrôle refusés,
   paramètres inconnus refusés), puis fixe les octets : JSON compact `{v, id, agent, project, env,
   action, params, issued_at, expires_at = issued_at + 300, nonce (16 octets)}`. Statut `draft`.
3. **Relecture dans le navigateur.** La console décode **ces octets-là** pour l'écran de confiance
   (jamais un résumé du central) et recalcule le défi
   `SHA-256("kantama/ordre/v1" ‖ 0x00 ‖ octets)` ; s'il diffère de celui proposé, elle refuse de signer.
4. **Approbations** — `POST /v1/ordres/{id}/approbations {credential}`. Le central vérifie l'assertion
   (retour immédiat à l'utilisateur), refuse une passkey déjà comptée ou d'un autre espace, et ajoute
   l'approbation. Au niveau atteint (1 passkey, ou 2 **distinctes** pour `double`), l'ordre passe à
   `waiting` et part vers l'agent comme au §3. L'enveloppe transmise ne contient que les quatre champs
   WebAuthn de chaque approbation.
5. **L'agent décide.** Une passkey valide pour le central mais absente de la liste de confiance de
   l'agent (ajoutée après l'enrôlement) est refusée par l'agent, reçu signé à l'appui.

Un brouillon expire au bout de 5 minutes (`410`, nouveau sceau à la préparation suivante) et peut
être abandonné (`POST /v1/ordres/{id}/abandon`). Événements du journal : `ordre.prepare`,
`ordre.signe`, `ordre.recu`, `ordre.transmis`, `ordre.recu_agent`, `ordre.abandonne`.

**Flux en direct** — `GET /v1/flux` (Server-Sent Events, session requise) pousse chaque nouvel
événement du journal de l'espace (`event: journal`, `id: seq`) ; la console s'en sert pour tenir à
jour les listes et le tiroir de signature sans recharger. Chaque inventaire reçu d'un agent de l'espace
y passe aussi (`event: inventaire`, données `{rang, agent, projet}`, **sans** `id:` : il n'entre pas au
journal chaîné), une fois inscrit en base : l'agent l'envoie **après** le résultat d'une exécution ou un
avis (il relit git et docker, plusieurs secondes sur une machine chargée), et les pages qui en affichent
le contenu (déploiements, prévisualisations, sauvegardes) relisent à son arrivée plutôt qu'après un
délai deviné. Les inventaires reçus pendant une coupure ne sont pas rejoués : au retour du flux, ces
pages relisent tout.

## 6. Exécution par l'agent : déploiement (lot 3a)

Les ordres `core.deploy {service, commit}` et `core.rollback {service}` sont exécutés par l'agent
lui-même (une passkey, décision D10). Le commit signé est un SHA complet (40 caractères) : une branche
ne se signe pas, et le central ne peut pas substituer de code.

1. L'agent vérifie l'ordre et envoie son reçu (§3). **Ensuite seulement**, il exécute.
2. Déroulé : `{"type": "execution", "order_id", "seq", "at" (ms), "step", "line"}`, étapes `debut`,
   `source`, `build`, `demarrage`, `bascule`, `nettoyage`, `fin`. Non signé, informatif : le central
   le garde (table `lignes_execution`, 5 000 lignes au plus par ordre) tant que l'ordre est en cours et
   le pousse à la console dans `/v1/flux` (événement `execution`).
3. Résultat, **signé** sous le domaine `kantama/resultat/v1` :

```json
{"v": 1, "order_id": "ord_…", "order_sha256": "…", "agent": "<empreinte>", "action": "core.deploy",
 "status": "succeeded", "reason": null, "commit": "<sha>", "image": "kantama/<projet>-<service>:<sha12>",
 "image_id": "sha256:…", "started_at": 1731500000, "finished_at": 1731500042}
```

   `status` ∈ `succeeded`, `failed` (avec `reason`). Le central vérifie la signature, l'agent et
   l'empreinte de l'ordre avant de l'inscrire (`ordre.execute` au journal) ; un reçu arrivé après
   n'efface jamais un résultat.
4. Les messages d'exécution passent par une file qui survit aux coupures : un résultat signé n'est
   jamais perdu, il part à la reconnexion.

**Ce que fait l'agent pour `core.deploy`** : miroir Git du dépôt déclaré (`git fetch`), vérification
que le commit existe **et appartient à la branche déclarée**, extraction de l'arbre (lue en Go),
`docker build` (BuildKit) sur le serveur, conteneur sur le réseau `kantama`, puis
`kamal-proxy deploy` (v0.10.2, conteneur `kantama-proxy` créé au besoin) : le trafic ne bascule qu'une
fois le contrôle de santé passé, les connexions de l'ancienne version sont vidées. En cas d'échec, le
nouveau conteneur est retiré et l'ancienne version continue de servir. La version N-1 est arrêtée et
gardée ; la N-2 est retirée. `core.rollback` redémarre N-1 et rebascule, sans reconstruire.

**Inventaire** : `deployments` liste pour chaque service « app » et chaque environnement la version en
ligne, la précédente et les 15 derniers commits de la branche. `{"type": "refresh"}` (central → agent,
bouton « Actualiser ») redemande l'inventaire, `git fetch` compris : lecture seule, sans signature.

## 7. Prévisualisations par branche (lot 3b)

Un service « app » qui déclare `deploy.previews` peut mettre en ligne **toute autre branche que sa
branche de production**, sur sa propre adresse, à côté de la production :

```yaml
deploy:
  branch: main
  previews:
    environment: preproduction            # environnement dans lequel les ordres se signent
    host: "{branch}.preview.exemple.com"  # {branch} : un label DNS entier
    max: 5                                # en ligne à la fois (défaut 3, 1 à 20)
    ttl: 72h                              # durée de vie depuis la dernière mise en ligne (défaut 72h, 1m à 720h)
```

**Ordres** (une passkey, comme `core.deploy`, décision D10), disponibles seulement dans
`previews.environment` :

| Action | Paramètres | Vérifié avant le reçu (refus = reçu « refused ») |
|---|---|---|
| `core.preview.deploy` | `service`, `branch`, `commit` (SHA complet) | branche au nom Git sûr, pas la branche de production, slug non vide |
| `core.preview.remove` | `service`, `branch` | branche au nom Git sûr |

Nom de branche sûr : des composants séparés par `/`, chacun commençant par une lettre, un chiffre ou `_`
(jamais `-` : pas d'option), fait de `[A-Za-z0-9_-]` et de points isolés (pas de `..`, ni point initial ou
final), aucun composant en `.lock`, pas `HEAD`, 200 caractères au plus. Les branches qui ne respectent pas
ce motif ne sont pas proposées par l'agent.

**Adresse** : la branche en slug DNS (minuscules, chiffres, tirets ; 63 caractères au plus) remplace
`{branch}`. `feature/Nouvelle_Page` → `feature-nouvelle-page.preview.exemple.com`. Si deux branches donnent le
même slug, la seconde est refusée tant que la première est en ligne ; une adresse déjà déclarée dans un
`deploy.hosts` est refusée.

**Ce que fait l'agent pour `core.preview.deploy`** (après le reçu) : le service est-il libre (une seule
opération de prévisualisation à la fois par service) ; la branche est-elle déjà en ligne (mise à jour) ou
reste-t-il une place sous `max` (sinon **échec signé** « limite de N … atteinte ») ; `git fetch` ; le commit
signé **appartient-il à la branche signée** (`merge-base --is-ancestor`) ; build de
`kantama/<projet>-<service>:pv-<slug>-<sha12>` ; conteneur à part sur le réseau du proxy ; service kamal-proxy
**distinct** `<projet>-<env>-<service>.preview.<slug>` (le « . » n'existe dans aucun nom de production :
aucune collision possible), mis en ligne après contrôle de santé. La production (son service kamal-proxy, ses
conteneurs, ses images) n'est jamais touchée. Une mise à jour remplace l'ancien conteneur de la branche et
**repousse l'échéance**. Déroulé : étapes `source`, `build`, `demarrage`, `bascule`, `nettoyage` ;
`core.preview.remove` : étape `retrait`.

Le résultat signé (§6) porte en plus `branch`, `host` et `expires_at` (prévisualisation mise en ligne).
Le journal `ordre.execute` reprend `branch` et `host`.

**Échéance** : l'agent passe à son démarrage puis toutes les minutes (`--surveillance`) ; chaque
prévisualisation échue est retirée (proxy, conteneur, image) **sans ordre** : c'est une réduction de ce qui
est exposé, jamais une action nouvelle. Le retrait est signalé au central par un **avis signé** :

```json
{"type": "notice", "notice": "<octets>", "signature": "<domaine kantama/avis/v1>"}
```
```json
{"v": 1, "agent": "<empreinte>", "kind": "preview.expired", "project": "…", "env": "preproduction",
 "service": "web", "branch": "feature/x", "commit": "<sha>", "host": "feature-x.preview.exemple.com",
 "expires_at": 1731700000, "at": 1731700012}
```

Le central vérifie la signature et l'empreinte puis inscrit `previsualisation.expiree` au journal chaîné
(`avis.signature_invalide` / `avis.incoherent` sinon ; seul `kind` connu à ce lot : `preview.expired`).
Un nouvel inventaire suit.

**Inventaire** : `previews` liste, pour chaque service concerné : `env`, `service`, `production_branch`,
`host` (gabarit), `max`, `ttl` (secondes), `tls`, `branches` (30 au plus, dernier commit d'abord :
`name`, `sha`, `author`, `at`, `subject`) et `online` (`branch`, `slug`, `host`, `commit`, `image`,
`image_id`, `conteneur`, `at`, `expires_at`, `order_id`). Le central l'expose tel quel dans
`GET /v1/projets/{nom}` (`previsualisations`) ; à la préparation, il refuse déjà (422) la branche de
production et les noms en `.lock`, pour épargner une signature inutile. État de l'agent :
`previsualisations.json` à côté de `deploiements.json`.

**TLS** : avec `deploy.tls: true`, kamal-proxy obtient un certificat Let's Encrypt par adresse de
prévisualisation ; il faut donc un enregistrement DNS générique (`*.preview.exemple.com`) vers le serveur.

## 8. Exécution par l'agent : actions métier et redémarrage (lot 4)

Rien de neuf dans le protocole : les actions déclarées dans `kantama.yaml` et `core.service.restart`
suivent le mécanisme du §6 (reçu, puis déroulé non signé, puis résultat signé `kantama/resultat/v1`).
Les actions de confiance (`core.trust.add`, `core.trust.remove`) restent vérifiées sans être exécutées.

**Où la commande s'exécute** (toujours en argv, jamais par un shell) :

| Service (`run.service`) | Commande lancée par l'agent |
|---|---|
| `kind: compose` | `docker compose --project-directory <dossier du 1er fichier> -f <compose 1> [-f <compose 2> …] exec -T -e KANTAMA_ORDRE=<id> <service> <argv>` ; un chemin `compose` relatif part du **dossier de `kantama.yaml`** ; un fichier absent ou service arrêté : échec signé, rien n'est lancé |
| `kind: app` (lot 3) | `docker exec -e KANTAMA_ORDRE=<id> <conteneur en ligne> <argv>`, le conteneur étant celui que l'agent a mis en ligne **dans l'environnement de l'ordre** ; aucune version en ligne : échec signé |
| `core.service.restart` | `docker compose --project-directory … -f <compose 1> [-f …] restart <service>` ou `docker restart <conteneur en ligne>` (délai 2 min) |

`<argv>` est `run.command`, chaque `{param}` remplacé par la valeur validée **élément par élément**
(un paramètre occupe toujours un élément entier : `; rm -rf /` reste un seul argument littéral).
Pour un service `compose`, l'environnement de l'ordre ne change pas la cible : un agent pilote les
conteneurs de SA machine (le fichier compose déclaré).

**Plusieurs fichiers compose** (D294). `services[].compose` est une chaîne (un fichier, forme historique,
toujours valable) ou une liste de 1 à 8 chemins sans doublon, dans l'ordre d'empilement :
`compose: [/opt/kaloum-shop/docker-compose.yml, /opt/kaloum-shop/docker-compose.prod.yml]`. Chaque appel
`docker compose` de l'agent (exécution, `restart`, `up --force-recreate` du §10.3, `ps`, sauvegardes du §11)
passe un `-f` par fichier, dans cet ordre, et `--project-directory` = dossier du **premier** fichier (ce que
Docker Compose prend par défaut) : le nom de projet est celui des conteneurs lancés à la main avec les mêmes
fichiers (`kaloum-shop` pour `/opt/kaloum-shop`). Un seul fichier manquant : rien n'est lancé. La liste vient
du manifeste seul : aucun ordre ne la porte ni ne la change ; aucun champ ajouté aux octets d'un ordre.

**Délai** (`run.timeout`, 60 s par défaut, 30 min au plus) : à l'échéance, l'agent envoie SIGTERM aux
processus de la commande **dans le conteneur**, puis SIGKILL après 10 s de grâce, puis coupe le client
docker. Tuer le seul client `docker exec` ne suffirait pas : le processus continuerait dans le conteneur.
Pour le retrouver sans rien exiger de l'image du service, la commande est marquée de la variable
`KANTAMA_ORDRE=<id>`, et un conteneur d'arrêt (`busybox:1.37.0`, épinglé) partage l'espace de
processus du service (`docker run --rm --pid container:<id> --network none --cap-add SYS_PTRACE`) :
un script **fixe** y cherche ce marqueur dans `/proc/*/environ` et signale les processus trouvés (le
marqueur et le signal lui arrivent en arguments, jamais dans le texte du script).

**Une exécution à la fois** par (environnement, action) — par (environnement, service) pour
`core.service.restart`. Un second ordre arrivé pendant l'exécution est **refusé dans son reçu**
(`"une exécution de <action> est déjà en cours en <env>"`) plutôt que mis en file : un ordre signé ne
s'exécute jamais plus tard que ce que son signataire a vu. Les déploiements gardent leur verrou (§6).

**Déroulé** : messages `execution` du §6, étapes `debut` (cible, délai, puis `$ <argv>` lisible),
`sortie` (une ligne de stdout), `erreur` (une ligne de stderr), `arret` (délai dépassé : signaux
envoyés), `fin`. Une ligne fait au plus 2 000 caractères ; les **1 000 premières lignes** sont
transmises en direct, la suite est comptée et ses dernières lignes partent dans le résultat.

**Résultat signé**, en plus des champs du §6 :

```json
{"v": 1, "order_id": "ord_…", "order_sha256": "…", "agent": "<empreinte>", "action": "payments.reconcile",
 "status": "failed", "reason": "code de sortie 2",
 "target": "compose api_payment", "command": ["python", "-m", "app.ops.paiements", "reconcile", "--reference", "PAY-1042"],
 "exit_code": 2, "duration_ms": 1834, "lines": 14, "tail": ["…", "les 20 dernières lignes, 500 caractères au plus"],
 "started_at": 1731500000, "finished_at": 1731500002}
```

`succeeded` **seulement si le code de sortie vaut 0** dans le délai. `failed` sinon, avec `reason` :
`code de sortie N`, `délai d'exécution dépassé (2m0s)` (`exit_code` 143 ou 137 selon le signal qui a
suffi), ou `exécution impossible : …` (fichier compose introuvable, service non démarré, aucune version
en ligne ; `exit_code` absent). Le central garde `target`, `command`, `exit_code`, `duration_ms` et
`lines` dans l'ordre, et `exit_code` dans l'entrée `ordre.execute` du journal ; la console relit
`tail` dans les octets signés.

**Secrets — limite assumée.** La sortie d'une commande traverse le central **en clair** : elle est
visible de l'opérateur du central et gardée en base avec l'ordre. Depuis le lot 5, l'agent y masque
d'abord **les valeurs exactes des variables qu'il a écrites** (§9), puis les motifs ci-dessous. L'agent n'envoie jamais l'environnement du conteneur (seule la sortie de
la commande remonte), et masque avant l'envoi les motifs évidents : `password=…`, `token: …`,
`"secret": "…"`, `api_key`, `Authorization: Bearer …`, mot de passe dans une URL
(`postgres://u:••••@h`), jetons à préfixe connu (`sk_live_…`, `ghp_…`, `xoxb-…`, `AKIA…`), JWT, blocs
de clé privée PEM. C'est un filet, pas une garantie : une action ne doit pas afficher de secret. Les
paramètres, eux, sont dans l'ordre signé et donc connus du central par construction (commande
comprise).

## 9. Surveillance : sondes, certificats, alertes, webhook, page de statut (lot 5)

Rien dans cette section n'est un ordre : une alerte ne déclenche jamais rien sur un serveur. Agir
reste un ordre signé par passkey (§5). Décisions D21 à D27 (provisoires).

### 9.1 Sondes de santé (agent → central)

L'agent sonde **depuis le serveur**, en connexions sortantes uniquement, toutes les 30 s
(`--sondes 30s`, `0` pour aucune), délai 5 s par sonde, 8 sondes à la fois, **sans suivre les
redirections** (un 302 vers une page de connexion n'est pas un service sain) :

| Déclaration | Clé | Requête |
|---|---|---|
| `health.http` (+ `expect`, 200 par défaut) d'un service | `health/<service>` | `GET` de l'URL déclarée |
| `deploy.health` d'un service `app` **en ligne** dans un environnement | `app/<env>/<service>` | `GET http://127.0.0.1:<port-http><deploy.health>` avec `Host: <premier domaine de l'environnement>` — à travers kamal-proxy, comme un visiteur ; avec `tls: true`, `https://127.0.0.1:<port-https>` (SNI = domaine, certificat non vérifié ici : c'est le rôle du §9.2) |

```json
{"type": "probes", "at": 1794…, "interval": 30, "results": [
  {"key": "health/api", "service": "api", "env": "", "kind": "compose", "target": "http://10.0.0.7:8080/sante",
   "ok": false, "code": 0, "latency_ms": 3, "error": "connexion refusée", "at": 1794…}]}
```

`error` est une raison courte, sans adresse : `connexion refusée`, `délai dépassé`, `connexion
interrompue`, `nom de domaine introuvable`, `code 503 (200 attendu)`, `échec de la poignée de main TLS`…
`target` (identifiants `user:mot de passe@` retirés par l'agent) n'est montré qu'au propriétaire,
dans la console. **Non signé** : informatif (D22). Pendant une coupure, seul le dernier message
`probes` (et le dernier `certificates`) attend dans la file de l'agent.

### 9.2 Certificats des domaines (agent → central)

À la connexion puis toutes les 6 h (`--certificats-intervalle`), pour chaque domaine de
`deploy.hosts` (jokers exclus) : poignée de main TLS sur `domaine:443` (ce que voient les visiteurs,
CDN compris ; `--certificats local` lit plutôt celui que sert kamal-proxy sur `127.0.0.1:<port-https>`),
relevé du certificat servi, puis vérification de la chaîne contre les autorités du système pour ce nom.

```json
{"type": "certificates", "at": 1794…, "certificates": [
  {"host": "cas.exemple.com", "service": "web", "env": "production", "tls": true,
   "not_before": 1790…, "not_after": 1797…, "issuer": "R11 · Let's Encrypt", "names": ["cas.exemple.com"],
   "valid": true, "error": "", "at": 1794…}]}
```

Un certificat refusé (autorité inconnue, autre domaine, expiré) garde son échéance et son émetteur ;
un domaine injoignable n'a ni l'une ni l'autre.

### 9.3 Ce que garde le central

| Table | Contenu | Durée |
|---|---|---|
| `sondes` | état courant de chaque sonde (sain ou non, code, latence, raison, échecs consécutifs, depuis quand) et **fenêtre glissante** des 60 dernières mesures `[at, ok, latence]` ; une sonde que l'agent n'annonce plus devient inactive | supprimée 91 j après sa dernière mesure si inactive |
| `sondes_agregats` | par sonde, par **heure** et par **jour** (UTC) : mesures, échecs, somme et maximum des latences | 8 jours (heures), 91 jours (jours) |
| `certificats` | dernier relevé par domaine | remplacé à chaque relevé ; retiré avec le domaine |
| `alertes` | une ligne par alerte (au plus **une non résolue par sujet**) | gardées |
| `webhooks`, `livraisons_webhook` | adresse et secret de l'espace ; 50 dernières livraisons | |

Le journal chaîné ne reçoit que les **changements d'état** (jamais une mesure).

### 9.4 Règles d'alerte (évaluées par le central)

| Règle | Sujet | Ouverte | Gravité | Résolue d'elle-même |
|---|---|---|---|---|
| `sonde` | une sonde | `KANTAMA_SONDE_ECHECS` (3) échecs **de suite** | panne (rouge) | à la première mesure saine (`retour`) ; sonde plus annoncée (`retiree`) |
| `agent` | un agent approuvé | aucun signe (battement, inventaire, connexion) depuis `KANTAMA_MUET_S` (45 s = 3 battements), vérifié toutes les `KANTAMA_SURVEILLANCE_S` (15 s) | panne | au retour du battement (`retour`) ; agent révoqué (`agent_retire`) |
| `certificat` | un domaine | échéance ≤ `KANTAMA_CERT_ALERTE_J` (14 j) ; ≤ `KANTAMA_CERT_PANNE_J` (3 j) ou expiré ; refusé ou illisible **si `deploy.tls` est déclaré** | alerte (ambre) → panne | relevé valide loin de l'échéance (`renouvele`) ; domaine retiré (`retiree`) |
| `execution` | (projet, environnement, action) | résultat signé `failed` d'un ordre (§6, §8) | alerte | exécution réussie de la même action au même endroit (`reussite`) |

### 9.5 États et journal

```
ouverte ──prise en main──▶ prise ──Résolu──▶ résolue
   │  ▲                      │
   │  └─réveil (échéance, aggravation, à la main)
   └──mettre en sommeil (1 h, 4 h, 24 h, 7 j)──▶ sommeil
```

`POST /v1/alertes/{id}/prise`, `…/sommeil {duree_s}`, `…/reveil`, `…/resolution` (session requise).
Une aggravation (alerte → panne) réveille une alerte en sommeil. Une résolution à la main d'une
condition qui persiste (sonde toujours en échec) laisse la règle ouvrir une **nouvelle** alerte à la
mesure suivante. Événements du journal chaîné : `alerte.ouverte`, `alerte.aggravee`,
`alerte.prise_en_main`, `alerte.en_sommeil`, `alerte.reveillee` (`raison` : `aggravation`, `echeance`,
`manuelle`), `alerte.resolue` (`cause`), `webhook.configure`, `webhook.retire`, `statut.publie`,
`statut.retire`. Lectures : `GET /v1/alertes?etat=actives|resolues|…`, `GET /v1/alertes/compte`,
`GET /v1/surveillance` (sondes et certificats de l'espace, seuils), et `sondes`, `certificats` dans
`GET /v1/projets/{nom}` ; `GET /v1/projets` porte `sondes: {total, ok}` et `alertes` par projet.

### 9.6 Webhook de l'espace

`PUT /v1/webhook {url}` enregistre l'adresse et **génère un nouveau secret** (`whsec_` + 32 octets
aléatoires en base64url), renvoyé **cette fois seulement** ; ensuite seul son début
(`secret_debut`) est relu. `POST /v1/webhook/essai` envoie `webhook.essai` ; `DELETE /v1/webhook`.

À chaque changement d'état d'une alerte, le central envoie :

```
POST <url>
Content-Type: application/json
Kantama-Evenement: alerte.ouverte
Kantama-Livraison: liv_9f2c41e8a07b5d2f        (le même pour toutes les tentatives)
Kantama-Signature: t=1794300012,v1=<hex HMAC-SHA256(secret, "1794300012." ‖ corps brut)>

{"id": "liv_…", "type": "alerte.ouverte", "at": 1794300012, "espace": "<slug>",
 "alerte": {"id", "projet", "regle", "titre", "detail", "gravite", "etat", "ouverte_le", "maj_le",
            "resolue_le", "cause", "prise_par", "sommeil_jusqua", "donnees"}}
```

Le récepteur recalcule la signature sur le **corps brut** (comparaison à temps constant) et refuse un
horodatage de plus de 5 minutes. Délai 5 s, redirections non suivies, **3 tentatives** (puis 2 s et
10 s d'attente) ; une réponse 2xx vaut réception. L'adresse doit être en `https://`, sans identifiants,
et résoudre vers des adresses **publiques** (contrôlé à l'enregistrement et avant chaque envoi : le
central ne sert pas de relais vers son propre réseau) ; `KANTAMA_WEBHOOK_RESEAU_LOCAL=true` lève cette
restriction pour les essais et un central auto-hébergé. Pas d'e-mail ni de SMS.

### 9.7 Page de statut publique

`GET /v1/public/statut/{slug de l'espace}` — **sans session**, `Cache-Control: public, max-age=30` —,
rendue par la console sur `/statut/<slug>`. Un projet n'y figure que si l'espace l'a publié
(`POST /v1/projets/{nom}/statut {public}`, inscrit au journal) ; sans projet publié : 404.

```json
{"espace": "Atelier exemple", "maj_le": 1794…, "en_panne": 0, "premier_jour": 1786…,
 "projets": [{"nom": "KALOUM-SHOP", "composants": [
   {"nom": "web · production", "etat": "ok", "disponibilite": 99.98, "jours": ["ok", "", "a", …90]}]}],
 "incidents": [{"projet": "KALOUM-SHOP", "service": "api", "debut": 1794…, "fin": 1794…, "en_cours": false}]}
```

`etat` : `ok`, `panne`, ou `inconnu` (agent muet, ou mesure plus vieille que 3 intervalles). Un jour
vaut `ok` à 99,5 % de mesures saines ou plus, `a` (dégradé) à 95 % ou plus, `r` en dessous, `""` sans
mesure. Les incidents sont les alertes `sonde` des 30 derniers jours, réécrites. **Jamais** : adresse
sondée, domaine, hôte, port, message d'erreur, identifiant d'agent, de sonde ou d'alerte, détail
d'alerte (essai `test_page_de_statut_publique_sans_fuite`).

## 10. Variables et secrets, chiffrés de bout en bout (lot 5)

Le central ne voit jamais une valeur : la console chiffre chaque valeur **dans le navigateur** (WebCrypto)
pour la clé de l'agent du projet, l'agent seul la déchiffre. Aucun appareil ne peut relire une valeur
ensuite (écriture seule) : on la remplace. Vecteurs partagés console ↔ agent : `spec/vecteurs/secrets-v1.json`.

### 10.1 Clé de chiffrement de l'agent

Paire ECDH **P-256** générée sur le serveur (`<dossier>/chiffrement.pem`, PKCS#8, 0600), à côté de
`identite.pem`. Un agent enrôlé avant le lot 5 la crée à sa première connexion. À **chaque connexion**,
après `ready` et avant l'inventaire :

```json
{ "type": "key", "key": "<octets de l'annonce>", "signature": "<Ed25519, domaine « cle-chiffrement »>" }
```
```json
{"v":1,"agent":"<empreinte>","alg":"P256-HKDF-SHA256-A256GCM","key_id":"<16 hex>","public_key":"<point non compressé, 65 octets>"}
```

`key_id` = 8 premiers octets de SHA-256(`public_key`), en hexadécimal. Le central vérifie la signature
avec la clé d'identité de l'agent, l'empreinte et `key_id`, puis garde l'annonce **telle quelle**
(`agent.cle_chiffrement` au journal si elle est nouvelle ; `agent.cle_signature_invalide` /
`agent.cle_incoherente` sinon). La console la **revérifie elle-même** avant tout chiffrement :
SHA-256(clé d'identité)[0..8] = empreinte de l'agent (celle comparée à l'enrôlement, affichée sur la
page Variables et dans le tiroir), signature Ed25519 (WebCrypto), `agent`, `key_id`.

### 10.2 Valeur scellée

```
0x01 ‖ clé publique éphémère P-256 (65) ‖ nonce (12) ‖ chiffré AES-256-GCM ‖ étiquette (16)

secret     = ECDH(éphémère, clé de l'agent) — coordonnée X, 32 octets
clé AES    = HKDF-SHA256(secret, sel = éphémère ‖ clé de l'agent, info = "kantama/secret/v1", 32 octets)
associées  = "kantama/secret/v1" ‖ 0 ‖ agent ‖ 0 ‖ projet ‖ 0 ‖ environnement ‖ 0 ‖ service ‖ 0 ‖ nom
```

Les données associées attachent la valeur à **sa** variable : un chiffré déplacé (autre nom, service,
environnement, projet ou agent) ne s'ouvre pas. Valeur : UTF-8, une ligne, 4 096 octets au plus, ni
retour à la ligne ni caractère de contrôle (tabulation admise). Nom : `[A-Za-z_][A-Za-z0-9_]{0,127}`,
préfixe `KANTAMA_` réservé.

### 10.3 Lot et ordre `core.secrets.apply`

Le lot (octets exacts, JSON compact préparé par la console) :

```json
{"v":1,"agent":"<empreinte>","project":"kaloum-shop","env":"production","service":"api_payment","key_id":"<16 hex>","base":3,
 "changes":[{"name":"DATABASE_URL","op":"set","value":"<valeur scellée>"},{"name":"ANCIENNE","op":"unset"}]}
```

`base` = révision du fichier de variables que la console a vue (annoncée par l'agent). 1 à 100
changements, noms uniques, 128 Kio au plus.

1. `POST /v1/projets/{nom}/variables/lots {env, service, lot}` : le central vérifie la **forme** comme
   l'agent (champs, clés en double refusées, destinataire, `key_id` = clé annoncée, `base` = révision
   annoncée, noms, chiffrés au bon format), garde le lot (`lots_variables` : octets, noms et opérations)
   et prépare l'ordre `core.secrets.apply {service, batch = SHA-256 hexadécimal du lot}`
   (`variables.lot_prepare` au journal : des noms, jamais de valeur). La préparation générique
   (`/v1/ordres/preparation`) refuse cette action : un ordre sans son lot ne sert à rien.
2. **Relecture** (tiroir de confiance, sur chaque appareil) : la console décode l'ordre, relit le lot
   joint, **recalcule son SHA-256** et le compare au paramètre signé `batch`, vérifie que le lot vise le
   même agent, projet, environnement et service, et qu'il est chiffré pour la clé **signée par
   l'identité dont l'empreinte est dans l'ordre**. Elle n'affiche que des noms et des opérations.
3. **Niveau** : deux passkeys distinctes dans un environnement protégé (nom commençant par `prod`), une
   ailleurs. L'inventaire le porte (`levels` de la déclaration) ; l'agent l'impose (D33).
4. **Transmission** : `{"type":"order","envelope":{…},"attachment":"<base64url du lot>"}` — le lot reste
   **hors** de l'enveloppe, décodée strictement.
5. **Agent, avant le reçu** : SHA-256(pièce jointe) = `batch` signé (sinon « son empreinte diffère de
   celle de l'ordre signé »), lot strict (clés en double refusées), même agent/projet/environnement/
   service que l'ordre, `key_id` = sa clé, `base` = sa révision (sinon « les variables ont changé
   depuis sa préparation »), puis **déchiffrement de chaque valeur** ; une seule valeur invalide refuse
   tout le lot. Refus : reçu `refused`, rien n'est écrit.
6. **Exécution** : écriture atomique de `<dossier>/variables/<env>/<service>.env` (0600, dossier 0700 ;
   `NOM=valeur` par ligne, sans guillemets ni interprétation), révision + 1, versions dans
   `variables.json` (aucune valeur). Puis :
   - service `app` : **remise en ligne** de la version actuelle dans un **nouveau conteneur** (même image,
     sans reconstruire ; `--env-file` du fichier, après `deploy.env_file` s'il existe), bascule kamal-proxy
     après le contrôle de santé, ancien conteneur retiré ; rien en ligne : la prochaine mise en ligne lira
     le fichier ;
   - service `compose` : `docker compose -f … up -d --no-deps --no-build --force-recreate <service>` **si le
     fichier compose cite le fichier de variables** ; sinon rien n'est relancé et l'effet le dit. À
     déclarer dans le compose (Compose ≥ 2.30) :
     ```yaml
     services:
       api_payment:
         env_file:
           - path: /var/lib/kantama-agent/variables/production/api_payment.env
             required: false
             format: raw      # valeurs prises telles quelles : ni guillemets, ni « $ » interprétés
     ```
7. **Résultat signé** (`kantama/resultat/v1`), en plus du §6 : `service`, `revision`, `set` et `unset`
   (des **noms**), `file`, `effect` ∈ `redeployed`, `recreated`, `no_version_online`, `restart_required`
   (et `commit`, `image`, `image_id` pour un service app remis en ligne). Sur `succeeded`, le central met
   à jour `variables` (nom, version + 1, dernier chiffré, auteur du lot, ordre) et reprend ces noms dans
   `ordre.execute`.

**Inventaire** : `variables` liste, pour chaque service et chaque environnement : `env`, `service`,
`kind`, `file`, `revision`, `variables` (`name`, `version`, `at`, `order_id`) et, pour un service compose,
`referenced` (le fichier compose cite-t-il le fichier ?). `GET /v1/projets/{nom}/variables` rend cet état,
les métadonnées du central (version, auteur, date — jamais le chiffré), l'annonce de clé telle quelle et
la clé d'identité de l'agent (pour la vérification dans le navigateur), et les lots en cours.

**Masquage** : l'agent garde en mémoire les valeurs de ses fichiers ; toute ligne qui part au central
(déroulé, dernières lignes du résultat, raison d'un échec) voit chaque valeur de **6 caractères ou plus**
remplacée par `••••` (les plus longues d'abord), quel que soit son format, avant les motifs du §8 (D35).

### 10.4 Modèle de menace

| Le central (ou qui le contrôle) **voit** | Il **ne voit pas** et **ne peut pas** |
|---|---|
| noms des variables, opérations, versions, auteurs, dates, taille des chiffrés (≈ longueur des valeurs) | une valeur, en base, dans ses journaux, dans le journal chaîné ou dans ses réponses (essai : recherche en clair, base64 et hexadécimal dans toute la base et les journaux après un parcours) |
| le lot chiffré et la clé publique de l'agent | ouvrir un chiffré (clé privée sur le serveur de l'agent, jamais transmise) |
| la sortie des actions **après masquage** | substituer ou modifier un lot : l'ordre signé en porte l'empreinte, l'agent la recalcule |
| | rejouer un lot : ordre à usage unique (anti-rejeu), et `base` change à chaque application |
| | déplacer un chiffré vers une autre variable, un autre service, environnement, projet ou agent (données associées) |
| | faire chiffrer pour **sa** clé : la console n'accepte qu'une annonce signée par l'identité dont l'empreinte est affichée (et, dans le tiroir, celle de l'ordre signé) |
| | appliquer un lot en production avec un seul appareil compromis (deux passkeys distinctes) |

**Limites assumées.**
- **Confiance initiale** : la console fait confiance à l'empreinte d'agent que le central lui présente
  pour ce projet. Un central malveillant qui ferait enrôler un faux agent devrait le faire approuver par
  l'utilisateur (empreinte recopiée), et son empreinte apparaît sur la page Variables et dans le tiroir :
  la comparer avec `kantama agent empreinte` sur le serveur.
- **Un chiffré trahit la longueur** de la valeur (pas de bourrage), et l'existence des noms.
- **Valeurs connues seulement de l'agent et du serveur** : `root` sur le serveur lit le fichier 0600 et
  l'environnement des conteneurs ; une action peut toujours afficher une valeur transformée (base64,
  découpée) que le masquage ne reconnaît pas ; une valeur de moins de 6 caractères n'est pas masquée.
- **Version N-1** : le conteneur de la version précédente, arrêté, garde les variables de sa propre mise
  en ligne ; un retour arrière (`core.rollback`) les remet en service.
- **Écriture seule** : aucune valeur ne se relit, ni dans la console ni par l'API ; perdre le serveur
  (et son `chiffrement.pem`) fait perdre les valeurs, à ressaisir. Une nouvelle clé (agent réinstallé)
  rend les lots préparés pour l'ancienne inapplicables (refus clair) ; les fichiers déjà écrits restent.

## 11. Sauvegardes et restauration d'essai (lot 5)

Décisions D41 à D45 (provisoires). Le central ne voit **que des métadonnées** : nom, identifiant, taille et
empreinte du fichier **chiffré**, durée, nombre de tables, résultat des essais. Le contenu ne quitte jamais
le serveur.

### 11.1 Déclaration

```yaml
backups:
  - name: base                 # [a-z][a-z0-9_-]{0,31}
    kind: postgres             # postgres | files
    service: postgres          # service du manifeste (compose ou app) qui fait tourner la base
    database: cas
    user: postgres             # défaut ; pg_dump passe par le socket local du conteneur (pas de mot de passe)
    env: production            # environnement où se signent ses ordres (défaut : le premier)
    every: 24h                 # 1m à 744h
    at: "04:00"                # facultatif, UTC, avec une fréquence multiple de 24h
    keep: 7                    # gardées sur le serveur (1 à 100)
    test_every: 168h           # facultatif : restauration d'essai planifiée
    check: "select count(*) from orders"   # facultatif : requête témoin (préférez un agrégat)
    restore_image: postgres:16.14-alpine   # facultatif
  - name: medias
    kind: files
    volume: kaloumshop_medias   # ou path: /srv/medias (chemin absolu du serveur)
    every: 24h
```

### 11.2 Faire une sauvegarde (sur le serveur)

- `postgres` : dans le conteneur du service, en argv (`docker compose -f … exec -T <service>` ou `docker exec
  <conteneur en ligne>`), l'agent relève `pg_dump --version` (version majeure), l'image du conteneur et le
  nombre de tables, puis lance `pg_dump -U <user> -d <database> -w --format=custom`. Sa **sortie standard part
  directement dans le chiffreur** ; aucun octet en clair n'est écrit sur le disque.
- `files` : archive tar.gz d'un dossier (lu par l'agent, liens symboliques gardés comme liens) ou d'un volume
  lu par `docker run --rm --network none -v <volume>:/donnees:ro busybox:1.37.0 tar -c -C /donnees .`.
- Fichier `<dossier de l'agent>/sauvegardes/<nom>/<id>.ksv` (0600, dossier 0700), écrit en `.partiel` puis
  renommé ; `id` = `AAAAMMJJTHHMMSSZ-<8 hex>`. Rotation : les `keep` plus récentes restent. État local :
  `sauvegardes/etat.json` (métadonnées). Une seule opération à la fois par sauvegarde (planning et ordres).

### 11.3 Chiffrement

La clé d'échange **P-256 de l'agent** (§10.1, `chiffrement.pem`) sert aussi ici, sous un autre domaine :

```
en-tête (77 octets, authentifié)   "KSV" 0x01 ‖ clé publique éphémère P-256 (65) ‖ préfixe de nonce (8)
blocs                               longueur du chiffré (u32) ‖ AES-256-GCM(64 Kio de clair au plus)
clé AES     = HKDF-SHA256(ECDH(éphémère, clé de l'agent), sel = éphémère ‖ clé de l'agent,
                          info = "kantama/sauvegarde/v1" ‖ 0 ‖ agent ‖ 0 ‖ projet ‖ 0 ‖ nom)
nonce i     = préfixe ‖ i (u32)       données associées i = en-tête ‖ i (u64) ‖ dernier (0 ou 1)
```

Bloc modifié, permuté, dupliqué, fichier tronqué ou rallongé, fichier d'une autre sauvegarde ou d'un autre
agent : la lecture échoue (« sauvegarde illisible »). La clé ne quitte pas le serveur : **perdre le serveur
fait perdre ses sauvegardes**. Une destination distante (copie hors du serveur) est laissée pour plus tard :
elle demandera une clé de secours détenue hors du serveur (D44).

### 11.4 Ordres

| Action | Paramètres | Niveau | Vérifié avant le reçu |
|---|---|---|---|
| `core.backup.run` | `backup` (choix) | une passkey | sauvegarde déclarée, ordre signé dans **son** `env`, aucune opération en cours sur elle |
| `core.backup.test` | `backup`, `id` facultatif (motif `[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}`, défaut : la plus récente) | une passkey | idem |

La restauration **réelle** (`core.backup.restore`) n'est pas dans la liste fermée à ce lot (D43).

### 11.5 Restauration d'essai

1. SHA-256 du fichier = empreinte relevée à la sauvegarde (sinon échec : « fichier modifié ou corrompu »).
2. `postgres` : conteneur jetable `kantama-restauration-<12 hex>`, étiquette `kantama.restauration=<empreinte
   de l'agent>`, **`--network none`**, image = `restore_image`, sinon l'image du conteneur de la base relevée
   à la sauvegarde, sinon l'image épinglée de la même version majeure (`postgres:16.14-alpine` pour 16).
   Base `essai` créée, puis `pg_restore --no-owner --no-privileges --exit-on-error` lit le **flux déchiffré**
   sur son entrée standard (le clair n'existe que dans ce conteneur). Vérifications : nombre de tables (échec
   s'il est inférieur à celui relevé à la sauvegarde), nombre **exact** de lignes, requête témoin (première
   valeur, 200 caractères, masquée). Le conteneur est détruit quoi qu'il arrive ; les restes d'un essai
   interrompu (même étiquette) sont retirés avant le suivant. Un essai à la fois par agent.
3. `files` : l'archive est déchiffrée, décompressée et relue en entier **en mémoire** ; nombre de fichiers et
   d'octets comparés à ceux relevés à la sauvegarde.

### 11.6 Ce qui remonte

- **Résultat signé** (`kantama/resultat/v1`) d'un ordre : champ `backup` =
  `{name, kind, trigger, copy?: {id, at, size, sha256, duration_ms, trigger, order_id, pg_version, image, tables, files, bytes}, kept, removed, test?: {at, status, reason, backup_id, backup_sha256, image, tables, expected_tables, rows, files, bytes, check, check_value, duration_ms, trigger, order_id}}`.
- **Avis signé** (`kantama/avis/v1`) d'une opération **planifiée** (D42) :
  `{"v":1,"agent","kind":"backup.run"|"backup.test","project","env","status","reason","backup":{…},"at"}` →
  journal `sauvegarde.faite`, `sauvegarde.echouee`, `sauvegarde.essai_reussi`, `sauvegarde.essai_echoue`.
- **Inventaire** `backups` : par sauvegarde déclarée, la déclaration, `dir`, `next_at`, `next_test_at`,
  `running`, `copies` (plus récente d'abord), `last_test`, `last_error`.

Planning (`--sauvegardes 30s`, 0 : sur ordre seulement) : jamais faite → tout de suite ; échec → nouvel essai
après min(every, 1 h) ; sinon dernière réussite + every, ramenée sur `at`. Premier essai planifié après la
première sauvegarde, puis tous les `test_every`.

Le central garde l'historique (`sauvegardes` : métadonnées et SHA-256 des octets signés) et applique la
règle **`sauvegarde`** : sauvegarde en échec → alerte ; en retard (échéance annoncée dépassée de
min(every, 1 h) sans réussite) → alerte ; restauration d'essai en échec → **panne** ; résolues par la
réussite suivante. Un ordre `core.backup.*` en échec ne passe pas par la règle `execution`.
Lectures : `GET /v1/projets/{nom}/sauvegardes`, `GET /v1/sauvegardes`.

### 11.7 Copies hors site

Une sauvegarde gardée seulement sur le serveur disparaît avec lui, et sa clé d'agent aussi. Le bloc `offsite`
déclare jusqu'à 4 stockages compatibles S3 (R2, Hetzner Object Storage, Backblaze B2, Scaleway, MinIO, AWS) ;
une sauvegarde qui porte `offsite: <nom>` y est copiée après chaque réussite.

```yaml
offsite:
  - name: r2
    endpoint: https://<compte>.r2.cloudflarestorage.com   # https (http seulement vers 127.0.0.1)
    region: auto                    # défaut auto
    bucket: kantama-sauvegardes
    prefix: serveur-kantama         # facultatif
    access_key_id: 3f1c…            # identifiant de la clé d'accès (pas secret)
    secret: R2_SECRET_ACCESS_KEY    # NOM de la variable Kantama (page Variables, cible « r2 »)
    recovery_key: BE3k…             # clé PUBLIQUE de secours (P-256, base64url)
    keep: 30                        # copies gardées par sauvegarde dans le bucket
backups:
  - {name: base, kind: postgres, service: db, database: app, every: 24h, offsite: r2}
```

- **Clé de secours** : `kantama agent secours generer` crée la paire ; la clé publique va dans le manifeste, la
  clé privée reste hors du serveur. Elle seule ouvre les copies hors site.
- **Envoi** : l'agent vérifie l'empreinte de la copie locale, la déchiffre (clé de l'agent) et la rechiffre au fil
  de l'eau pour la clé de secours (même format §11.3, contexte `agent = "kantama/hors-site"`, projet, nom) dans un
  fichier temporaire 0600, la dépose (`PUT` signé AWS v4, `UNSIGNED-PAYLOAD` sur HTTPS, 5 Gio au plus) sous
  `<prefix>/<projet>/<nom>/<id>.ksv`, puis relit sa taille (`HEAD`). Rien en clair ne touche le disque ni le réseau.
- **Clé secrète du stockage** : variable Kantama de la cible `<nom>` (kind `offsite`), posée par `core.secrets.apply`,
  lue à chaque envoi, jamais passée à un conteneur ni annoncée.
- **Échec** : la sauvegarde reste réussie ; l'échec est gardé sur la copie (`copies[].offsite`) et retenté par le
  planning toutes les heures. Rotation : au-delà de `keep`, les plus anciennes copies sont retirées du bucket.
- **Remonte** : `backup.offsite` dans le résultat et l'avis (`{target, key, at, size, sha256, duration_ms, status,
  error, backup_id}`) ; dans l'inventaire, `offsite` par sauvegarde (`target, kind, endpoint, bucket, prefix, keep,
  kept, secret_set, secret, env, recovery_key` — le nom de la variable, jamais sa valeur).
- **Central** : alerte `sauvegarde` « copie hors site en échec » quand la clé n'est pas saisie, ou quand la dernière
  copie locale n'a pas de copie hors site réussie deux heures après ; résolue par l'envoi suivant.
- **Restaurer sans le serveur** : télécharger l'objet, puis `kantama agent secours dechiffrer COPIE.ksv` (clé privée
  lue sur l'entrée standard ou dans `KANTAMA_CLE_SECOURS`, jamais en argument).

## 12. Signaux des tâches planifiées (lot 5)

Décision D46 (provisoire). Les tâches sont **déclarées** dans `kantama.yaml` ; l'agent les annonce
(`manifest.jobs`), il ne les exécute pas. C'est l'**application** qui signale.

```yaml
jobs:
  - {name: rapprochement, label: Rapprochement des paiements, cron: "0 4 * * *", grace: 15m}
  - {name: export, every: 1h}          # grace : 5m par défaut ; env : le premier par défaut
```

- `POST /v1/taches/{id}/url` (session) crée ou **remplace** l'URL `{KANTAMA_URL_RECEPTION}/v1/signal/<jeton>`
  (jeton de 24 caractères, gardé **haché**, montré une seule fois ; l'ancienne URL cesse aussitôt).
- Signaux, **sans session**, `GET`, `POST` ou `HEAD` : `<url>/start`, `<url>` (réussite), `<url>/fail`,
  `<url>/<code>` (0 : réussite, 1 à 255 : échec). Réponse `OK`. Le corps n'est pas lu ; ni adresse IP ni
  en-tête ne sont gardés ; 100 derniers signaux par tâche. Jeton inconnu ou tâche retirée : 404.
- États : `sans_url`, `nouvelle` (aucun signal), `ok`, `en_cours`, `en_retard`, `echec`. Échéance : dernière
  fin + `every`, ou occurrence cron suivant la dernière fin (5 champs, UTC ; jour du mois OU jour de la
  semaine comme cron). En retard : rien à l'échéance + `grace`, ou commencée sans fin depuis plus que `grace`.
- Règle **`tache`** : en retard → alerte ; échec signalé → panne ; résolue par la réussite suivante ou la tâche
  retirée du manifeste. Journal : `tache.url_creee`, `tache.url_remplacee`, `tache.en_retard`, `tache.echec`.
  Lecture : `GET /v1/projets/{nom}/taches`.

## 13. Erreurs au format Sentry (lot 5)

Décisions D47 à D49 (provisoires). Le central reçoit les erreurs des applications envoyées par les **SDK
Sentry**, sans compte chez Sentry.

- `POST /v1/projets/{nom}/erreurs/dsn` (session) crée le point de réception ou **remplace sa clé**. DSN :
  `http(s)://<clé>@<hôte de KANTAMA_URL_RECEPTION>/v1/sentry/<n>` (`n` numérique, comme l'exigent les SDK).
  La clé est publique par nature (embarquée dans les applications).
- Points pris en charge : `POST /v1/sentry/api/<n>/envelope/` (enveloppes : seuls les éléments `event` sont
  lus ; `transaction`, `session`, `client_report`, `attachment`… sont acceptés et ignorés) et
  `POST /v1/sentry/api/<n>/store/` (événement JSON des anciens SDK). Clé par `X-Sentry-Auth: Sentry
  sentry_key=…` ou `?sentry_key=…` ; `Content-Encoding` gzip, deflate (brotli seulement si le module est
  installé, sinon 415) ; CORS ouvert (`OPTIONS` répond 204). Réponse `{"id": "<event_id>"}`.
- Limites : 1 Mio par requête **avant et après** décompression (413), 256 Kio par événement (413),
  `KANTAMA_ERREUR_DEBIT_MIN` (300) événements par minute et par projet (429 + `Retry-After: 60`) ; clé
  inconnue 403, projet inconnu 404.
- **Regroupement** : `fingerprint` de l'événement s'il en déclare un (`{{ default }}` remplacé) ; sinon type
  de l'exception + cadres de l'application (module ou fichier + fonction, sans numéro de ligne) ; sinon
  modèle du message, chiffres normalisés. Par erreur : titre, lieu, niveau, compte, première et dernière
  occurrence, environnements, dernière version, compte par heure (8 jours).
- **Données personnelles** : un résumé est gardé (exceptions : type, message masqué, cadres sans variables ni
  lignes de code ; message ; niveau ; environnement ; version ; transaction ; méthode et **chemin** de la
  requête ; nom et version de l'exécution, du système, du navigateur et du SDK). Jamais : utilisateur,
  adresse IP, en-têtes, cookies, corps, paramètres de requête, variables locales, `extra`, `tags`, fil
  d'Ariane, nom du serveur. Masqués dans les textes gardés : e-mails `[email]`, adresses IP `[ip]`, suites de
  6 chiffres ou plus `[nombre]`, `password=`/`token:`…, `Bearer …`, identifiants dans une URL, JWT, jetons à
  préfixe connu `••••`. Rétention : 20 occurrences par erreur et 30 jours (`KANTAMA_ERREUR_RETENTION_J`) ;
  erreur sans occurrence depuis 90 jours oubliée.
- Règle **`erreur`** (niveaux `error` et `fatal` ; une erreur ignorée n'alerte pas) : nouvelle erreur →
  alerte ; erreur résolue qui revient → alerte (« revenue ») ; `KANTAMA_ERREUR_RECRUDESCENCE` (100)
  occurrences dans l'heure UTC en cours → **panne** ; résolue quand l'erreur est marquée résolue ou ignorée.
  Journal : `erreurs.dsn_cree`, `erreurs.dsn_remplace`, `erreur.nouvelle`, `erreur.revenue`, `erreur.resolue`,
  `erreur.ignoree`, `erreur.rouverte`. Lectures : `GET /v1/projets/{nom}/erreurs?etat=`, `GET /v1/erreurs/{id}`,
  `POST /v1/erreurs/{id}/etat {etat}`.

## 14. Connecteurs de plateformes (lot 6)

Décisions D51 à D57 (provisoires). Un **connecteur** relie un projet à une plateforme gérée : Vercel,
Cloudflare, Supabase, Expo (EAS) ou GitHub. C'est **l'agent** qui lit la plateforme et y fait les gestes
signés, avec un jeton qu'il est **seul à connaître** ; le central ne fait que transporter l'état lu et les
ordres, comme pour le reste (D6).

```yaml
connectors:
  - name: front                 # [a-z][a-z0-9_-]{0,31}, distinct des services (c'est aussi la cible de son jeton)
    label: Site vitrine
    provider: vercel            # vercel | cloudflare | supabase | eas | github (liste fermée)
    env: production             # où vit son jeton et où se signent ses gestes (défaut : le premier environnement)
    token: VERCEL_TOKEN         # NOM de la variable qui porte le jeton — jamais sa valeur
    project: prj_8Kq…           # vercel : id ou nom du projet ; supabase : ref (20 lettres minuscules)
    team: team_X1…              # vercel : équipe (facultatif)
    costs: api                  # vercel : coûts par l'API de facturation ; github : org:<org> ou user:<compte>
  - {name: dns, provider: cloudflare, token: CF_TOKEN, zones: [exemple.com]}       # zones absentes : toutes celles du jeton
  - {name: mobile, provider: eas, token: EXPO_TOKEN, app: 1f0c…-uuid}
  - {name: depot, provider: github, token: GH_TOKEN, repo: vous/projet, workflows: [deploy.yml], costs: "org:vous"}
```

Au plus 20 connecteurs ; champs propres à chaque fournisseur (un champ d'un autre fournisseur est refusé) ;
**aucune URL ne se déclare** (un champ `url`, `api`, `endpoint`… est refusé : clés inconnues interdites).
`env` compte : c'est l'environnement Kantama qui fixe le niveau de signature des gestes (§18) ; un connecteur
qui touche la production d'une plateforme se déclare en `production`.

**Projet sans serveur** (un site sur Vercel, une base sur Supabase, une application Expo) : l'agent s'installe
où l'on veut — un petit VPS, une machine de l'équipe toujours allumée, un conteneur — avec un `kantama.yaml`
qui ne déclare **que** des connecteurs (ni `services`, ni Docker nécessaires). Il ne lui faut qu'un accès
sortant vers le central et vers les API des fournisseurs. Le jeton vit alors sur cette machine, chiffré pour
elle seule ; la perdre fait perdre le jeton (à ressaisir), pas la plateforme.

## 15. Le jeton : chiffré de bout en bout, jamais au central

Le jeton est une **variable** (§10) dont la cible est le connecteur : l'agent annonce, dans l'inventaire
`variables`, un fichier par connecteur, dans **son seul environnement** :

```json
{"env":"production","service":"front","kind":"connector","file":"…/variables/production/front.env","revision":1,
 "variables":[{"name":"VERCEL_TOKEN","version":1,"at":…,"order_id":"…"}],"provider":"vercel","token":"VERCEL_TOKEN"}
```

- La console le **chiffre dans le navigateur** pour la clé P-256 de l'agent (§10.2), le dépose en lot et
  l'ordre `core.secrets.apply {service: "<connecteur>", batch}` est relu et signé comme tout lot (deux
  appareils dans un environnement protégé). Le central refuse un lot de jeton hors de l'environnement du
  connecteur (422) ; l'agent le refuse aussi, avant le reçu.
- L'agent écrit le fichier 0600, **ne le passe à aucun conteneur**, relit aussitôt la plateforme avec le
  nouveau jeton, et signe un résultat avec `effect: "connector_reloaded"`.
- Le jeton ne sort de l'agent que dans l'en-tête `Authorization: Bearer` d'une requête vers l'adresse fixe
  du fournisseur (§16). L'inventaire n'en porte que le **nom** et `token_set` (présent ou non).

Ce que le central voit : le nom de la variable, sa version, l'auteur et la date, la taille du chiffré.
Ce qu'il ne voit jamais (essais : `tests/test_connecteurs.py` et `outils/connecteurs_navigateur.mjs`,
recherche du jeton en clair, en hexadécimal et en base64 dans **toute la base, les journaux du central, le
flux SSE et les réponses de l'API**) : le jeton. Un central compromis ne peut ni le lire, ni le faire envoyer
ailleurs (§16), ni faire faire un geste sans passkey (§18). Limites assumées : `root` sur la machine de
l'agent lit le fichier ; un jeton trop large donne à l'agent plus de pouvoir que nécessaire — **créez des
jetons aux droits les plus réduits** (lecture, plus les seuls gestes voulus).

## 16. Appels de l'agent aux plateformes

**Adresses fixes**, compilées dans l'agent (`connecteurs.BasesProduction`), jamais lues dans le manifeste ni
reçues du central :

| Fournisseur | Adresse | Documentation |
|---|---|---|
| Vercel | `https://api.vercel.com` | https://vercel.com/docs/rest-api |
| Cloudflare | `https://api.cloudflare.com/client/v4` | https://developers.cloudflare.com/api/ |
| Supabase | `https://api.supabase.com` | https://supabase.com/docs/reference/api |
| Expo (EAS) | `https://api.expo.dev` (`/graphql`) | https://docs.expo.dev/accounts/programmatic-access/ |
| GitHub | `https://api.github.com` | https://docs.github.com/en/rest |

- Chemins construits par l'agent à partir de valeurs **validées** (motifs du manifeste et des paramètres
  signés), segments échappés. Un paramètre d'ordre qui ressemble à une adresse (`https://…`, `//…`, `a@b`,
  `../`) est refusé avant le reçu.
- **Aucune redirection suivie** (le jeton ne part vers aucun autre hôte) ; la pagination GitHub ne garde du
  lien `Link: rel="next"` que le **numéro de page**, jamais l'adresse.
- Délai 20 s par requête ; réponse bornée (4 Mio, 16 Mio pour la facturation Vercel) ; messages d'erreur
  courts, sans corps de réponse ni adresse recopiés.
- **Limite de débit** : 429 partout, 403 avec `x-ratelimit-remaining: 0` ou `retry-after` chez GitHub →
  attente de `Retry-After`, sinon `X-RateLimit-Reset` (secondes chez Supabase, heure Unix chez GitHub),
  3 tentatives, 30 s d'attente au plus (au-delà : échec « reprise possible dans … »).
- **Erreur réseau ou 5xx** : une **lecture** est reprise (3 tentatives) ; un **geste n'est jamais renvoyé**
  (il a peut-être été exécuté : pas de second déploiement) — échec « le geste n'a pas été renvoyé ».
- 401 : « jeton refusé », la lecture des coûts n'est pas tentée ; aucun appel sans jeton.
- **Mode essai seulement** : `kantama agent connecter --essai-connecteurs http://127.0.0.1:PORT` remplace
  ces adresses par celles d'un serveur factice local (`kantama-factice`), accepté **uniquement** si
  `KANTAMA_ESSAI` est posé et l'adresse en boucle locale (sinon l'agent refuse de démarrer).

Ce qui est lu (intervalle `--connecteurs`, 5 min par défaut ; « Relire les plateformes » dans la console
envoie `refresh`) :

| Fournisseur | Lectures | Sections de l'inventaire |
|---|---|---|
| Vercel | `GET /v7/deployments?projectId&teamId&limit&until` (3 pages de 10, pagination `pagination.next` → `until`) ; `GET /v9/projects/{id}/domains` | `deployments` (état, cible, branche, commit, auteur ; gestes proposés), `domains` (vérifié ou non, redirection) |
| Cloudflare | `GET /zones?per_page=50&page` (`result_info.total_pages`) ; `GET /zones/{id}/dns_records?per_page=100` (5 premières zones, 2 pages) | `zones` (état, offre, serveurs de noms ; geste « purger »), `dns` |
| Supabase | `GET /v1/projects` ; `GET /v1/projects/{ref}/health?services=auth,db,realtime,rest,storage` ; `GET /v1/projects/{ref}/analytics/endpoints/usage.api-requests-count` | `projects`, `health`, `usage` (lecture seule) |
| Expo | `POST /graphql` : `app.byId(appId).builds(offset, limit)` et `.submissions` (requêtes d'eas-cli) | `builds` (plateforme, profil, version, état, erreur), `submissions` (lecture seule) |
| GitHub | `GET /repos/{o}/{r}` ; `/commits?per_page=10` ; `/pulls?state=open` (Link) ; `/actions/runs?per_page=20` | `commits`, `pulls`, `runs` (gestes « relancer »), `workflows` déclarés (geste « lancer ») |

## 17. Inventaire « connectors »

Dans le message `inventory` (§3), un état par connecteur, **uniquement ce que l'API a rendu** :

```json
{"name":"front","label":"Site vitrine","provider":"vercel","env":"production","token":"VERCEL_TOKEN","token_set":true,
 "target":"prj_8Kq… · team_X1…","status":"ok","summary":"production : READY","error":"","read_at":…,
 "sections":[{"kind":"deployments","title":"Déploiements","total":25,"items":[
   {"id":"dpl_…","title":"…vercel.app","detail":"production · main · 06d7f6b · …","state":"READY","status":"ok","at":…,
    "url":"https://vercel.com/…","actions":[{"id":"core.vercel.redeploy","label":"Redéployer","params":{"connector":"front","deployment":"dpl_…"}}]}]}],
 "costs":[{"month":"2026-11","amount":1.2,"currency":"USD","source":"api","detail":"1 ligne(s) FOCUS du projet"}],
 "costs_mode":"api","costs_error":"","costs_at":…}
```

`status` ∈ `ok`, `alerte`, `panne`, `""` (inconnu : pas de jeton, lecture impossible). Le central
(`connecteurs.nettoyer`) ne garde que cette forme, bornée (20 connecteurs, 10 sections, 50 lignes, 4 gestes
par ligne, 96 Kio par connecteur) : champ inconnu écarté, lien non `https://` effacé, gravité inconnue
effacée, geste hors liste fermée écarté, mois ou montant invalides écartés. Il l'expose dans
`GET /v1/projets/{nom}` (`connecteurs`) et en tire l'historique des coûts (§19).

## 18. Gestes signés

Liste fermée, **aucun geste destructif** (ni suppression de projet, de déploiement, de zone, d'enregistrement
DNS, de base ; ni changement de variables d'une plateforme ; ni lancement d'un build Expo, qui exige le code) :

| Action | Paramètres | Niveau | Appel |
|---|---|---|---|
| `core.vercel.redeploy` | `connector`, `deployment` (`dpl_…`) | 2 appareils en `prod*`, 1 ailleurs | `GET /v13/deployments/{id}` (le déploiement doit être du projet déclaré), puis `POST /v13/deployments {name, deploymentId, project, target}` |
| `core.vercel.promote` | `connector`, `deployment` | 2 en `prod*`, 1 ailleurs | idem, déploiement `READY` exigé, puis `POST /v10/projects/{id}/promote/{deploymentId}` |
| `core.cloudflare.purge` | `connector`, `zone` | 1 | zone déclarée (ou visible avec le jeton), `POST /zones/{id}/purge_cache {"purge_everything": true}` |
| `core.github.rerun` | `connector`, `run`, `mode` (`all` \| `failed`) | 2 en `prod*`, 1 ailleurs | `POST /repos/{o}/{r}/actions/runs/{run}/rerun` ou `/rerun-failed-jobs` |
| `core.github.dispatch` | `connector`, `workflow` (déclaré), `ref` (branche ou étiquette sûre) | 2 en `prod*`, 1 ailleurs | `POST /repos/{o}/{r}/actions/workflows/{fichier}/dispatches {ref}` |

- L'action n'existe que si un connecteur du fournisseur est déclaré, et ne se signe que dans
  l'**environnement de son connecteur**. Le central le vérifie à la préparation (422, ainsi qu'un jeton absent :
  `token_set` faux), l'agent **avant le reçu** (connecteur du bon fournisseur, environnement, jeton présent,
  un geste à la fois par connecteur) : sinon reçu `refused`, rien n'est appelé.
- La console propose les gestes ligne par ligne (paramètres fournis par l'agent) ; la page Actions permet
  aussi de les préparer à la main (par exemple `dispatch` sur une autre branche). Le tiroir affiche les
  octets signés.
- **Résultat signé** (`kantama/resultat/v1`), en plus du §6 : `connector` = `{connector, provider, target,
  http, ref, url}` (cible visée, statut HTTP du fournisseur, identifiant rendu : nouveau déploiement, purge,
  exécution ; lien `https` seulement). Jamais de jeton. Le central le garde (`connecteurs.bilan_propre`) et le
  reprend dans `ordre.execute` (`connecteur`). L'agent relit aussitôt la plateforme ; l'inventaire suit.
  Un échec passe par la règle d'alerte `execution` (§9.4).

## 19. Coûts consolidés

Par projet, plateforme et mois (UTC), **chaque chiffre avec sa source** ; **aucun chiffre inventé** :

- **`api`** — lu par l'agent avec le jeton du connecteur, au plus une fois par heure (une relecture demandée
  force la lecture) :
  - Vercel (`costs: api`) : `GET /v1/billing/charges?from&to&teamId` (JSONL au format FOCUS v1.3), mois en cours
    et deux précédents, lignes du projet déclaré seulement (`Tags.ProjectId` ou `ProjectName`), somme de
    `BilledCost` par mois et `BillingCurrency` ;
  - GitHub (`costs: org:<org>` ou `user:<compte>`) : `GET /organizations/{org}/settings/billing/usage?year&month`
    (ou `/users/{compte}/…`), mois en cours et précédent, lignes du dépôt déclaré, somme de `netAmount` —
    **sans devise** (l'API n'en donne pas : affiché « devise non fournie », jamais supposée) ;
  - Cloudflare, Supabase, Expo : aucune API de coûts prise en charge.
  Le central garde l'historique (`couts_releves` : un montant par projet, connecteur, mois et devise, remplacé
  à chaque relevé). Une erreur de l'API de facturation est affichée (`costs_error`) **à la place** d'un chiffre.
- **`saisi`** — coût mensuel fixe saisi dans la console (donnée non secrète : plateforme parmi les fournisseurs,
  `serveur` ou `autre` ; libellé ; montant à deux décimales ; devise ISO à trois lettres ; premier mois ;
  dernier mois facultatif). Compté le même montant chaque mois de sa période, **jamais au-delà du mois en
  cours**. Journal : `cout.saisi`, `cout.termine`, `cout.retire`.

Routes : `GET /v1/couts?mois=6` (espace), `GET /v1/projets/{nom}/couts?mois=6` (1 à 24 mois) →
`{mois, mois_courant, projets, lignes: [{projet, plateforme, connecteur, libelle, source, devise, montants:
{mois: "12.34"}, details, releve_le | saisi_par, saisi_le, saisi_id}], totaux: {mois: {devise: "…"}}, saisis,
connecteurs}` ; `POST /v1/projets/{nom}/couts {plateforme, libelle, montant, devise, depuis, jusqua?}`
(422 `{champ, message}`), `POST /v1/projets/{nom}/couts/{id}/fin {jusqua}`, `DELETE /v1/projets/{nom}/couts/{id}`.
Montants en chaînes décimales exactes ; **totaux par devise seulement**, aucune conversion.

## 20. Serveur MCP pour les assistants (lot 6)

Décisions D61 à D67 (provisoires). Un assistant (Claude Code, Claude Desktop…) **consulte** et **prépare** ; il
ne peut ni signer, ni approuver, ni transmettre. Le central n'y gagne aucun pouvoir : un ordre préparé par un
assistant est un brouillon (§5) qu'un humain relit et signe par passkey, et que l'agent revérifie.

- **Point** : `POST {KANTAMA_URL_MCP}` (défaut `{KANTAMA_URL_PUBLIQUE}/mcp`), transport **Streamable HTTP**
  (spécification MCP 2026-07-28, <https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http>),
  servi par le SDK officiel `mcp` 2.3.0 en mode **sans état**, réponses `application/json`.
- **Deux époques** : une requête portant `MCP-Protocol-Version: 2026-07-28` et ses métadonnées `_meta` est servie
  selon 2026-07-28 (sans poignée de main ; `server/discover`) ; un `initialize` (2025-11-25, 2025-06-18…) est servi
  selon la version négociée. Aucun `Mcp-Session-Id` n'est émis.
- **Avant le SDK**, pour chaque requête HTTP, dans cet ordre :
  1. `Origin` présent et absent de `KANTAMA_MCP_ORIGINES` → **403** (protection DNS-rebinding exigée par la
     spécification ; les clients hors navigateur n'en envoient pas) ;
  2. `Authorization: Bearer kmcp_…` absent, inconnu, révoqué ou expiré → **401** + `WWW-Authenticate: Bearer
     realm="kantama-mcp"` ; le cookie et le jeton de session de la console ne sont **jamais** lus ici ;
  3. plus de `KANTAMA_MCP_APPELS_MIN` (240) requêtes dans la minute pour ce jeton → **429** + `Retry-After: 60`.

  Corps des refus : erreur JSON-RPC sans `id` (`{"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Jeton révoqué."}}`).
  Corps de requête limité à 256 Kio (413).

## 21. Jetons d'accès des assistants (lot 6)

Gérés depuis la console (session requise) :

| Requête | Effet |
|---|---|
| `GET /v1/assistants` | `{jetons: [{id, nom, portee, debut, cree_le, expire_le, revoque_le, utilise_le, appels, etat, createur, ordres_prepares}], url, console, durees_j}` |
| `POST /v1/assistants {nom, portee, duree_j}` | `201` ; seule réponse qui contient `jeton` (montré une fois) ; `portee` ∈ `lecture`, `preparation` ; `duree_j` ∈ 7, 30, 90, 365 |
| `POST /v1/assistants/{id}/revocation` | effet immédiat (le jeton est vérifié à chaque requête) ; `409` si déjà révoqué |

- Format : `kmcp_` + base64url de 32 octets aléatoires (48 caractères). Le central garde `SHA-256(jeton)` et les
  11 premiers caractères (`debut`) pour le reconnaître ; une base divulguée ne permet pas de s'en servir.
- Un jeton est lié à **un utilisateur et à son espace** : un outil voit ce que cet utilisateur voit dans la console.
- `etat` : `actif`, `expire`, `revoque`. `utilise_le` est mis à jour au plus toutes les 30 s ; `appels` compte les
  appels d'outils.
- Journal : `assistant.jeton_cree {jeton, nom, portee, expire_le, par}`, `assistant.jeton_revoque {jeton, nom, par}`,
  `assistant.refus {jeton, nom, raison}` (jeton révoqué ou expiré présenté, au plus une fois par minute et par jeton).

## 22. Outils (lot 6)

Réponses : un texte JSON compact (clés vides retirées), dates ISO 8601 UTC. Les dix premiers outils portent
`readOnlyHint: true`.

| Outil | Arguments | Rend |
|---|---|---|
| `lister_projets` | — | nom, environnements, agent (hôte, statut, en ligne), sondes saines/total, alertes actives, nombre d'actions |
| `lister_agents` | — | hôte, statut, en ligne, muet, version, empreinte, dernier battement |
| `voir_projet` | `projet` | services, sondes, certificats, **actions déclarées** (id, niveau, environnements, paramètres typés) |
| `lister_deploiements` | `projet` | par service : version en ligne, précédente, 5 derniers commits ; prévisualisations en ligne et branches |
| `lister_alertes` | `etat?` (`actives`…), `projet?` | 100 alertes au plus : règle, gravité, état, titre, détail, dates |
| `lister_erreurs` | `projet`, `etat?` | 50 erreurs au plus : titre et lieu (masqués), niveau, occurrences, dates, version |
| `lister_sauvegardes` | `projet?` | sauvegardes déclarées et 15 dernières opérations, ou la vue d'ensemble |
| `lire_journal` | `type?` (préfixe), `projet?`, `derniers` (≤ 200) | événements (rang, type, date, données sans clé `secret…`, début d'empreinte) |
| `lister_ordres` | `statut?`, `projet?`, `limite` (≤ 100) | ordres et statut ; lien « relire et signer » des brouillons |
| `voir_ordre` | `ordre_id` | paramètres **lus dans les octets**, signataires, reçu de l'agent, **résultat lu dans les octets signés** (code de sortie, durée, 20 dernières lignes masquées une seconde fois) |
| `preparer_ordre` | `projet`, `env`, `action`, `params?` | §23 |

Un refus attendu (projet inconnu, paramètre invalide, portée insuffisante, limite) revient comme **erreur d'outil**
(`isError: true`) avec un message en français, et est inscrit au journal (`ok: false`).

## 23. Préparation par un assistant, garanties (lot 6)

`preparer_ordre` exige la portée `preparation`. Dans l'ordre : au plus `KANTAMA_MCP_BROUILLONS_MAX` (5) ordres de ce
jeton en attente de signature ; au plus `KANTAMA_MCP_PREPARATIONS_MIN` (10) préparations par minute ; puis **la même
fonction que `POST /v1/ordres/preparation`** (§5 : liste fermée, environnement, paramètres, `core.secrets.apply`
refusé). L'ordre garde `assistant: {jeton, nom}` à côté de ses octets, **pas dedans** : les octets signés sont
identiques à ceux d'un ordre préparé dans la console. Réponse :

```json
{"ordre":"ord_8e82…","statut":"draft : attend une signature humaine par passkey (rien n'est exécuté)",
 "resume":{"action":"outil.repeter","libelle":"Répéter un texte","projet":"essai-mcp","env":"production",
           "params":{"texte":"bonjour"},"signatures_requises":1},
 "lien":"https://console.exemple/a-signer?ordre=ord_8e82…","expire_le":"2026-11-13T18:39:17Z","sha256":"…"}
```

`GET /v1/ordres…` rend `assistant` (ou `null`) ; À signer, le tiroir et Activité affichent « préparé par
l'assistant « nom » ». Journal : `ordre.prepare` porte `assistant` (identifiant du jeton), et chaque appel d'outil
ajoute `assistant.appel {jeton, nom, outil, par, ok, raison?, ordre?, projet?}`.

**Garanties, vérifiées par `tests/test_assistants.py`** :

- aucun chemin vers la signature : le module du serveur MCP n'importe ni la vérification des passkeys, ni le relais,
  ni la route d'approbation ; aucun outil ne signe, n'approuve ni ne transmet ; une méthode JSON-RPC inventée est
  refusée (`-32601`) ; des « approbations » glissées dans `params` sont refusées comme paramètre inconnu ;
- le jeton MCP n'ouvre pas l'API de la console (`/v1/ordres/{id}/approbations`, `/v1/ordres/preparation`,
  `/v1/ordres`, relais direct : 401) ; le jeton et le cookie de session n'ouvrent pas `/mcp` (401) ;
- l'ordre préparé reste `draft` et rien ne part vers l'agent avant la passkey d'un humain ;
- la valeur du jeton n'apparaît jamais dans le journal, qui reste intact.

**Modèle de menace** : un jeton volé permet de lire ce que voit son utilisateur et, en portée `preparation`, de
déposer au plus 5 brouillons qui expirent en 5 minutes ; il ne permet ni de signer, ni d'exécuter. Un assistant
manipulé (injection d'instructions par un contenu lu) peut préparer un ordre trompeur : l'écran de confiance montre
ce qui est réellement signé, lu dans les octets, avec la mention de l'assistant. La révocation est immédiate.

**Pont stdio** (`serveur/outils/pont_mcp.py`, bibliothèque standard seulement) : lit une ligne JSON-RPC sur stdin,
la poste au point avec le jeton (`KANTAMA_MCP_JETON`, jamais en argument), recopie `MCP-Protocol-Version`,
`Mcp-Method` et `Mcp-Name` (base64 `=?base64?…?=` si besoin), écrit la réponse sur stdout ; il ne garde rien.


## 24. Battements mesurés par le central (planche v8, C:agents)

À chaque message `heartbeat`, le central note l'**écart depuis le battement précédent du même agent**,
mesuré avec sa seule horloge monotone (aucune horloge d'agent n'entre dans le calcul). Les 240 derniers
écarts de chaque agent restent **en mémoire** (perdus au redémarrage du central) et se lisent par
`GET /v1/agents-battements` → `{ "attendu_ms": 15000, "agents": { "<agent_id>": [[à, écart_ms], …] } }`.
Une reconnexion repart de zéro (pas d'écart compté à travers une coupure).

## 25. Retrait et ajout d'une passkey chez les agents (planche v8, C:appareil-retrait, C:appareil-ajout)

Chaque agent garde **sa** liste de confiance et ne la change que sur **ordre signé** :

- `core.trust.add {credential_id, alg, public_key, label}` (niveau `double`, signé par deux passkeys qu'il
  connaît déjà) : refusé avant le reçu si la passkey y est déjà ; ajoutée puis liste réécrite (atomique).
- `core.trust.remove {credential_id}` (déclaré `single` ; l'agent exige **min(2, passkeys de gouvernance
  restantes)** signatures, jamais celle de la passkey retirée : D75, révisée le 2026-11-17, voir
  `protocole-ordres-signes.md`) : refusé avant le reçu si la passkey est inconnue, si c'est **la dernière**, ou si
  les signatures ne suffisent plus contre la liste du moment ; retirée puis liste réécrite. Le vérificateur partage la même liste : la clé
  retirée ne signe plus rien dès la fin de l'exécution.
- Résultat signé habituel (§6) : `target = "liste de confiance"`, déroulé `debut` puis `sortie`.

Côté central :

- `POST /v1/passkeys/{id}/retrait {confirmation}` retire la passkey **au central** (connexion à la console,
  signature d'ordres préparés ici ; sessions ouvertes avec elle fermées) quand `min(2, passkeys restantes)`
  appareils **distincts** l'ont confirmée, **jamais la passkey retirée elle-même**, jamais la dernière ;
  la demande en cours (premières confirmations) vit 10 minutes et se lit dans `GET /v1/passkeys` (`retrait`)
  et `GET /v1/passkeys/{id}/retrait`. Une fois retirée, le central **prépare** `core.trust.remove` pour
  chaque agent approuvé (un ordre par agent, dans le premier environnement de son projet) : il reste à le
  relire et le signer dans la console (5 minutes).
- `POST /v1/passkeys/{id}/diffusion` prépare de même `core.trust.add` pour chaque agent approuvé.
- `GET /v1/confiance/agents` : ce que chaque agent connaît, déduit de la liste remise à son approbation
  (`agent.confiance_remise`) puis des résultats **signés** de ses ordres `core.trust.*` réussis.
- **Ordre des passkeys** (révision du 2026-11-17) : toute liste de passkeys (`GET /v1/passkeys`, membres, remise initiale à
  un agent, retraits, revue des accès, rapport de conformité, ordres préparés pour un membre) suit l'**ordre de création**,
  donné par `passkeys.rang` (identité attribuée par la base à l'insertion), et non plus `cree_le`, à la seconde près : deux
  passkeys créées dans la même seconde sortaient dans un ordre imprévisible. Migration `b7d3f9a1c5e2` (les passkeys
  existantes gardent l'ordre `cree_le`, puis identifiant).

## 26. Codes de secours (planche v8, C:appareils, C:connexion)

10 codes par membre (`xxxxx-xxxxx`, alphabet sans caractères ambigus, ~50 bits chacun), montrés **une fois**,
gardés en SHA-256, recréés sur confirmation par passkey (`POST /v1/codes-secours`, but `codes.regeneration`,
cible = l'utilisateur). `POST /v1/session/secours {espace, code}` ouvre **une** session sans passkey (code
consommé, journal `codes_secours.utilise`), le temps d'ajouter un appareil : elle ne signe aucun ordre et ne
confirme aucun geste de confiance. 10 essais par espace et par quart d'heure (en mémoire).

## 27. Mesures des conteneurs et requêtes (écrans fidèles)

L'agent relève, toutes les 30 s (`--mesures 30s`, `0` pour aucun relevé), **les conteneurs du projet** :
ceux qu'il a mis en ligne (étiquettes `kantama.projet`/`kantama.service`, prévisualisations exclues) et tous
les services des **fichiers compose déclarés** (étiquette `com.docker.compose.service` ET fichier compose
identique : le même nom dans un autre projet ne compte pas). `docker stats --no-stream` donne processeur et
mémoire ; pour les services `app`, les lignes `Request` des journaux de kamal-proxy depuis le relevé précédent
donnent le nombre de requêtes, les 5xx, p50/p95/p99 et les 8 routes les plus demandées (segments variables
remplacés par `:id`) ; les sondes de l'agent (user-agent `kantama-agent/…`) ne comptent pas.

```json
{"type": "metrics", "at": 1794…, "interval": 30,
 "containers": [{"service": "api", "env": "", "name": "boutique-api-1", "cpu": 3.21, "mem": 13107200, "mem_limit": 1610612736}],
 "requests": [{"service": "web", "env": "production", "count": 412, "errors": 1, "p50_ms": 4, "p95_ms": 40, "p99_ms": 90,
               "routes": [{"route": "GET /v1/commandes/:id", "count": 120}]}]}
```

**Non signé** (informatif, comme `probes`) ; pendant une coupure, seul le dernier `metrics` attend. Le central
garde des **points bruts 8 jours** (table `mesures` : `cpu`, `mem`, `req`, `err`, `p50`, `p95`, `p99`, `route`,
plus `sonde`/`sonde_ok` à chaque mesure de sonde) et les sert par fenêtre de 15 min à 8 jours, en 60 cases :
`GET /v1/projets/{nom}/mesures?fenetre=&fin=&service=` (moyenne, somme, maximum, nombre et centiles exacts par
case ; latences des requêtes = moyenne des centiles de l'agent par case), avec la disponibilité sur 30 jours
(agrégats des sondes), les ordres du projet dans la fenêtre et les erreurs reçues au format Sentry sur 24 h.

## 28. Journaux à la demande (écrans fidèles)

Le central **ne garde aucun journal**. `GET /v1/projets/{nom}/journaux?depuis=&jusqua=&services=&niveau=&texte=&limite=`
(fenêtre de 7 jours au plus, 2 000 lignes au plus) envoie à l'agent :

```json
{"type": "logs_request", "request": {"id": "jrn_…", "since": 1794…000, "until": 1794…000, "services": ["api"],
 "min_level": "warn", "text": "PAY-", "limit": 500}}
```

L'agent lit `docker logs --timestamps --since --until --tail 5000` de chaque conteneur du projet (§27), **masque
chaque ligne** (valeurs exactes des secrets qu'il a écrits, puis les motifs du §8), en déduit le niveau (champ
`level`/`severity` d'une ligne JSON, sinon le mot `INFO`/`WARN`/`ERROR`… ; à défaut `info`) et la durée
(`duration_ms` ou « 38 ms » / « 1,2 s »), filtre **après masquage** (un secret masqué ne se retrouve pas par
le filtre) et répond :

```json
{"type": "logs", "id": "jrn_…", "lines": [{"at": 1794…512, "service": "api", "env": "", "container": "boutique-api-1",
 "stream": "stdout", "level": "error", "text": "{\"token\":\"••••\"}", "masked": 1, "duration_ms": 12}],
 "total": 61, "read": 340, "truncated": false, "since": …, "until": …,
 "histogram": {"start": …, "step": 60000, "counts": [...60], "errors": [...60]}}
```

Le central ne remet la réponse qu'à la demande portant **cet identifiant, adressée à cet agent** (20 s au plus,
sinon 503 ; agent hors ligne : 503), puis l'oublie. **Conservation** : celle du pilote de journaux de Docker
sur le serveur (`json-file` par défaut, sans rotation tant qu'on ne règle pas `max-size`/`max-file`) ; Kantama
n'en fait aucune copie. Lecture seule, sans signature : les journaux restent sur le serveur, seules les lignes
demandées, masquées, le quittent.

## 29. Carte du projet et état du projet dans l'inventaire (écrans fidèles)

L'inventaire porte deux champs de plus :

- `topology` : `machine` (`docker info` : processeurs, mémoire, système, version de Docker), `compose` (pour
  chaque service des fichiers compose déclarés : image, `depends_on`, déclaré ou non dans kantama.yaml, fichier
  relatif `file` (premier fichier qui le définit) et `files` (tous les fichiers empilés qui le définissent ; une
  pile est fusionnée comme Docker Compose : un nœud par service) — jamais les variables ni les commandes), `containers` (conteneurs du §27), `proxy` ;
- `project_state` : `{"paused": bool, "paused_at", "removed": bool, "removed_at"}` (§30).

## 30. Pause et retrait du projet (écrans fidèles)

Trois actions du socle, ordres signés comme les autres :

| Action | Niveau | Effet sur l'agent |
|---|---|---|
| `core.project.pause` | une passkey | refuse **tout** ordre (reçu signé « projet en pause ») sauf la reprise et le retrait ; sondes, mesures et sauvegardes planifiées continuent |
| `core.project.resume` | une passkey | accepte de nouveau les ordres |
| `core.project.remove` | **deux appareils** | ne prend **plus aucun ordre** pour ce projet, n'envoie plus ni sondes ni mesures ; ne touche ni aux conteneurs ni aux sauvegardes |

L'état est écrit dans `projet.json` (dossier de l'agent, survit au redémarrage) et annoncé dans l'inventaire. Le
central marque alors le projet (`en_pause`, `retire_le`) : un projet retiré disparaît de la console (404), rien
n'est effacé (journal, ordres, sauvegardes sur le serveur). Revenir : nouvel enrôlement de l'agent.

## 31. Garde « montant inhabituel » (écrans fidèles)

Un paramètre entier peut déclarer `unusual` : `above` (seuil fixe) et/ou `times_average` (multiple de la
moyenne des exécutions **réussies** des 30 derniers jours, à partir de 3 valeurs), `unit` pour l'affichage.
Au-delà, l'ordre signé doit porter la vérification humaine dans un champ facultatif de l'ordre :

```json
{"v": 1, "id": "ord_…", …, "params": {"delivery_id": 42, "amount": 1250000}, "verified": {"amount": 1794300031}}
```

- **Agent** : il garde la moyenne de SES exécutions réussies (`gardes.json`, 500 valeurs par paramètre au
  plus) ; un ordre au-delà de la garde **sans** `verified[param]` est refusé dans son reçu ; `verified` sur un
  paramètre sans garde est refusé (rien d'inconnu dans un ordre).
- **Central** : il calcule sa propre moyenne (ordres réussis qu'il a relayés) pour prévenir. Le formulaire
  annonce la garde ; la relecture montre « J'ai vérifié ce montant » **décochée** et rien ne se signe tant
  qu'elle ne l'est pas. Cocher appelle `POST /v1/ordres/{id}/verification {"params": ["amount"]}` : tant
  qu'**aucune signature** n'est posée, le central refait les octets (même identifiant, même échéance) avec
  `verified` ; la console relit ces octets et recalcule le défi. Après une signature, l'ordre ne change plus :
  le second appareil voit la case cochée, lue dans l'ordre signé. Un assistant (MCP) ne coche jamais.

## 32. App mobile : liaison du téléphone (planche v8, M:lier ↔ C:appareil-ajout)

Le téléphone n'a ni mot de passe ni code à recopier : il présente un **ticket** affiché par la console.

| Étape | Qui | Requête | Effet |
|---|---|---|---|
| 1 | console (session) | `POST /v1/liaisons` | ticket `XXXX-XXXX-XXXX` (alphabet sans `0 O 1 I`, ~60 bits), **5 min** (`KANTAMA_LIAISON_DUREE_S`), gardé haché (SHA-256), lié à l'utilisateur ; réponse `{id, ticket, central, qr, expire_le, etat: "attente"}`, le ticket n'est montré qu'ici ; journal `liaison.creee` |
| 2 | téléphone (sans session) | `POST /v1/liaisons/scan {ticket, libelle, plateforme}` | ticket **brûlé** (un second scan → 409, inconnu ou échu → 404) ; `{liaison, secret, code, expire_le, espace, nom}` : `secret` (32 octets, gardé haché) identifie le téléphone pour la suite ; `code` = code d'appairage à 6 chiffres ; journal `liaison.scannee {libelle, plateforme}` ; 20 tickets par adresse et par quart d'heure (`KANTAMA_LIAISON_ESSAIS_MIN`, 429 au-delà) |
| 3 | console | `GET /v1/liaisons/{id}` | état et **même code** ; l'humain compare |
| 4 | console | `POST /v1/liaisons/{id}/approbation {confirmation}` | confirmation forte (§2, `/v1/confirmations/options`, but `liaison.approbation`, cible = l'identifiant de la liaison) ; une session ouverte par code de secours peut approuver sans (elle sert à ajouter un appareil) ; journal `liaison.approuvee` ; `POST …/refus` → `refusee` |
| 5 | téléphone | `POST /v1/liaisons/telephone/etat {secret}` | `{etat, code, expire_le, approuvee_par}` ; approuvée : `inscription {defi_id, options}` (options WebAuthn d'inscription du compte, `excludeCredentials` compris) |
| 6 | téléphone | `POST /v1/liaisons/telephone/verifier {secret, defi_id, credential}` | inscription vérifiée (`rp_id`, **origines**, UV) ; passkey ajoutée au compte, libellé du téléphone ; liaison `terminee`, secret effacé ; **session** du téléphone ouverte (`jeton`) ; journal `passkey.ajoutee {via: "liaison du téléphone, approuvée par …"}` |

QR : `kantama://lier?c=<adresse du central, encodée>&t=<ticket>` ; l'adresse est `KANTAMA_URL_MOBILE`, sinon la
console (qui relaie `/v1`). L'app n'accepte qu'une adresse HTTPS sur **son** domaine (`KANTAMA_DOMAINE`), un
sous-domaine compris. Les agents ne connaissent la nouvelle passkey qu'après `core.trust.add` (§25, D76).

## 33. App mobile : origines d'une assertion native

| Plateforme | `clientDataJSON.origin` |
|---|---|
| navigateur (console) | `https://<domaine de la console>` |
| app iOS (AuthenticationServices, domaine associé) | `https://<rp_id>` |
| app Android (Credential Manager) | `android:apk-key-hash:<base64url du SHA-256 du certificat de signature>` |

`KANTAMA_ORIGINES` (central) les liste ; le central refuse de démarrer sur une origine mal formée, l'agent
refuse une politique mal formée à l'enrôlement (`webauthn.ControlerOrigine`). Formes admises : `https://hôte[:port]`
sans chemin, `http://localhost[:port]` ou `http://127.0.0.1[:port]` (essais), `android:apk-key-hash:` suivi de
43 caractères base64url (32 octets). La vérification d'une assertion reste une comparaison **exacte** avec la
liste épinglée (§6 du protocole des ordres signés). Conversion de l'empreinte affichée par EAS ou keytool
(`AB:CD:…`) : `kantama_central.config.origine_android`, ou `console/lib/wellknown.ts`.

La console sert les fichiers qui autorisent l'app à utiliser le RP ID, à partir de ses variables (404 sinon) :
`/.well-known/apple-app-site-association` (`webcredentials.apps` et `applinks` sur `/lier`) et
`/.well-known/assetlinks.json` (`delegate_permission/common.get_login_creds` et `common.handle_all_urls`).

## 34. App mobile : notifications

`PUT /v1/notifications/appareil {jeton: "ExponentPushToken[…]", plateforme}` (session ouverte par **une passkey** ;
pas par un code de secours) attache le jeton à la passkey de la session (un jeton par passkey ; retiré avec
elle ; `DELETE` pour l'oublier ; journal `notifications.activees` / `desactivees`). Le central envoie par
l'API Expo Push (`KANTAMA_PUSH_URL`, `KANTAMA_PUSH_JETON` facultatif, délai 5 s, une reprise) :

| Quand | `data` | Titre / texte (fixes) |
|---|---|---|
| ordre préparé (console, assistant, diffusion), après la validation en base | `{"genre": "ordre", "id": "<ordre>"}`, `categoryId: "ordre"` | « Un ordre attend votre signature » / « Ouvrez Kantama pour le relire. Rien ne se signe depuis une notification. » |
| alerte ouverte, aggravée ou réveillée | `{"genre": "alerte", "id": "<alerte>"}` | « Nouvelle alerte » / « Ouvrez Kantama pour la voir. » |
| ordre signalé (§35) | `{"genre": "signalement", "id": "<alerte>"}` | « Un ordre a été signalé » / … |

**Jamais** d'action, de projet, d'environnement, de paramètre, de montant ni d'octet d'un ordre. Les actions
de la catégorie `ordre` (« Ouvrir », « Refuser ») **ouvrent l'app** sur l'ordre, relu dans ses octets : rien
ne se signe ni ne se refuse depuis la notification elle-même. Un ticket `DeviceNotRegistered` fait oublier le
jeton. Sans téléphone lié, aucune requête ne part.

## 35. App mobile : refuser, signaler, suspendre, réactiver

- `POST /v1/ordres/{id}/refus {signaler: false}` : un ordre `draft` non échu passe à `abandoned`, avec
  `refus: {par, passkey, at, signale}` (rendu par `GET /v1/ordres…`) ; journal `ordre.refuse`.
- `{signaler: true, suspendre: true, remarque}` (« Je n'ai pas demandé cela ») : en plus, chaque passkey qui a
  **déjà signé** cet ordre (sauf celle de la session) est **suspendue** au central (`suspendue_le`) : ses
  sessions sont fermées, elle n'ouvre plus de session (403), ne confirme plus aucun geste, ses approbations
  sont refusées (403), et ses signatures déjà posées sont retirées des ordres pas encore transmis (`draft`, `waiting`,
  `retenu`), qui redeviennent des brouillons (journal `ordre.signature_retiree`) ; la revue des accès fait de même quand
  elle retire une passkey (D97, D275, révisées le 2026-11-17) ; une alerte **panne** `signalement` s'ouvre (webhook, téléphones liés) ; journal
  `passkey.suspendue`, `ordre.signale` ; la réponse donne `suspendues`, `alerte`, `proprietaire` et `bloc`
  (rang du journal). `suspendre: false` alerte sans suspendre.
- `POST /v1/passkeys/{id}/reactivation {confirmation}` (but `passkey.reactivation`) : `min(2, autres passkeys
  actives)` appareils **distincts**, jamais la passkey suspendue ; la demande en cours vit 10 minutes et se lit
  dans `GET /v1/passkeys` (`reactivation`) ; journal `passkey.reactivation_signee`, `passkey.reactivee`.
- Les **agents** ne sont pas touchés : une passkey suspendue reste dans leur liste tant que `core.trust.remove`
  n'est pas signé (§25) ; le central, lui, ne relaie plus ses signatures.

## 36. Formules et droits de l'espace (formules, lot A)

> **Remplacé par D411 (2026-12-31).** Kantama est gratuit : une seule formule, « libre », tout compris et sans limite (`formules.LIBRE`). `GET /v1/formule` reste (lecture) ; l'essai, le retour à Solo, les changements programmés, les avis et la commande `outils/formule.py` sont retirés. La suite de cette section décrit l'état d'avant, gardé pour l'historique.

Chaque espace a une **formule** : `solo` (par défaut, et pour tout espace créé avant ce lot), `equipe` ou
`entreprise`. Les droits de chaque formule sont dans **une seule table**, dans le code du central
(`kantama_central/formules.py`, `DROITS`) ; la base ne garde que le nom de la formule. L'agent n'en sait rien :
une formule ne change ni ce qu'il vérifie ni ce qu'il accepte.

| Droit | Solo | Équipe | Entreprise | Lu par |
|---|---|---|---|---|
| `membres` / `projets` / `agents` | 1 / 3 / 2 | illimités | illimités | ce lot |
| `roles_par_environnement`, `signataires_multiples` | non | oui | oui | lot B (§40) |
| `retention_journaux_j` | 7 | 30 | 365 | lot D |
| `restaurations` | `manuelle` | `hebdomadaire` | `quotidienne` | lot D |
| `export_activite` | non | oui | oui | lot D |
| `domaine_personnalise` | non | non | oui | lot E |
| `sso` | non | non | oui | lot F |
| `hors_ligne` | non | non | oui | lot G |
| `alertes_sms` | non | oui | oui | aucun lot encore |

**Ce qui compte** : membres = utilisateurs de l'espace ; agents = agents `pending` ou `approved` ; projets = projets
non retirés, admis, dont l'agent est `approved`.

**Refus** : un ajout au-delà d'une limite répond **HTTP 402** avec
`{"detail": {"code": "limite_formule", "ressource": "agents", "formule": "solo", "limite": 2, "usage": 2, "message": "…"}}`
(message en français, qui dit quoi faire). Points de contrôle :

| Ajout | Où | Effet |
|---|---|---|
| code d'enrôlement | `POST /v1/agents/codes` | 402 |
| enrôlement d'un agent | `POST /v1/agents/enrolement` | 402 ; le code n'est **pas** consommé (transaction annulée) |
| projet nouveau | inventaire (`manifest.project` inconnu de l'espace) | projet **gardé en attente** (`en_attente_le`), journal `projet.en_attente` |
| invitation d'un membre, et son acceptation | `POST /v1/membres/invitations`, `POST /v1/invitations/verifier` (§37) | 402 |

Un projet **en attente** garde son inventaire et son manifeste à jour, ne figure pas dans `GET /v1/projets`, se lit
dans `GET /v1/formule` (`projets_en_attente`) et `GET /v1/projets/{nom}` ; la préparation d'un ordre y répond 402,
sauf `core.trust.*` et `core.project.*` (confiance des agents, pause, retrait). Il est **admis** (journal `projet.admis`),
du plus ancien au plus récent, dès qu'une place existe : à son inventaire suivant (projet retiré, agent révoqué) ou
aussitôt après le passage à une formule supérieure.

**Règle absolue** : une limite ne bloque jamais ce qui existe — ni la préparation, ni la signature
(`/approbations`), ni le relais (`POST /v1/agents/{id}/ordres`), ni l'exécution, ni les reçus et résultats —
et ne supprime rien. Au-delà d'une limite (après un retour à Solo), l'espace est **signalé**
(`depassements` dans `GET /v1/formule`), pas mis en lecture seule.

**Points de la console** (session ; aucune passkey : un changement de formule ne change ni qui signe ni ce qu'un
agent accepte) :

| Requête | Effet | Journal |
|---|---|---|
| `GET /v1/formule` | formule, origine (`defaut`, `essai`, `administration`, `paiement`), droits, `usage`, `depassements`, `projets_en_attente`, `essai {debut, fin, actif, jours_restants}`, `essai_possible`, `periode_payee_jusqua`, `programme`, `avis`, `formules` (la table entière) | — |
| `POST /v1/formule/essai` | Solo → Équipe tout de suite, pour `KANTAMA_ESSAI_DUREE_S` (14 jours), **une fois par espace** ; 409 sinon | `formule.essai_commence`, `formule.changee` |
| `POST /v1/formule/retour-solo` | période payée en cours : programmé à sa fin (`programme`) ; sinon tout de suite (un essai en cours s'arrête et ne se reprend pas) | `formule.retour_programme` ou `formule.changee` |
| `DELETE /v1/formule/programme` | annule le changement programmé | `formule.retour_annule` |
| `POST /v1/formule/avis/lu` | ferme l'avis | — |

Le passage à Équipe ou Entreprise **sans essai** n'existe pas dans la console tant que la facturation (lot C)
n'existe pas : l'exploitant du central utilise `python outils/formule.py changer ESPACE equipe|entreprise|solo
--raison "…" [--jusqua AAAA-MM-JJ]` (journal `formule.changee`, `par: "administration"` ; `--jusqua` pose la fin de la
période et y programme le retour à Solo). `python outils/formule.py voir ESPACE` lit l'état.

**Échéances** : la boucle du central (`KANTAMA_SURVEILLANCE_S`) applique les fins d'essai et les changements
programmés échus : l'espace revient à Solo (journal `formule.changee` par `kantama`, `formule.essai_termine`),
un **avis** est posé sur l'espace (`{genre: "essai_termine" | "changement_programme", at, de, vers}`, montré dans la
console jusqu'à ce qu'il soit lu) et les téléphones liés reçoivent une notification (§34) `{"genre": "formule",
"id": "<espace>"}`, au texte fixe : « La formule de votre espace a changé » / « Ouvrez Kantama pour voir ce qui
change. Rien n'est supprimé. » Ni e-mail ni SMS. `python outils/formule.py echeances [--a DATE]` fait la même
passe à une date choisie (horloge injectable : essais, rattrapage).

## 37. Membres de l'espace et invitations (équipe, lot B)

Un espace a un **propriétaire** (celui qui l'a créé : tous les droits, partout, il ne se retire pas) et des
**membres**. Un **gestionnaire** est le propriétaire ou un membre actif **signataire dans tous les environnements**
de l'espace ; lui seul invite, approuve, change les rôles et retire. Il n'y a pas d'e-mail dans le produit :
l'invitation reprend le patron de la liaison du téléphone (§32) et des codes d'enrôlement (§2).

| Étape | Qui | Requête | Effet |
|---|---|---|---|
| 1 | gestionnaire (session) | `POST /v1/membres/invitations {nom?, roles?}` | code `XXXX-XXXX-XXXX` (alphabet sans `0 O 1 I`, ~60 bits), **usage unique**, **48 h** (`KANTAMA_INVITATION_DUREE_S`), gardé haché (SHA-256), montré une seule fois avec le lien `<console>/invitation?code=…` ; `roles` proposés `{env: role}` (ignorés sans le droit `roles_par_environnement`) ; **402** au-delà de la formule (`formules.verifier_ajout(s, espace, "membres")`) ; journal `membre.invite` |
| 2 | personne invitée (sans session) | `POST /v1/invitations/consulter {code}` | `{espace, par, nom, expire_le}` ; inconnu, révoqué ou échu → 404 ; déjà utilisé → 409 ; 20 codes par adresse et par quart d'heure (429 au-delà) |
| 3 | personne invitée | `POST /v1/invitations/options {code, nom, email, libelle}` puis `POST /v1/invitations/verifier {defi_id, credential}` | options d'inscription WebAuthn (comme `/v1/comptes/inscription`, nouveau `user.id`) ; à la vérification, sous verrou : invitation encore valide et non utilisée (sinon 404/409), **limite de formule revérifiée** (402), passkey vérifiée (`rp_id`, origines, UV) ; utilisateur `role_espace = "membre"`, `etat = "en_attente"`, **code d'approbation** à 6 chiffres ; invitation **brûlée** ; rôles proposés posés ; session ouverte ; journal `membre.rejoint`, `passkey.ajoutee {via: "invitation"}` |
| 4 | membre en attente | `GET /v1/moi` | `{etat: "en_attente", code}` ; **toute autre requête → 403** `{code: "membre_en_attente"}` |
| 5 | gestionnaire | `POST /v1/membres/{id}/approbation {confirmation}` | confirmation forte (§2, but `membre.approbation`, cible = le membre) après comparaison du code des deux côtés ; `etat = "actif"` ; journal `membre.approuve` ; prépare les ordres des agents (§38) ; `POST …/refus` retire le compte en attente (`membre.refuse`) |

`GET /v1/membres` : environnements de l'espace, formule (`membres`, `usage`, `invitation_possible`, `depasse`,
`roles_par_environnement`, `signataires_multiples`), membres (état, rôles par environnement, appareils, ce que chaque
agent en sait d'après son inventaire, code d'approbation pour les gestionnaires), invitations en attente.
`DELETE /v1/membres/invitations/{id}` révoque (`membre.invitation_revoquee`).

**Confirmations** : la passkey qui confirme un geste de confiance (§2, D74) doit appartenir à la personne de la
session ; une approbation d'ordre (`/approbations`) aussi : chacun signe avec ses appareils, dans sa session.

**Retrait d'un membre** — `POST /v1/membres/{id}/retrait {confirmation}` (but `membre.retrait` ; jamais le
propriétaire, jamais soi-même) : au central, **tout de suite**, ses passkeys, sessions et rôles sont effacés, ses jetons
d'assistant révoqués (un jeton dont le membre n'est plus actif est de toute façon refusé par `/mcp` ; D62 révisée le 2026-11-17), ses
signatures retirées des ordres encore `draft`, son adresse libérée ; il ne compte plus contre la formule ; son nom
reste lisible dans l'Activité et les reçus (`retire_le`). Puis `core.member.remove {member}` est préparé pour chaque
agent qui le connaît (§38) ; journal `membre.retire`.

## 38. Rôles par environnement et liste de confiance des agents (équipe, lot B)

Rôles, par membre et par environnement (noms de `kantama.yaml`, réunis sur tous les projets de l'espace) :
`lecteur` (voit), `preparateur` (voit et prépare), `signataire` (prépare et signe). Sans ligne : `lecteur`. Le
propriétaire n'a pas de ligne : il signe partout. `PUT /v1/membres/{id}/roles {roles: {env: role}}` (gestionnaire,
droit `roles_par_environnement` de la formule, sinon 402 ; journal `membre.roles {changes}`).

**Au central** (retour immédiat, même règle que l'agent) : préparer un ordre demande `preparateur` ou mieux dans son
environnement (403 sinon) ; le signer demande `signataire` ; un ordre de **confiance** (`core.trust.*`,
`core.member.*`) se prépare par tout membre actif mais ne se **signe** que par le propriétaire ou un membre
signataire dans **tous** les environnements du projet. `GET /v1/ordres` et `GET /v1/ordres/{id}` disent pour chaque
ordre `attend_ma_signature`, `en_attente_de [{id, nom}]`, `je_peux_signer`, `membres_requis`, `membres_signes`, et
le nom du membre de chaque signature (`signataires[].nom`, hors octets signés). La notification « Un ordre attend
votre signature » (§34) ne part qu'aux téléphones des membres qui peuvent le signer.

**Chez l'agent** (la garantie) : `confiance.json` passe en **version 2** quand un membre y entre :

```json
{"version": 2,
 "keys": [{"id": "…", "alg": -7, "public_key": "…", "label": "PC HP", "added_at": 1794000000},
          {"id": "…", "alg": -7, "public_key": "…", "label": "PC d'Awa", "added_at": 1794000000, "member": "usr_…"}],
 "members": [{"id": "usr_…", "name": "Awa", "sign": ["staging", "production"], "set_at": 1794000000}]}
```

- une passkey **sans** `member` est celle du **propriétaire** : elle signe partout (toute liste version 1 est
  ainsi lue telle quelle) ; tant qu'aucun membre n'y entre, l'agent la réécrit en version 1 ;
- une passkey d'un membre ne compte que dans les environnements de `sign` de **son** membre ; un membre absent de
  `members` ne signe nulle part. Un ordre dont **une** signature vient d'un membre non autorisé est **refusé**
  (reçu signé « … n'est pas signataire en production »), même si le central l'a transmis ;
- la confiance de l'agent (`core.trust.*`, `core.member.*`) ne se signe que par une passkey du propriétaire ou d'un
  membre dont `sign` couvre **tous** les environnements du manifeste ; la liste ne peut jamais rester sans une telle
  passkey (refus avant le reçu : « plus aucune passkey ne pourrait signer la confiance de l'agent »).

Ordres du socle (liste fermée) :

| Action | Niveau | Paramètres | Effet |
|---|---|---|---|
| `core.trust.add` | double | `credential_id, alg, public_key, label, member?` | ajoute la passkey, rattachée au membre (`member` absent : propriétaire) |
| `core.member.set` | double | `member, name, sign?` (environnements séparés par des virgules ; absent : nulle part) | crée ou remplace le membre et ses environnements ; environnement inconnu → refusé |
| `core.member.remove` | single déclaré ; min(2, passkeys de gouvernance restantes) exigé par l'agent (D75) | `member` | retire le membre et **toutes** ses passkeys (jamais la dernière passkey) ; aucune passkey du membre ne signe |

Le central **prépare** ces ordres (un par agent approuvé, dans le premier environnement du projet) à l'approbation d'un
membre, à un changement de rôle, à la diffusion d'une nouvelle passkey d'un membre (`/v1/passkeys/{id}/diffusion`, avec
`member`) et au retrait ; `POST /v1/membres/{id}/diffusion` les prépare de nouveau (agent enrôlé après, ordre échu). Il
compare avec ce que l'agent annonce dans son inventaire (`trust` : identifiants tronqués à 16 caractères, membres et
environnements, non signé) et ne prépare que ce qui manque ; un ordre identique encore signable n'est pas préparé deux fois.

**Compatibilité** : un agent qui ne déclare pas `core.member.set` (version antérieure) ne reçoit **jamais** la passkey
d'un membre (il la croirait au propriétaire) : la console dit « agent à mettre à jour » et ce membre n'y signe pas.
La liste remise à l'approbation d'un agent (§2) ne contient plus que les passkeys **du propriétaire** (format v1).
Ses ordres et ses signatures existants fonctionnent comme avant.

## 39. Signataires multiples par action (équipe, lot B)

`kantama.yaml` : `signers: 2` (partout) ou `signers: {production: 2}` (par environnement ; ailleurs 1), entre 1 et 5,
pour une action déclarée. L'agent exige alors **N membres distincts** (le propriétaire compte pour un), en plus du
niveau (`level`, qui compte des passkeys distinctes) : passkeys requises = max(niveau, N). Deux appareils du même
membre ne font qu'un membre. L'agent l'annonce dans `declarations[].signers` (`{env: N}`, là où N > 1).

Au central : `requises = max(niveau, N)` ; l'ordre ne part vers l'agent qu'avec `requises` passkeys **et** N membres
distincts ; le second appareil d'un membre qui a déjà signé est refusé (409, « attend la signature d'un autre
membre ») ; la préparation est refusée si l'espace n'a pas N membres qui peuvent signer dans cet environnement : 402
(`ressource: "signataires"`) si la formule n'a pas le droit `signataires_multiples`, 422 sinon. Journal `ordre.signe
{nom, membres, membres_requis}`, `ordre.recu {noms}`.

## 40. Équipe et formule (équipe, lot B)

| Droit (§36) | Solo | Équipe, Entreprise |
|---|---|---|
| `membres` | 1 : l'invitation (création et acceptation) répond 402 | illimités |
| `roles_par_environnement` | non : le propriétaire, seul, a tous les droits ; les rôles ne se changent pas (402) | oui |
| `signataires_multiples` | non : une action à N > 1 membres n'est préparée que si l'espace a déjà ces membres | oui |

**Retour à Solo d'un espace de 3 membres** (règle absolue du lot A : rien n'est supprimé ni bloqué) : les 3 membres
restent, avec leurs passkeys et leurs rôles ; l'espace est **signalé** (`depassements: ["membres"]`, bandeau de
l'écran Membres) ; aucune invitation ne peut être créée **ni acceptée** (402) ; les rôles sont **figés** (402 au
changement) mais **continuent de s'appliquer**, au central comme chez les agents ; un ordre à N membres en cours se
termine, un nouveau se prépare et se signe ; retirer un membre reste possible ; approuver un membre déjà entré aussi.

## 41. Facturation : carte, mobile money, factures, impayés (facturation, lot C)

> **Retiré par D411 (2026-12-31).** Plus de facturation : `routes_facturation.py`, `facturation.py`, `prestataires.py` et les réglages Stripe / Djomy sont supprimés, ainsi que le commerce du back-office (forfaits, contrats, dérogations, prix, factures, codes promo). Les tables (abonnements, paiements, factures, forfaits, contrats, codes promo) restent en base, non lues. La suite de cette section décrit l'état d'avant.

Le central facture lui-même la formule Équipe : il calcule les périodes, les membres et le prorata, numérote les
factures, et ne délègue aux prestataires que l'encaissement. L'agent n'en sait rien ; **aucun ordre ne dépend de la
facturation** (règle absolue du lot A, §36). Décisions : D126 à D139 (provisoires).

**Prix** (`kantama_central/facturation.py`, `prix()`), en unités mineures, par membre actif :

| Monnaie | Mois | An | Réglage |
|---|---|---|---|
| EUR (carte) | 1 900 | 19 000 | `KANTAMA_PRIX_EUR_MEMBRE_MOIS` / `_AN` (défaut : la grille publiée, 19 € et 190 €) |
| GNF (mobile money, virement) | réglage | réglage | `KANTAMA_PRIX_GNF_MEMBRE_MOIS` / `_AN` ; **0 par défaut = indisponible** (jamais une conversion) |

**Prestataires** (`kantama_central/prestataires.py`, interface `creer`, `verifier`, `lire_webhook`, `expirer`) :

| Moyen | Prestataire | Réglages (environnement seulement) | Disponible si |
|---|---|---|---|
| `carte` | Stripe Checkout (`mode=payment`, `setup_future_usage=off_session`) | `KANTAMA_STRIPE_CLE_SECRETE`, `KANTAMA_STRIPE_SECRET_WEBHOOK`, `KANTAMA_STRIPE_URL` | clé **et** secret de webhook |
| `mobile_money` | Djomy, passerelle hébergée (`POST /v1/payments/gateway`) | `KANTAMA_DJOMY_CLIENT_ID`, `KANTAMA_DJOMY_CLIENT_SECRET`, `KANTAMA_DJOMY_URL`, `KANTAMA_DJOMY_PAYS` (`GN`) | identifiants **et** prix GNF du rythme |
| `virement` | aucun (sur demande) | — | constaté par l'administration |

Les secrets ne sont **jamais** en base, au journal, dans une réponse ni dans une trace (essai : `test_aucun_secret_nulle_part`).
Aucun numéro de carte ne passe par Kantama : le navigateur est envoyé sur la page du prestataire.

**Modèle** (migration `e5a9c3d7b1f4`) : `abonnements` (un par espace : formule, `cycle` `mois`|`an`, `devise`, `moyen`,
`etat` `actif`|`impaye`|`termine`, période, `membres_factures`, `grace_jusqua`, identifiants Stripe du client et de la
carte gardée chez Stripe) ; `factures` (`genre` `passage`|`echeance`, `numero` `F<année>-<rang>` continu par année civile,
`etat` `brouillon`|`a_regler`|`payee`|`annulee`|`abandonnee`, lignes, membres comptés, émetteur et client **figés à
l'émission**) ; `paiements` (`prestataire`, `reference`, `intention`, `etat` `en_attente`|`valide`|`echoue`|`en_double`|`a_verifier`,
`montant`, `recu` net de frais) ; `evenements_prestataires` (webhooks déjà traités).

**Points de la console** (session ; payer : gestionnaire, §37) :

| Requête | Effet | Journal |
|---|---|---|
| `GET /v1/facturation` | `moyens` (disponibilité par rythme et raison), `prix`, `membres_actifs`, `passage_possible`, `grace_j`, `abonnement`, `prochaine_echeance` (estimation avec prorata), `a_regler`, `factures`, `paiements`, `emetteur_configure`, `contact` | — |
| `POST /v1/facturation/passage {cycle, moyen}` | depuis Solo ou l'essai : facture **brouillon** (membres actifs maintenant), paiement `en_attente`, page du prestataire ; 201 `{paiement, url}` ; une tentative précédente non aboutie est abandonnée (session Stripe expirée) ; 409 si le moyen ou le rythme est indisponible | `facturation.paiement_ouvert` |
| `POST /v1/facturation/factures/{id}/reglement {moyen}` | facture `a_regler`, dans sa monnaie (EUR → carte, GNF → mobile money) ; 409 sinon | `facturation.paiement_ouvert` |
| `POST /v1/facturation/paiements/{id}/verification` | retour du navigateur (`/formule?paiement=…[&abandon=1]`) : **revérifie** auprès du prestataire | selon le résultat |
| `GET /v1/facturation/factures/{id}` · `…/document` | facture (JSON) · page HTML imprimable autonome (`Content-Security-Policy` stricte) | — |

**Webhooks** (sans session) : `POST /v1/facturation/webhooks/stripe` (`Stripe-Signature: t=…,v1=HMAC-SHA256(secret,
"t." + corps)`, horodatage à ±`KANTAMA_WEBHOOK_TOLERANCE_S`, 300 s) et `POST /v1/facturation/webhooks/djomy`
(`X-Webhook-Signature: v1:HMAC-SHA256(corps, clientSecret)`). Signature absente ou fausse : **400**, rien n'est lu.
Prestataire non configuré : 404. Chaque événement est inscrit une fois (`evenements_prestataires`) : un rejeu répond
`{"recu": true, "deja_traite": true}` sans effet. Un webhook ne fait que **réveiller** : le paiement désigné (métadonnée
`paiement`, sinon référence) est relu chez le prestataire. Le relais `/v1` de la console transmet ces deux en-têtes et le
corps octet pour octet : l'URL à déclarer peut être celle de la console.

**Revérification** (`facturation.constater`, la seule voie de validation) :

- Stripe : `GET /v1/checkout/sessions/{id}` puis `GET /v1/payment_intents/{id}` ; payé si `status=complete`,
  `payment_status=paid` **et** intention `succeeded` ; `expired`, `requires_payment_method`, `canceled` : échoué ;
  `requires_action` hors session : échoué (« la banque demande une authentification : réglez depuis la console ») ;
- Djomy : `POST /v1/auth` (`X-API-KEY: clientId:HMAC-SHA256(clientId, clientSecret)`, jeton `Bearer`), puis
  `GET /v1/payments/{transactionId}/status` ; **seul `SUCCESS` vaut paiement** (`CAPTURED`, `PENDING`… restent en
  attente) ; `FAILED`, `CANCELLED` : échoué ; `paidAmount` comparé à la facture, `receivedAmount` gardé (`recu`) ;
- dans tous les cas, notre identifiant de paiement, la monnaie et le montant doivent correspondre, sinon `a_verifier`
  (journal `facturation.paiement_a_verifier`) ; un paiement pour une facture déjà réglée ou annulée : `en_double`
  (journal `facturation.paiement_en_double`, remboursement par l'administration) ;
- appliqué une seule fois, sous verrou (webhook et retour simultanés) ; la boucle revérifie les paiements en attente
  (pendant 2 jours, au plus une fois par minute chacun) : un webhook perdu ne perd pas un paiement.

**Paiement validé** (journal `facturation.paiement_valide {facture, montant, devise, moyen, jusqua, origine}`) :

- passage : facture numérotée, période `[t, t + 1 mois | 1 an)` (même jour du mois suivant, ramené au dernier jour du mois),
  abonnement `actif`, `formules.changer(…, "equipe", "paiement")` **tout de suite** (un essai en cours s'arrête),
  `periode_payee_jusqua` = fin de période ;
- échéance : période suivante enchaînée sur l'échéance (pas sur la date du paiement), impayé levé (retour programmé annulé,
  `formule.retour_annule {par: "kantama"}`, avis retiré).

**Échéances** (`facturation.echeances(t)`, dans la boucle du central à la place de `formules.echeances`, qu'elle appelle ;
`python outils/facturation.py echeances [--a DATE]` fait la même passe à une date choisie) :

1. abonnement `actif` arrivé à `periode_fin` : si un retour à Solo est demandé pour cette date (ou si la formule a
   changé), abonnement `termine` sans facture (`facturation.abonnement_termine`) ; sinon facture de la période suivante,
   numérotée, `a_regler` : une ligne `base` (membres **actifs** ce jour-là × prix) et une ligne `prorata` par membre devenu
   actif pendant la période qui s'achève sans y avoir été compté (approbation, ou création pour le propriétaire) :
   `prix × (fin − arrivée) / (fin − début)`, arrondi à l'unité mineure, même s'il a été retiré depuis ; un retrait ne
   rembourse rien (`facturation.facture_emise`). Carte gardée chez Stripe : prélèvement hors session
   (`POST /v1/payment_intents`, `off_session`, `confirm`, `Idempotency-Key`), puis revérification ;
2. toujours impayé : abonnement `impaye`, `grace_jusqua = periode_fin + KANTAMA_FACTURE_GRACE_J` (7 jours) ; l'espace
   **garde sa formule** ; retour à Solo **programmé** (§36) pour la fin de la grâce (`formule.retour_programme {par:
   "kantama", raison: "facture … impayée"}`), que `DELETE /v1/formule/programme` refuse (409) ; avis
   `{genre: "impaye", at, facture, facture_id, jusqua}` ; notification (§34) `{"genre": "facture"}`, au texte fixe
   « Une facture Kantama est à régler » / « Ouvrez Kantama pour la voir. Rien n'est bloqué ni supprimé. » ;
3. fins d'essai et changements programmés échus (§36) : à la fin de la grâce, l'espace revient à Solo ;
4. abonnement `impaye` dont l'espace est revenu à Solo : `termine`, facture `annulee` (« rien n'est dû »), avis
   `{genre: "impaye_solo"}` ;
5. paiements en attente : revérifiés.

**Virement** (sur demande) : `python outils/facturation.py virement ESPACE --facture NUMÉRO --reference "…"` règle une
facture à régler ; `… virement ESPACE --passage --cycle mois|an --reference "…"` fait passer l'espace à Équipe avec une
facture en GNF émise et réglée (paiement `virement`, par `administration`). `… voir ESPACE` lit l'état.

**Facture imprimable** : numéro, date d'émission, période, émetteur (`KANTAMA_FACTURE_EMETTEUR_NOM`, `_ADRESSE`,
`_NUMERO_FISCAL`, `_CONTACT`, **vides par défaut** : la facture dit alors « Émetteur non configuré » et ne porte aucune
mention inventée), client (espace, titulaire), lignes, total, état, règlements (moyen, prestataire, référence).

## 42. Cycle de vie de l'espace : rétention de l'Activité, essais garantis, export, résiliation (lot D)

Décisions : D140 à D153 (provisoires). Le central ne garde **aucun journal de service** (§28, D82) ; ce qu'il garde
d'un espace, son **Activité**, est ce que la formule borne dans le temps.

### 42.1 Rétention de l'Activité

| Gardé par le central | Solo | Équipe | Entreprise |
|---|---|---|---|
| journal chaîné (§4) | 7 j | 30 j | 365 j |
| ordres terminés, avec signatures, reçus et résultats signés (`ordres.recu`, `ordres.resultat`) ; lignes d'exécution | 7 j | 30 j | 365 j |
| occurrences d'erreurs (`evenements_erreur`) / erreurs sans occurrence (`erreurs`) | 30 j / 90 j | 30 j / 90 j | 365 j / 365 j |

Durée = `formules.DROITS[…].retention_journaux_j`, lue **au moment de la purge** (`retention.purger`, boucle du central,
toutes les 40 passes ; `python outils/espace.py retention [--a DATE] [--espace ESPACE]`, horloge injectable). Une formule
supérieure n'efface rien de plus ; un retour à Solo n'efface rien sur le moment, puis la purge suivante applique 7 jours.
Les occurrences d'erreurs ne descendent jamais sous les durées d'avant ce lot (30 et 90 jours). Un ordre `draft`,
`retenu` ou `waiting` encore valable n'est jamais effacé. Inchangés : mesures (8 jours), agrégats des sondes (8 et 91
jours), comptes horaires des erreurs (8 jours), historique des sauvegardes. Un espace **résilié** n'est plus purgé.
`GET /v1/formule` et `GET /v1/journal/verification` disent `retention {activite_j, occurrences_erreurs_j, erreurs_j, solo_j}`.

**Point de reprise.** La purge n'efface que le **début** de la chaîne. Sous le verrou consultatif de l'espace (celui de
`journal.inscrire`), elle prend N = le plus grand `seq` d'un événement antérieur à `t − durée`, **inscrit d'abord** en fin de
chaîne l'événement

```json
{"type": "journal.reprise", "data": {"jusqua": N, "empreinte": "<hex de l'empreinte de l'événement N>", "at_dernier": …,
 "evenements": <nombre effacé>, "retention_j": 7, "par": "kantama"}}
```

puis efface les événements `seq ≤ N`. Vérification (`journal.verifier_lignes`, même algorithme que le vérificateur hors
ligne) : si le premier événement restant a `seq = 1`, la chaîne part de 32 octets nuls ; sinon il faut un événement
`journal.reprise` restant dont `data.jusqua = premier.seq − 1`, et la chaîne repart de `bytes.fromhex(data.empreinte)`.
Ruptures : « début effacé sans point de reprise », « point de reprise différent du maillon », « rang … attendu »,
« maillon précédent différent », « contenu modifié ». Le point de reprise est chaîné : le modifier casse la chaîne à partir
de lui. Une purge suivante efface l'ancien point avec le reste ; le plus récent ancre toujours le premier événement restant.
Essai : `test_purge_avec_point_de_reprise` (chaîne intacte après purge, falsification après le point détectée, point modifié
détecté, point effacé détecté).

### 42.2 Essais de restauration garantis

`test_every` (§11) planifie les essais **chez l'agent**, dans toutes les formules (rien n'est retiré à Solo). La formule
ajoute un **minimum garanti** par sauvegarde déclarée (droit `restaurations`) : Équipe, un essai **réussi** au moins tous
les 7 jours ; Entreprise, tous les jours ; Solo, aucun minimum. Un essai demandé est l'ordre `core.backup.test`, qui exige
**une passkey** (§11.4) : le central ne peut pas le lancer. La boucle (`sauvegardes.essais_garantis`, aussi
`outils/espace.py essais`) ouvre donc l'alerte de règle `sauvegarde`, clé `essai_du:<agent>:<nom>`, gravité `alerte`,
« … : essai de restauration en retard », quand `t > départ + minimum + 1 h` (départ = dernier essai réussi, sinon
max(passage à la formule, première copie) ; sans copie : rien à essayer). `donnees.preparer =
{projet, env, action: "core.backup.test", params: {backup}}` : la console en fait un bouton « Préparer l'essai » (ordre
préparé, à relire et signer). Résolue au premier essai réussi (ordre ou avis signé) ou si l'espace revient à Solo.

### 42.3 Export de l'Activité

`GET /v1/activite/export?format=json|csv` (session ; droit `export_activite`, ou espace résilié en lecture seule ; sinon
**402** `{code: "limite_formule", ressource: "export"}`), `Content-Disposition: attachment`, `Cache-Control: no-store`.

JSON `kantama/export-activite/v1` : `espace {slug, nom, formule, retention_j, resilie_le, lecture_jusqua}`, `journal
{algorithme, reprise, tete, intact, evenements [{seq, type, at, data, precedente, empreinte}]}`, `agents [{id, empreinte,
cle_publique, hote, statut}]`, `ordres [{id, agent, action, projet, env, statut, cree_le, octets, octets_sha256,
approbations [{credential_id, authenticator_data, client_data_json, signature, nom, libelle, at}], recu {octets, signature,
sha256}, resultat {…}, lignes [{seq, at_ms, etape, texte}]}]`. CSV : `seq,date_utc,type,par,details,empreinte`, UTF-8 avec BOM.

Vérificateur hors ligne publié dans la documentation (`docs/ecrans/site/verifier_export.py`, Python sans dépendance,
Ed25519 RFC 8032 en Python pur) : chaîne depuis le début ou le point de reprise ; empreinte de chaque agent = SHA-256(clé)[:8] ;
SHA-256 des octets de chaque ordre ; `clientDataJSON.challenge` de chaque approbation = défi de l'ordre (§5) ; signature
Ed25519 de l'agent sur chaque reçu (`kantama/recu/v1`) et résultat (`kantama/resultat/v1`), qui doivent désigner cet ordre et
cet agent ; reçu présent au journal (`ordre.recu_agent.recu_sha256`). Il n'a pas les clés des passkeys : leurs signatures sont
vérifiées par l'agent, dont le reçu signé en témoigne. **Aucun secret** (essai `test_export_verifiable_sans_secret` : secret
du webhook, jeton d'assistant, jeton de session absents du JSON et du CSV ; seuls les débuts `whsec_xxxx` et `kmcp_xxxxxx`
« pour reconnaître » existent au journal, comme avant).

### 42.4 Résiliation, lecture seule, réouverture, suppression

Colonnes `espaces.resilie_le`, `resilie_par`, `supprime_le` (migration `f2c8a4e6b0d3`) ; réglage `KANTAMA_LECTURE_SEULE_J`
(30). Ordres du socle (liste fermée, **gouvernance** : signés par le propriétaire ou un membre signataire partout, §38) :

| Action | Niveau | Paramètres | Effet chez l'agent |
|---|---|---|---|
| `core.space.close` | single | — | écrit `espace.json` (`closed`, ordre, `issued_at`) **avant le reçu**, de façon atomique et **synchronisée** (fichier temporaire, `fsync`, renommage ; échec : ordre refusé, rien ne change), puis refuse **tout** ordre authentique (reçu `refused` « espace Kantama résilié : cet agent n'accepte plus aucun ordre »), sauf `core.space.reopen` |
| `core.space.reopen` | single | — | seulement si fermé, et signé après la fermeture en vigueur ; écrit (synchronisé) avant le reçu ; l'agent accepte de nouveau les ordres |

Exceptions de dates, pour `core.space.close` **seulement** : validité jusqu'à 31 jours (le central la prépare pour 30 jours
et 12 heures, `cycle.DUREE_FERMETURE`), et acceptée même signée avant le démarrage de l'agent (agent injoignable au moment de
la résiliation). Son rejeu est sans effet tant que l'espace est fermé ; une fermeture signée avant la dernière réouverture est
refusée (`reopened_issued_at` gardé sur le disque). Un `espace.json` illisible ferme l'agent. La pause et le retrait du projet
n'empêchent ni la fermeture ni la réouverture. Surveillance, sondes et sauvegardes planifiées continuent (aucun ordre).
Inventaire : `space_state {closed, closed_at, closed_by_order, reopened_at}` (informatif, gardé par le central).

| Requête | Qui | Effet | Journal |
|---|---|---|---|
| `GET /v1/espace` | session | `resilie_le`, `lecture_jusqua`, `gestionnaire`, `export`, `retention`, `agents [{id, hote, empreinte, version, projet, env, sait_fermer, ferme, fermeture {ordre, statut, expire_le, raison}}]` | — |
| `POST /v1/espace/resiliation/preparation` | gestionnaire | un `core.space.close` par agent approuvé qui le **déclare** (reprend un ordre `draft` ou `retenu` encore valable) ; `anciens` : agents qui ne le connaissent pas | `ordre.prepare` |
| `POST /v1/ordres/{id}/approbations` (fermeture, espace non résilié) | gestionnaire | signée : statut **`retenu`**, rien ne part | `ordre.signe`, `ordre.retenu` |
| `POST /v1/espace/resiliation {nom, confirmation}` | gestionnaire, confirmation forte `espace.resiliation` (cible : l'espace), `nom` = adresse exacte | 409 `fermetures_a_signer` si un agent qui sait fermer n'a pas sa fermeture retenue ; sinon lecture seule, autres ordres ouverts abandonnés, invitations révoquées, abonnement `termine` (« résiliation de l'espace »), facture à régler annulée, tentative de paiement abandonnée, fermetures `waiting` puis transmises (sinon à la reconnexion, §3) | `espace.resilie {par, lecture_jusqua, fermetures, agents_anciens, abonnement_termine, factures_annulees}`, `ordre.abandonne`, `ordre.recu`, `ordre.transmis` |
| `POST /v1/espace/reouverture {confirmation}` | gestionnaire, confirmation `espace.reouverture` | pendant la lecture seule (410 après) : espace rouvert, **en Solo** (l'abonnement arrêté ne reprend pas), fermetures non remises abandonnées ; chaque agent fermé attend un `core.space.reopen` signé | `espace.rouvert`, `formule.changee` |

**Lecture seule** (`auth.courant`) : toute écriture répond **403** `{code: "espace_resilie", jusqua, message}`, sauf
`DELETE /v1/session`, `POST /v1/confirmations/options`, `/v1/espace/reouverture`, `/v1/espace/resiliation/preparation`,
`/v1/ordres/preparation` et `/v1/ordres/{id}/approbations|abandon` **pour `core.space.*` seulement** (même refus dans
`preparer_ordre`, donc aussi pour le serveur MCP), et `POST /v1/assistants/{id}/revocation` (couper un accès reste toujours
permis, D151 révisée le 2026-11-17). Plus d'enrôlement, ni d'erreurs reçues (404), ni de signal de tâche
(404). Un paiement tardif est `en_double` (à rembourser). La connexion des agents reste ouverte (fermetures, reçus).
`GET /v1/moi` porte `resiliation {le, lecture_jusqua}` (bandeau de la console).

**Suppression** (`cycle.suppressions`, boucle ; `outils/espace.py suppressions [--a DATE] [--espace ESPACE]`) : à
`resilie_le + 30 j`, sous le verrou de l'espace, toutes les lignes des tables qui ont `espace_id` sont effacées (leurs
filles par cascade), **sauf** `factures` et `paiements` ; l'espace est anonymisé (`slug = supprime-<id>`, nom « Espace
supprimé », `supprime_le`) ; adresse et e-mails libérés ; les canaux des agents sont fermés (4403, au plus tard à leur
battement suivant) ; une écriture au journal d'un espace supprimé échoue (`journal.EspaceSupprime`).

**Compatibilité** : un agent qui ne déclare pas `core.space.close` (version antérieure) ne peut pas être fermé : il est
listé dans `anciens`, au journal (`agents_anciens`) et signalé « à mettre à jour » dans la console ; la résiliation n'est pas
bloquée pour lui. Les ordres, signatures et listes de confiance existants ne changent pas.

## 43. Domaine et marque personnalisés (lot E)

Décisions : D154 à D163 (provisoires). Droit `domaine_personnalise` de la formule (§36) : Entreprise.

### 43.1 Passkeys et agents : un relying party de plus, jamais à la place

Une passkey est liée à un RP ID. L'agent épingle le RP ID et les origines **à l'enrôlement** (§2, `central.json`).
Choix (D154) : le domaine d'un client (`ops.client.com`) devient un **relying party supplémentaire**, avec ses propres
passkeys ; le RP ID principal et ses origines (console principale, app iOS `https://<rp_id>`, app Android
`android:apk-key-hash:…`) **ne changent jamais**. Ce n'est pas *Related Origin Requests* (`/.well-known/webauthn`) :
ce mécanisme est limité à 5 domaines enregistrables par RP ID (une seule liste pour tous les clients), publie la liste
des domaines de tous les clients, n'était pas livré par Firefox au moment du choix (novembre 2026 : Chrome et Edge
depuis la version 128, Safari depuis la 18), et aurait de toute façon exigé de faire accepter par l'agent une origine
nouvelle.

| Ce que vérifie l'agent | Passkey sans `rp_id` (toutes celles d'avant le lot E) | Passkey créée sur un domaine (`rp_id`) |
|---|---|---|
| `rpIdHash` | SHA-256(RP ID épinglé) | SHA-256(`rp_id` de la passkey) |
| `clientDataJSON.origin` | ∈ origines épinglées | ∈ origines de **ce** domaine, ajoutées par `core.rp.add` |
| sans `core.rp.add` signé | inchangé | passkey refusée (et `core.trust.add {rp_id}` refusé avant le reçu) |

`confiance.json` (version 2) porte `relying_parties: [{rp_id, origins, added_at}]` et, par passkey, `rp_id`. Une
version 1 se relit telle quelle. Le central **ne peut pas** faire accepter une origine ni un RP ID : seuls ces ordres
du socle le font (liste fermée, **gouvernance** : propriétaire ou membre signataire partout, §38) :

| Action | Niveau | Paramètres | Effet chez l'agent |
|---|---|---|---|
| `core.rp.add` | double | `rp_id`, `origins` (séparées par des virgules, 1 à 4) | ajoute le domaine ; refusé avant le reçu s'il est mal formé, si c'est le RP ID principal, s'il est déjà là, si une origine est Android ou hors du domaine (`webauthn.ControlerRP`) |
| `core.rp.remove` | single déclaré ; min(2, passkeys de gouvernance restantes) exigé par l'agent (D75) | `rp_id` | retire le domaine **et toutes les passkeys créées sur lui** ; jamais si la liste restait vide ou ingouvernable ; aucune passkey du domaine ne signe |
| `core.trust.add` | double | `…, rp_id?` | la passkey est rattachée à ce domaine (qui doit déjà être accepté) |

Formes d'origine (§33) : `http://` admis aussi sur un sous-domaine de `localhost` (essais, RFC 6761). Inventaire :
`trust.relying_parties [{rp_id, origins}]` et `trust.keys[].rp_id` (informatifs, non signés). Essais Go :
`internal/ordre/domaine_test.go` (origine non autorisée par ordre signé refusée ; bascule sans casse ; contrôles),
`internal/central/domaine_exec_test.go` (exécution, liste réécrite et relue).

### 43.2 Hôtes acceptés

Le relais de la console (`app/v1/[...chemin]/route.ts`) pose `X-Kantama-Hote` = l'en-tête `Host` reçu, et ne transmet
jamais celui d'un navigateur. Le middleware du central (`domaines.Hotes`) en déduit le relying party de la requête :

| Hôte | RP ID | Origines | Réponse |
|---|---|---|---|
| principal : hôtes de `KANTAMA_ORIGINES`, `KANTAMA_URL_CONSOLE`, `KANTAMA_URL_MOBILE`, `KANTAMA_HOTES_PRINCIPAUX` | `KANTAMA_RP_ID` | `KANTAMA_ORIGINES` | servi |
| domaine **vérifié et activé** d'un espace non supprimé | le domaine | `KANTAMA_DOMAINE_ORIGINE_MODELE` (`https://{domaine}`) | servi |
| tout autre (domaine seulement demandé, vérifié non activé, sous-domaine, inconnu) | — | — | **421** `{code: "hote_inconnu"}`, avant toute route |
| requête sans l'en-tête (agents, app mobile qui joint le central, outils, webhooks) | principal | principal | servi |

La console (`proxy.ts`) demande `GET /v1/hote` avant chaque page (gardé 15 s) : hôte inconnu → page 421 ; sur un
domaine de client, ni le site public (accueil, tarifs, documentation…, inscription → `/connexion`) ni les fichiers
`/.well-known` de l'app mobile.

**Sessions** : `sessions.hote` = le domaine où elle s'ouvre (NULL : principal), revérifié à chaque requête (401 ailleurs) ;
cookie `kantama_session` sans attribut `Domain` (hôte exact), `SameSite=Strict`, `HttpOnly`. **Passkeys** :
`passkeys.rp_id` (NULL : principal) ; connexion, confirmation forte et signature d'un ordre n'acceptent que la passkey du
domaine de la requête (403 `passkey_autre_domaine`), et sur un domaine, que les comptes de son espace. Une signature
faite avec une passkey du domaine n'est pas relayée à un agent qui n'annonce pas ce domaine (409
`domaine_inconnu_de_l_agent`) : il la refuserait. Création d'un espace, liaison d'un téléphone, activation, arrivée et
retrait du domaine : console principale seulement (403 `domaine_principal_requis`). Les liens produits par le central
(« relire et signer » du MCP, invitations, retours de paiement, QR du téléphone) restent sur `KANTAMA_URL_CONSOLE` /
`KANTAMA_URL_MOBILE`. Pas de CORS sur `/v1` : le navigateur ne parle qu'à la console de son hôte (même origine).

### 43.3 Parcours

| Étape | Qui | Requête | Effet | Journal |
|---|---|---|---|---|
| 1 | gestionnaire | `POST /v1/domaine {nom}` | nom normalisé (minuscules, sans schéma, chemin ni port) ; refusé (422) : IP, `localhost`, hôtes principaux et leurs sous-domaines, `*.localhost` hors essais (`KANTAMA_DOMAINES_LOCALHOST`) ; un domaine par espace (409) ; déjà **vérifié** par un autre espace : 409 `domaine_pris` ; jeton de vérification | `domaine.ajoute` |
| 2 | client | DNS | `TXT _kantama.<domaine>` = `kantama-verification=<jeton>` ; `CNAME <domaine>` → `KANTAMA_DOMAINE_CIBLE` (sinon l'hôte de la console principale) | — |
| 3 | gestionnaire | `POST /v1/domaine/verification` | vraie requête DNS (dnspython ; `KANTAMA_DNS_SERVEURS`, `KANTAMA_DNS_PORT`) ; NXDOMAIN, pas de TXT, valeur différente, délai : raison gardée ; trouvé : `verifie_le` (index unique partiel : un domaine vérifié n'a qu'un espace) | `domaine.verifie` / `domaine.verification_echouee` |
| 4 | gestionnaire | `POST /v1/domaine/activation {confirmation}` (but `domaine.activation`, cible = le domaine) | le central sert le domaine ; un `core.rp.add {rp_id, origins}` préparé par agent approuvé qui le déclare (`ordres`) ; les autres listés (`sans_ordre`, « à mettre à jour ») | `domaine.active`, `ordre.prepare` |
| 5 | gestionnaire | signature des `core.rp.add` (deux appareils déjà connus, console principale ou app) | l'agent l'exécute ; `POST /v1/domaine/diffusion` les prépare de nouveau (agent enrôlé après, ordre échu) | `ordre.*` |
| 6 | membre actif | `POST /v1/domaine/arrivee {confirmation}` (but `domaine.arrivee`) | ticket 32 octets, 5 min (`KANTAMA_ARRIVEE_DUREE_S`), usage unique, gardé haché ; URL `https://<domaine>/arrivee#t=…` (fragment) ; refusé à une session de code de secours, et sous SSO obligatoire à tout membre soumis au SSO (403 `sso_obligatoire`, le propriétaire excepté ; D157 et D167 révisées le 2026-11-17) | `domaine.arrivee_preparee` |
| 7 | navigateur, sur le domaine | `POST /v1/domaine/arrivee/options {ticket, libelle}` puis `…/verifier {defi_id, credential}` | ticket brûlé ; inscription WebAuthn **sur le RP ID du domaine** ; passkey `rp_id = domaine` ; session ouverte sur ce domaine ; SSO devenu obligatoire depuis le ticket : 403 `sso_obligatoire` aux deux étapes (ticket brûlé, aucune passkey créée, aucune session) | `passkey.ajoutee {via: "arrivée sur …", domaine}` |
| 8 | navigateur | `POST /v1/passkeys/{id}/diffusion` | `core.trust.add {…, rp_id}` préparé pour chaque agent qui annonce le domaine ; les autres dans `sans_ordre` | `passkey.diffusion_preparee` |
| — | gestionnaire | `DELETE /v1/domaine {confirmation}` (but `domaine.retrait`) | refusé (409 `membres_sans_appareil`) si un membre n'a d'appareil que sur ce domaine ; sinon sessions du domaine fermées, ses passkeys retirées du central, `core.rp.remove` préparé pour chaque agent qui l'annonce ; domaine libéré | `domaine.retire` |

`GET /v1/domaine` : `droit`, `fige`, `gestionnaire`, `principal`, `ici`, `domaine {nom, enregistrement, cible, origine,
verifie_le, verification, actif_le}`, `agents [{id, hote, projet, sait, connait, ordre}]`, `marque`, `mes_passkeys_ici`.
`GET /v1/hote` (sans session) : `{principal, domaine, rp_id, espace?, marque?}`. `GET /v1/tls/autorise?domain=…` (sans
session) : 200 pour un domaine vérifié d'un espace existant, 404 sinon (pour un proxy qui émet ses certificats à la
demande). Essais : `tests/test_domaine.py` (faux serveur DNS local `outils/faux_dns.py`, jamais un DNS public).

### 43.4 Marque

`PUT /v1/marque {nom?, couleur?}` (nom 1 à 40 caractères ; couleur `#RRGGBB` de contraste ≥ 4,5 sur le fond sombre
`#08090A`, sinon 422 `couleur_illisible`) ; `PUT /v1/marque/logo` (corps brut, `Content-Type` `image/png` ou
`image/svg+xml`, 100 Kio au plus : 413 ; autre type : 415). PNG : signature et dimensions (≤ 1024 × 1024) contrôlées.
SVG : DOCTYPE, entités et feuilles externes refusés (422) ; racine `<svg>` exigée ; puis **assaini par liste blanche**
(éléments de dessin seulement ; attributs de présentation ; tout `on*`, `href`, attribut d'un autre espace de noms,
`url(` vers autre chose qu'une ancre locale, `javascript:`, `expression(`, `@import` retirés) ; la réponse dit ce qui
a été retiré (`retires`). `GET /v1/marque` (marque du domaine de la requête, sinon de l'espace de la session) ;
`GET /v1/marque/logo` : `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`,
`X-Content-Type-Options: nosniff`. `DELETE /v1/marque/logo`, `DELETE /v1/marque` : permis dans toutes les formules.
Journal `marque.modifiee`, `marque.logo {type, octets, sha256, retires}`, `marque.logo_retire`, `marque.retiree`.

La console remplace `--bleu`, `--bleu-t` (la couleur) et `--bleu-b` (assombrie jusqu'à un contraste ≥ 4,5 avec un texte
blanc), et les trois en thème de jour (`console/lib/marque.ts`, mêmes formules) ; nom et logo à la place du signe de
Kantama ; « propulsé par Kantama » sous la navigation et sur la connexion du domaine (D158).

### 43.5 Formule, résiliation

| Situation | Domaine | Marque |
|---|---|---|
| Entreprise | ajout, vérification, activation, retrait | changements |
| Solo ou Équipe sans domaine ni marque | 402 `{code: "limite_formule", ressource: "domaine"}` | 402 |
| retour à une formule inférieure | **gardé et figé** : servi, connexion, signature, ordres, arrivée d'un appareil, `diffusion` ; seul le retrait est permis ; pas de nouveau domaine (402) | **gardée et figée** ; retrait permis, changements 402 |
| résilié (§42.4) | servi en lecture seule | inchangée |
| supprimé (J+30) | effacé avec l'espace, hôte inconnu (421) | effacée |

### 43.6 Ce que fait l'exploitant (certificat, acheminement)

Le central ne fabrique ni ne demande aucun certificat. Pour un vrai domaine : le client pose le CNAME vers
`KANTAMA_DOMAINE_CIBLE` ; l'exploitant sert ce nom en HTTPS **en conservant l'en-tête `Host`** jusqu'à la console :
soit Cloudflare for SaaS (nom personnalisé ajouté à la zone de `KANTAMA_DOMAINE_CIBLE`, certificat émis par
Cloudflare), soit un proxy qui émet ses certificats à la demande en interrogeant `GET /v1/tls/autorise` (Caddy
`on_demand_tls`). Sans cela, le domaine est vérifié et activé mais injoignable : rien d'autre ne casse.

## 44. Authentification unique, OIDC (lot F)

Décisions : D164 à D175 (provisoires). Droit `sso` de la formule (§36) : Entreprise. Code : `serveur/kantama_central/sso.py`
(client OIDC), `routes_sso.py` (routes) ; console : écran `/authentification-unique`, bouton de `/connexion`.

### 44.1 Entrer, jamais signer

Le SSO sert à **entrer** dans la console : identité, appartenance à l'espace, cycle de vie des membres. Il ne remplace
**jamais** la passkey (D165) :

| Ce qu'on a | Ce qu'on peut faire |
|---|---|
| session ouverte par le fournisseur (`sessions.passkey_id = "sso:<espace>"`) | lire, préparer selon son rôle, créer une passkey ; **aucune** signature d'ordre (l'approbation exige une assertion d'une passkey du membre), **aucune** confirmation forte (§25, `confirmations.verifier`), pas de notification push, pas d'arrivée sur un domaine sans confirmation par passkey |
| passkey créée depuis une session SSO (`passkeys.en_attente_le`) | **rien** tant qu'elle n'est pas approuvée : ni connexion, ni confirmation, ni signature (403 `passkey_en_attente`), ni diffusion (`core.trust.add` jamais préparé, 409), ni remise initiale à un agent (§2) |
| passkey approuvée | comme avant le lot F |

L'agent ne change pas : il ne connaît que des passkeys, ajoutées par `core.trust.add` signé par deux appareils qu'il
connaît (§25, §38). Un compte SSO compromis ne fait donc ni signer un ordre, ni entrer une passkey dans la confiance
d'un agent : il faudrait encore l'approbation d'un gestionnaire (code comparé, passkey), puis deux signatures.

### 44.2 Configuration (gestionnaire, Entreprise)

| Requête | Effet |
|---|---|
| `GET /v1/sso` | `droit`, `fige`, `gestionnaire`, `chiffrement` (clé réglée), `redirect_uris` (console principale, domaine activé du lot E), `fournisseur {nom, emetteur, client_id, secret_defini, domaines, actif, obligatoire, provisionnement, session_duree_s, test, test_valide}`, `membres_sans_passkey` ; **jamais** le secret |
| `PUT /v1/sso {nom, emetteur, client_id, client_secret?, domaines[], provisionnement, obligatoire, actif, session_duree_s, confirmation}` | confirmation forte (but `sso.configuration`, cible = l'espace) ; corps lu à la main, `client_secret` retiré **avant** toute validation (une erreur 422 ne le renvoie jamais) ; absent : inchangé, `""` : retiré ; découverte (44.3) ; secret chiffré AES-256-GCM (`KANTAMA_SSO_CLE`, données associées = l'espace ; sans clé : 503) ; émetteur, client ou secret changés → nouvelle `empreinte`, test effacé, `actif` refusé (409 `test_requis`) jusqu'à un nouveau test réussi ; `obligatoire` sans `actif` : 409 ; hors Entreprise : 402 `{ressource: "sso"}` |
| `POST /v1/sso/test` | renvoie `{url}` chez le fournisseur (mode « test », 44.3) ; au retour, aucune session : `test {ok, at, raison, email, sub, domaine_ok}` gardé avec l'empreinte testée |
| `DELETE /v1/sso {confirmation}` | permis dans toutes les formules : sessions SSO fermées, identités rattachées oubliées, fournisseur effacé |

Journal : `sso.configure {nom, emetteur, client_id, domaines, actif, obligatoire, provisionnement, session_duree_s, secret: "défini"|"inchangé"|"retiré", identite_changee, sessions_fermees}`, `sso.teste {ok, raison, email}`, `sso.retire`.

### 44.3 Flux (authorization code + PKCE)

| Étape | Requête | Ce que fait le central |
|---|---|---|
| découverte | à l'enregistrement, puis relue au plus une fois par heure | `GET <émetteur>/.well-known/openid-configuration` ; `issuer` annoncé **exactement** égal à l'émetteur saisi ; `authorization_endpoint`, `token_endpoint`, `jwks_uri` présents ; `code` proposé ; RS256 ou ES256 ; PKCE S256 si annoncé ; https obligatoire, adresses privées refusées (sauf `KANTAMA_SSO_RESEAU_PRIVE`), pas de redirection suivie |
| 1 | `GET /v1/sso/espace/{slug}` (sans session) | `{sso, nom, obligatoire, desactive_formule}` (sur le domaine d'un client : son espace seulement) |
| 2 | `GET /v1/sso/debut?espace=…&suite=/…` (sans session) | tentative à usage unique (`defis`, but `sso`, 10 min, `KANTAMA_SSO_TENTATIVE_DUREE_S`) : `state` (128 bits), `nonce`, vérificateur PKCE, hôte, empreinte, `redirect_uri` ; témoin `kantama_sso` (HttpOnly, `SameSite=Lax`, chemin `/v1/sso`, son SHA-256 dans la tentative) ; 302 vers `authorization_endpoint` (`response_type=code`, `scope=openid email profile`, `code_challenge_method=S256`) ; tentatives échues purgées |
| 3 | `GET /v1/sso/retour?state&code[&iss][&error]` | tentative consommée (même en cas d'échec) ; refus si échue, si le témoin ne correspond pas (autre navigateur), si l'hôte diffère, si `iss` (RFC 9207) n'est pas l'émetteur, si l'empreinte a changé ; `error=access_denied` → « compte suspendu, accès retiré ou connexion annulée » ; échange du code (`client_secret_basic` encodé RFC 6749 §2.3.1, sinon `client_secret_post`, sinon client public) ; validation (44.4) ; membre (44.5) ; session ouverte (`sso:<espace>`, durée de l'espace) ; page de **même origine** qui navigue vers `suite` (le témoin `SameSite=Strict` de la session accompagne alors la requête) |

Refus : page HTML minimale (403), journal `sso.refuse {raison, mode, email?}` ; succès : `sso.connexion {membre, email, etat, jusqua}`.

### 44.4 Validation du jeton d'identité

| Contrôle | Refus |
|---|---|
| `alg` ∈ {RS256, ES256} | `none`, HS256 (confusion de clé) et tout autre : refusés avant toute vérification |
| clé : `kid` dans le JWKS (type, courbe P-256, `use`/`alg` cohérents) ; `kid` inconnu → JWKS relu une fois (rotation ; au plus tous les `KANTAMA_SSO_JWKS_MIN_S`) | clé retirée ou inconnue : refus |
| signature (PyJWT + `cryptography`) | altérée : refus |
| `iss` = émetteur ; `aud` contient `client_id` ; plusieurs audiences → `azp` = `client_id` | sinon refus |
| `exp`, `iat` (tolérance `KANTAMA_SSO_TOLERANCE_S`, 60 s) ; `iat` pas antérieur au début de la tentative | expiré, émis dans le futur ou avant la connexion : refus |
| `nonce` = celui de la tentative (comparaison en temps constant) | absent ou d'une autre connexion (rejeu) : refus |
| `sub` présent ; `email` présent, `email_verified` ≠ `false`, domaine autorisé | sinon refus |

### 44.5 Membres : rattachement et provisionnement juste à temps

1. Identité rattachée (`utilisateurs.sso_emetteur`, `sso_sub`, index unique) → ce membre (dans cet espace seulement).
2. Sinon, adresse e-mail d'un membre de **cet** espace, non retiré et pas encore rattaché → rattachée (`sso.rattache`).
3. Sinon, si `provisionnement` (et la formule) : nouveau membre `en_attente` (§37), rôle par défaut **lecteur** partout,
   code d'approbation à 6 chiffres, limite de formule vérifiée ; journal `membre.rejoint {via: "sso"}`. Une session SSO
   d'un membre en attente peut lire `/v1/moi` et créer sa passkey (`/v1/passkeys/options`, `/v1/passkeys/verifier`) ;
   l'approbation du membre (§37) approuve aussi ses passkeys en attente.
4. Sinon : « demandez une invitation ».

Retrait d'un membre (§37) : identité SSO oubliée avec le reste.

### 44.6 Passkey en attente

`POST /v1/passkeys/{id}/verifier` depuis une session SSO : `en_attente_le`, `code_approbation` (6 chiffres, montré au
membre dans Appareils et au gestionnaire dans Membres). `POST /v1/passkeys/{id}/approbation {confirmation}` (but
`passkey.approbation`, cible = la passkey) : par le membre lui-même avec une **autre** de ses passkeys approuvées, ou par
un gestionnaire avec la sienne après comparaison du code ; journal `passkey.approuvee`. Ensuite seulement, la diffusion
(`/v1/membres/{id}/diffusion`, `/v1/passkeys/{id}/diffusion`) prépare `core.trust.add`.

### 44.7 SSO obligatoire, codes de secours, application mobile

`obligatoire` (exige `actif`) : `POST /v1/session/verifier` refuse un membre (403 `sso_obligatoire`, compteur de la passkey
avancé quand même), et `POST /v1/liaisons/telephone/verifier` aussi (lier un téléphone ouvrirait une session par passkey seule ;
D167 révisée le 2026-11-17), de même que l'arrivée sur le domaine d'un client (`/v1/domaine/arrivee`, `…/options`,
`…/verifier` : elle ouvre aussi une session par passkey seule) ; le **propriétaire** garde sa passkey. À l'activation, les sessions ouvertes par passkey seule des
membres (sauf celle qui active) sont fermées, ainsi que les sessions ouvertes par code de secours des membres qui ne sont
pas gestionnaires (révision du 2026-11-17). Codes de secours (§26) : acceptés pour le propriétaire et les
gestionnaires (fournisseur en panne : l'espace ne se verrouille pas), refusés aux autres membres (un compte suspendu chez
le fournisseur ne contourne pas la suspension). L'app mobile ouvre ses sessions par passkey : un membre ne s'y connecte
plus tant que l'option est active (D167).

### 44.8 Session, suspension, revalidation

Durée d'une session SSO : réglée par l'espace, 15 min à 24 h (`session_duree_s`, défaut `KANTAMA_SSO_SESSION_DUREE_S`, 8 h) ;
ensuite, retour chez le fournisseur. Un compte suspendu chez le fournisseur est refusé à la reconnexion suivante. Aucun
jeton d'accès ni de rafraîchissement n'est gardé. Couper un accès tout de suite : retirer le membre (§37).

### 44.9 Formule

| Situation | Effet |
|---|---|
| Entreprise | tout ce qui précède |
| Solo ou Équipe sans fournisseur | `PUT`, `test` : 402 ; écran en lecture |
| retour à une formule inférieure | SSO **désactivé** : plus de connexion par le fournisseur pour qui a une passkey approuvée, plus de provisionnement, « obligatoire » ignoré (passkey seule acceptée) ; **pont** pour un membre sans passkey approuvée (il entre pour en créer une) ; `/v1/moi.sso.desactive_formule`, bandeau ; configuration figée (`fige`), `DELETE` permis |
| résilié (§42.4) | lecture seule ; plus de provisionnement |

### 44.10 Domaine du client (lot E)

`redirect_uri` = `<console principale>/v1/sso/retour` ou `<KANTAMA_DOMAINE_ORIGINE_MODELE>/v1/sso/retour` selon l'hôte de
la requête (les deux sont à déclarer chez le fournisseur). La tentative est liée à l'hôte ; la session à son domaine
(`sessions.hote`, témoin sans `Domain`, §43.2).

### 44.11 Réglages

`KANTAMA_SSO_CLE` (32 octets base64url), `KANTAMA_SSO_TENTATIVE_DUREE_S` (600), `KANTAMA_SSO_SESSION_DUREE_S` (28 800),
`KANTAMA_SSO_DELAI_S` (10), `KANTAMA_SSO_TOLERANCE_S` (60), `KANTAMA_SSO_JWKS_MIN_S` (10), `KANTAMA_SSO_RESEAU_PRIVE`
(false), `KANTAMA_SSO_HTTP_LOCAL` (essais : `http://` sur la boucle locale). Migration `b3e8c1d5f7a2`.

### 44.12 Ni SAML ni SCIM à ce lot

**SAML 2.0** : il faudrait une bibliothèque de signatures XML (`xmlsec`/`signxml` avec `lxml`, absentes du central) et
la défense contre l'enveloppement de signature, le contrôle de `Destination`, `InResponseTo`, `NotOnOrAfter`,
`Audience`, des métadonnées du fournisseur (certificat épinglé) et de l'horloge ; une vérification XML faite à la main
n'est pas raisonnable. Okta, Entra ID, Google Workspace et Keycloak parlent tous OIDC. **SCIM 2.0** apporterait la
création, la suspension et le retrait des membres **poussés** par le fournisseur (`/scim/v2/Users`, jeton porteur par
espace) : un départ couperait l'accès tout de suite, sans attendre la fin de la session ; il préparerait aussi
`core.member.remove` pour les agents (à signer, comme un retrait §37).

Essais : `tests/test_sso.py` contre un **faux fournisseur OIDC local** (`serveur/outils/faux_oidc.py`, clés RS256 et
ES256 générées à la volée, attaques : signature, `aud`, `iss`, nonce rejoué, sans nonce, expiré, futur, `alg: none`,
HS256, clé inconnue, clé retirée par rotation, plusieurs audiences, e-mail non vérifié, émetteur de découverte
différent) ; navigateur : `console/outils/sso_navigateur.mjs`.

## 45. Agent hors ligne : ordres signés en différé, transport par fichier (lot G)

Décisions : D176 à D187 (provisoires). Droit `hors_ligne` de la formule (§36) : Entreprise. Format de l'ordre :
`protocole-ordres-signes.md` (« Ordre en différé »).

### 45.1 Validité signée

Un ordre ordinaire vit **5 minutes**. Un ordre **en différé** porte `"deferred": true` dans ses octets signés et vit
jusqu'à **72 h** (`ordre.DureeDiffereMax`, inscrit dans l'agent). L'agent l'applique : il refuse l'ordre à
`expires_at`, quel que soit le transport. Le central propose une validité sous le plafond de l'espace :

| Requête | Qui | Effet | Journal |
|---|---|---|---|
| `POST /v1/ordres/preparation {…, differe_s}` | préparateur | ordre préparé en différé (1 h ≤ `differe_s` ≤ plafond de l'espace) ; **402** `{ressource: "hors_ligne"}` hors Entreprise ; **422** `non_differable` (gouvernance, état du projet, `core.secrets.apply`, action `irreversible` d'après la déclaration de l'agent) ou `duree_differe` ; **409** `agent_a_mettre_a_jour` si l'agent n'annonce pas `deferred_max` | `ordre.prepare {differe_s}` |
| `POST /v1/ordres/{id}/differe {duree_s \| null}` | préparateur | brouillon **sans signature** refait en différé (ou ordinaire) : nouvel `issued_at`, même identifiant ; mêmes refus ; 409 après une signature | `ordre.differe` |
| `GET` / `PUT /v1/espace/hors-ligne {max_s}` | session / gestionnaire | `{droit, plafond_s, max_s, choix_s, min_s}` ; réglage de 1 h à 72 h (402 hors Entreprise) ; un ordre déjà préparé garde la validité qu'il porte | `espace.hors_ligne` |

`_vue_ordre` porte `differe {duree_s, expire_le}` (lu dans les octets), `telechargeable`, `hors_ligne {applique_le,
remonte_le, accepte, refus}` ; `GET /v1/formule` porte `hors_ligne` (même vue que `GET /v1/espace/hors-ligne`).
L'inventaire de l'agent porte `deferred_max` (secondes) depuis le lot G.

### 45.2 Fichier `.kantama-ordre`

`GET /v1/ordres/{id}/fichier` (session ; ordre `waiting` ou `sent`, encore valable, sans reçu, en différé ou
`core.space.close` ; 409 sinon), `Content-Disposition: attachment`, `Cache-Control: no-store` ; journal
`ordre.telecharge {ordre, action, projet, agent, par}`.

```json
{"format": "kantama/ordre-hors-ligne/v1", "envelope": {"order": "…", "approvals": [{credential_id, authenticator_data,
 client_data_json, signature}]}, "order_id": "…", "agent": "<empreinte>", "project": "…", "env": "…", "action": "…",
 "expires_at": 1794…, "exported_at": 1794…}
```

Seule `envelope` compte pour l'agent ; les autres champs ne servent qu'à l'exploitant (décodage strict du fichier).

### 45.3 `kantama agent appliquer FICHIER --manifeste kantama.yaml [--dossier D] [--recu CHEMIN]`

Monte l'agent comme `connecter` (identité, liste de confiance, politique épinglée, domaines, espace, projet, manifeste,
exécuteur), sans connexion ni boucle, puis :

1. vérifie l'enveloppe **avec le même code** que la connexion (`Traiter`) : signatures et liste de confiance, rôles par
   environnement et membres distincts (lot B), espace résilié (lot D, `espace.json` relu sur le disque), domaines
   personnalisés (lot E), paramètres et gardes, expiration signée ; par fichier, **seuls** les ordres en différé et
   `core.space.close` s'appliquent ; pas de règle « émis après le démarrage » : l'anti-rejeu est le registre écrit ;
2. inscrit l'ordre au registre `ordres-vus/` (création exclusive, partagée avec la connexion qui tourne peut-être en même
   temps) : un ordre déjà vu, par fichier ou par la connexion, est refusé (« ordre déjà exécuté (appliqué hors ligne, par
   fichier, le …) ») ;
3. exécute l'ordre accepté (même exécuteur), attend la fin ;
4. écrit le **rapport signé** `kantama/recu-hors-ligne/v1` dans `FICHIER.recu.json` (ou `--recu`) et dans la boîte
   `hors-ligne/<ordre>.json` du dossier d'état :

```json
{"format": "kantama/recu-hors-ligne/v1", "order_id": "…", "receipt": "<octets du reçu>", "receipt_signature": "…",
 "result": "<octets du résultat>", "result_signature": "…", "lines": [{seq, at, step, line}]}
```

Reçu et résultat sont ceux du §3 et du §6, signés sous les mêmes domaines (`kantama/recu/v1`, `kantama/resultat/v1`),
avec `"via": "file"` dans leurs octets. Code de sortie non nul si l'ordre est refusé ou en échec.

### 45.4 Remontée à la reconnexion

À chaque connexion, **avant l'inventaire**, puis à chaque battement, la connexion envoie chaque rapport de la boîte
(`{type: "offline", report}`). Le central (`hors_ligne.rapport`) :

- vérifie la signature Ed25519 du reçu avec la clé de l'agent ; mauvaise : `recu.signature_invalide`, rien d'inscrit,
  **pas d'accusé** ;
- exige un ordre de cet agent, le même SHA-256 d'octets, l'empreinte de l'agent et `via: "file"` ; sinon :
  `recu.incoherent`, écarté (accusé) ;
- reçu `accepted`, première fois : `ordres.hors_ligne {recu, applique_le, remonte_le}`, `ordres.recu` (avec `via:
  "fichier"`), statut `accepted`, déroulé gardé, journal `ordre.recu_agent {status, recu_sha256, via: "fichier",
  applique_le}` ; puis le résultat, vérifié comme au §6 : `ordre.execute {…, via: "fichier", execute_le}` ;
- reçu `refused` (par exemple un second passage du fichier) ou ordre déjà appliqué par fichier : journal seulement,
  l'issue de l'ordre ne change pas ;
- déjà inscrit (même empreinte de reçu) : rien de plus ;
- répond `{type: "offline_ack", order_id, receipt_sha256}` ; l'agent efface ce rapport-là.

Le journal chaîné ne s'écrit qu'en avant : l'événement est inscrit à la remontée, la **vraie date** est celle signée par
l'agent (`applique_le` = `at` du reçu, `execute_le` = `finished_at` du résultat), affichée par l'Activité (« Appliqué
hors ligne · … »). L'export de l'Activité (§42.3) porte ces reçus ; le vérificateur hors ligne les vérifie comme les autres.

### 45.5 Une seule exécution

Le central garde l'ordre `waiting` tant qu'il n'a pas de reçu : à la reconnexion, il le transmet (§3, rattrapage).
L'agent, qui l'a déjà appliqué par fichier, le refuse (registre écrit) ; le central inscrit ce refus **sans** effacer
l'issue de l'application hors ligne (`_recu` : un ordre qui a `hors_ligne.recu` garde son statut et son reçu). Dans
l'autre sens (reçu par la connexion, puis le fichier), `appliquer` refuse et son rapport de refus est inscrit sans rien
changer. Essais : Go `TestDiffereRejeuFichierEtConnexion` (deux processus, redémarrage, les deux sens),
`TestRapportHorsLigneRemonteEtAccuse` ; central `test_rapport_hors_ligne_dans_l_activite`.

### 45.6 Pendant la coupure

Rien ne change pour ce qui ne demande pas d'ordre : sondes, certificats, mesures, sauvegardes planifiées et retrait des
prévisualisations échues continuent. Ce qui doit remonter attend dans la file d'envoi de l'agent et part à la
reconnexion. Depuis le lot H (§46), cette file est **écrite sur le disque** : résultats et avis signés, historique des
sondes de la coupure, même si l'agent redémarre avant de retrouver le central (D186 levée par D188 à D191).

### 45.7 Formule, résiliation

Hors Entreprise : préparation en différé, passage en différé et réglage de l'espace refusés (402). Un retour à une
formule inférieure ne bloque **aucun** ordre déjà préparé ou signé en différé (signature, téléchargement, application
jusqu'à son expiration signée ; D108). À la résiliation, les ordres non remis sont abandonnés (§42.4) ; un fichier déjà
téléchargé reste applicable par un agent coupé du central jusqu'à ce qu'il reçoive `core.space.close` (par la
connexion, ou par fichier : la fermeture se télécharge aussi), au plus jusqu'à son expiration (D185).

**Compatibilité** : un agent antérieur au lot G refuse tout ordre qui porte `deferred` (reçu « ordre mal formé ») et
n'a pas `appliquer` ; le central ne lui prépare pas d'ordre en différé (409). Rien ne change pour les ordres ordinaires.

## 46. Fiabilité et accès : file d'envoi persistante, SCIM 2.0, SMS d'alerte (lot H)

Décisions : D188 à D205 (provisoires). Droits de la formule (§36) : `alertes_sms` (Équipe, Entreprise), `scim`
(Entreprise) ; la file d'envoi n'a pas de droit (toutes les formules). Feuille de route : `feuille-de-route-controle.md`.
Code : agent `internal/central/boite.go` ; central `ws.py` (file), `scim.py`, `sms.py`, `alertes_sms.py` ; console
`/provisionnement`, `/alertes/notifications`, colonne « File d'envoi » de `/agents`. Migration `a4f7c2e9d1b8`.

### 46.1 File d'envoi de l'agent, écrite sur le disque

Ce que l'agent remet au central hors réponse immédiate passe par sa file d'envoi. Depuis le lot H, `kantama agent
connecter` l'écrit dans `<dossier d'état>/file-envoi/` (`appliquer` garde la sienne en mémoire : son rapport a sa boîte
`hors-ligne/`, §45.4).

| Élément | Classe | Écrit | Quand la file est pleine |
|---|---|---|---|
| `result` (§6), `notice` (§9, §11) | signé | oui, **synchronisé** (`fsync`) avant le renommage | **jamais écarté** |
| `metrics`, `certificates` | mesure | oui | un seul de chaque : le plus récent remplace celui qui n'est pas encore parti |
| `probes` | sondes | oui ; **historique** de la coupure gardé (au plus 2 880 relevés) | les plus anciens d'abord |
| `execution` (déroulé) | déroulé | oui | les plus anciennes lignes d'abord |
| `inventory`, `logs` | transitoire | non (mémoire ; refait à la reconnexion) | — |

- Un fichier par élément, `%020d.json` = `{"format": "kantama/file-envoi/v1", "epoch", "n", "posted_at", "message"}`,
  écrit dans `….tmp` puis renommé (un `.tmp` trouvé au démarrage n'a jamais été promis : effacé) ; un fichier illisible
  est mis de côté (`.illisible`), jamais envoyé.
- Bornes (non signés) : 5 000 éléments, 32 Mio ; ordre d'éviction : déroulé, puis sondes, puis mesures ; un élément
  déjà écrit sur la connexion et en attente d'accusé n'est jamais écarté. Ce qui est signé dépasse les bornes s'il le
  faut. Disque en erreur : l'élément reste en mémoire, l'erreur est annoncée (`error`).
- **Numéro** : `epoch` (8 octets hexadécimaux tirés au hasard quand la file démarre **vide**) et `n` (rang croissant,
  repris au plus grand rang relu). L'élément part avec `"queue": {"e": epoch, "n": n}` en plus de ses champs.
- Le reçu d'un ordre (§3) **n'entre pas** dans la file : il part sur la connexion avant toute exécution ; si son envoi
  échoue, l'ordre n'est pas exécuté (rien à perdre).

### 46.2 Accusés et idempotence

| Message | Sens | Effet |
|---|---|---|
| `{"type": "ready", "heartbeat": 15, "queue": 1}` | central → agent | ce central accuse réception (absent : central d'avant le lot H) |
| élément `{…, "queue": {"e", "n"}}` | agent → central | traité, puis accusé ; déjà traité (même `e`, `n` ≤ `agents.file_dernier`) : seulement accusé |
| `{"type": "queue_ack", "e", "n"}` | central → agent | l'agent efface du disque les éléments de l'époque `e` de rang ≤ `n` déjà envoyés |
| `{"type": "heartbeat", "at", "queue": {persistent, pending, signed, bytes, oldest, dropped, error?}}` | agent → central | `agents.file_etat` (+ `at`), vue `GET /v1/agents/{id}` → `file` |

- À chaque connexion, tout ce qui n'a pas été accusé repart **dans l'ordre**, avec le même numéro.
- Central : `agents.file_epoque`, `agents.file_dernier` notés après le traitement ; une autre époque remet le compte à
  zéro. Filets en plus du numéro : un résultat dont le SHA-256 est déjà celui de l'ordre est ignoré ; une ligne
  `(ordre, seq)` déjà reçue aussi ; un avis dont l'empreinte (`avis_sha256`) est déjà au journal aussi.
- Élément qui fait échouer son traitement : pas d'accusé, connexion fermée (1011) ; au 3ᵉ échec il est accusé et
  écarté, journal `agent.file_ecarte {agent, type, rang}` (une file ne reste jamais bloquée en silence).
- Compatibilité : central ancien (pas de `queue` dans `ready`) → l'agent efface à l'écriture, sans numéro (comme
  avant) ; agent ancien (éléments sans `queue`) → traités comme avant, sans accusé.

### 46.3 Historique des sondes d'une coupure

Un message `probes` **numéroté** dont tous les relevés datent de plus de `max(120 s, 3 × interval)` est un relevé de
coupure : il s'inscrit dans l'historique (`sondes.recentes`, points d'« Observer », agrégats horaires et journaliers)
à sa **vraie date** (8 jours au plus, rien dans le futur), sans changer l'état courant de la sonde ni évaluer les
règles : une panne finie n'ouvre pas d'alerte, ne notifie personne, ne part pas par SMS. Une sonde jamais vue en
direct n'est pas créée par un relevé passé.

### 46.4 SCIM 2.0 (Entreprise)

Base : `<console>/v1/scim/v2` (relayée par la console comme tout `/v1` ; sur le domaine d'un client, son adresse).
Authentification : `Authorization: Bearer kscim_…` — jeton par espace, un seul actif, gardé haché (SHA-256), ses 12
premiers caractères affichés. Réponses `application/scim+json`, `Cache-Control: no-store` ; erreurs
`{"schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"], "status", "detail", "scimType"?}`.

| Requête | Effet |
|---|---|
| `GET /ServiceProviderConfig`, `/ResourceTypes`, `/Schemas` | patch oui ; filtre oui (100 par page) ; bulk, tri, etag, mot de passe : non |
| `GET /Users?filter=&startIndex=&count=` | membres non retirés (propriétaire compris), par date d'arrivée ; filtre `attr eq "valeur"` sur `userName` (insensible à la casse), `emails.value`, `externalId`, `id`, `displayName` ; autre filtre → 400 `invalidFilter` |
| `POST /Users` | membre `en_attente`, `role_espace = membre`, lecteur partout, code d'approbation (§37), `scim_le`, `externalId` ; e-mail = `userName` ou `emails` (primaire) ; adresse déjà prise → 409 `uniqueness` ; `active: false` → créé suspendu ; journal `membre.rejoint {via: "scim"}` |
| `GET /Users/{id}` | `{id, externalId?, userName, name.formatted, displayName, emails, active, meta}` ; inconnu ou d'un autre espace → 404 |
| `PUT /Users/{id}` | attributs appliqués (nom, adresse, `externalId`, `active`) |
| `PATCH /Users/{id}` | `PatchOp` ; `op` sans casse (`replace`, `Replace`, `add`) ; avec `path` (`active`, `userName`, `displayName`, `name.*`, `externalId`, `emails[…].value`) ou sans (objet de valeurs, style Okta) ; `"False"`/`"True"` en texte acceptés (Entra ID) ; attribut inconnu ignoré |
| `DELETE /Users/{id}` | retrait (§37 : passkeys, sessions, rôles effacés, adresse libérée) → 204 |
| `/Groups` | `GET` : liste vide ; le reste : 501 (les rôles par environnement restent dans la console) |

**Désactivation** (`active: false`) — `etat = "suspendu"`, `suspendu_le` : sessions effacées (`courant` refuse aussi
tout `suspendu_le`, `ouvrir` refuse d'en créer : 403 `membre_suspendu`), flux `/v1/flux` arrêté au plus 2 s après
(`event: fin`), jetons d'assistants révoqués (`revoque_par = "scim"`), jetons push oubliés, signatures retirées des
brouillons ; connexion SSO refusée. Ses passkeys restent au central (réversible) mais n'ouvrent rien. Puis, pour chaque
agent approuvé dont l'inventaire `trust` annonce le membre : `core.member.remove {member}` **préparé** (préparateur
`scim`, affiché « fournisseur d'identité (SCIM) »), jamais transmis sans signature ; alerte `depart:<membre>`, règle
`depart`, gravité `alerte`, « Départ à signer : <nom> », `donnees {membre, ordres, agents}`, **résolue** par la boucle du
central quand plus aucun agent n'annonce le membre. `POST /v1/scim/departs/{membre}` (gestionnaire) prépare de nouveau
(ordre échu). Journal `membre.suspendu {membre, via, sessions, jetons_assistants, ordres}`.

**Réactivation** (`active: true`) : `etat = "en_attente"`, nouveau code ; un gestionnaire approuve (§37), ce qui prépare
de nouveau `core.trust.add` / `core.member.set`. Journal `membre.reactive`.

**Propriétaire** : jamais désactivé, supprimé, renommé ni réadressé par SCIM (403 `mutability`).

**Console** (gestionnaire) : `GET /v1/scim` `{droit, formule, fige, gestionnaire, adresse, jeton {debut, cree_le,
cree_par, utilise_le}, appels [50 derniers : at, methode, chemin, statut, resume], membres {tenus, suspendus,
en_attente}}` ; `POST /v1/scim/jeton {confirmation}` (but `scim.jeton`, cible = l'espace ; remplace l'ancien ; 402 hors
Entreprise) → `jeton_clair` une seule fois ; `DELETE /v1/scim/jeton` (toutes formules). Journal `scim.jeton_cree`,
`scim.jeton_revoque`. Appels gardés : `KANTAMA_SCIM_APPELS_GARDES` (200), sans jeton ni corps.

**Formule** : hors Entreprise, création et réactivation → 403 ; désactivation et suppression **toujours** appliquées
(couper un accès ne dépend pas de la formule) ; écran figé (`fige`).

**Réactivation par la console** (D197, révisée le 2026-11-17 : une désactivation doit toujours pouvoir s'annuler) :
`POST /v1/membres/{id}/reactivation {confirmation}` (gestionnaire, but `membre.reactivation`, cible = le membre), permise
quand SCIM ne tient plus les membres (formule sans SCIM, ou plus de jeton) ; 409 `scim_en_vigueur` sinon (le fournisseur
fait foi : réactiver chez lui) ; 409 si le membre n'est pas désactivé. Même effet qu'un `active: true` : `etat =
"en_attente"`, nouveau code, approbation par un gestionnaire (§37). `GET /v1/membres` dit `reactivable` par membre.
Journal `membre.reactive {via: "console", par}`.

**Garantie inchangée** : le central ne retire jamais seul une passkey de la confiance d'un agent ; SCIM coupe la
console, les agents changent par ordre signé (§38).

### 46.5 SMS d'alerte

Fournisseur générique (`sms.Fournisseur` : `envoyer(numero, texte)`, `code(numero)`), **Nimba** d'abord
(`KANTAMA_SMS_FOURNISSEUR=nimba`) : `POST /v1/messages {sender_name, to: ["224…"], message}`, `POST /v1/verifications
{to, sender_name, code_length: 6, message}` → `{verificationid, code}` (route des codes de Nimba ; le code renvoyé est
gardé haché et vérifié par le central), authentification Basic `service_id:secret`. Sans `KANTAMA_NIMBA_SERVICE_ID`,
`KANTAMA_NIMBA_SECRET` et `KANTAMA_NIMBA_EXPEDITEUR` (11 caractères au plus, lettres, chiffres, espace) : indisponible
(`sms_disponible: false`, 503 `sms_indisponible`), rien ne part. `KANTAMA_NIMBA_URL` : essais (faux Nimba local).

| Requête (session du membre) | Effet |
|---|---|
| `GET /v1/moi/alertes` | `{push, sms, telephone {numero, verifie_le}?, sms_disponible, droit, formule, telephones_push, environnements, limites, envois [10 derniers : at, genre, statut, numero tronqué, detail]}` |
| `PUT /v1/moi/alertes {push?, sms?}` | `sms: true` : 402 hors formule, 503 indisponible, 409 sans numéro vérifié ; journal `membre.alertes` |
| `POST /v1/moi/telephone {numero}` | E.164 (`+…`, `00…` accepté) sinon 422 ; 402, 503 ; débit des codes (429) ; code envoyé → `{defi_id, numero tronqué, expire_le}` ; défi `sms` (10 min, SHA-256 de `id:code`) ; journal `membre.telephone_code` |
| `POST /v1/moi/telephone/verifier {defi_id, code}` | 5 essais (422, puis 429 et défi brûlé) ; numéro gardé **seulement maintenant** ; journal `membre.telephone_verifie` |
| `DELETE /v1/moi/telephone` | numéro oublié, `sms: false` |

**Ce qui part** : `webhooks.notifier` → `alertes_sms.plus_tard` pour `alerte.ouverte`, `.aggravee`, `.reveillee` de
gravité **`panne`**, dont `donnees.env` est absent (agent muet) ou dans `KANTAMA_SMS_ENVIRONNEMENTS` (`production`,
`prod`) ; vers chaque membre actif, non suspendu, au numéro vérifié et `sms: true`, d'un espace non résilié dont la
formule a `alertes_sms` ; **une fois par alerte et par membre**. Texte fixe, GSM-7, un segment :
« Kantama : une panne est ouverte dans votre espace. Ouvrez la console pour la voir. » (règle `agent` : « … un agent
ne répond plus. Ouvrez la console pour le voir. »). Code : « Kantama : votre code de vérification est <1234>. Ne le
donnez à personne. » Jamais de nom, de projet, de service, d'adresse ni de lien ; jamais le texte, le code ni le numéro
complet en base ou au journal (`sms_envois.numero` tronqué : `+2246••••••01`).

**Débit** (envois `envoye` comptés) : par membre `KANTAMA_SMS_MEMBRE_HEURE` (3) et `_JOUR` (10) ; par espace
`KANTAMA_SMS_ESPACE_JOUR` (40, codes compris) ; codes : renvoi 60 s, 3 par heure, 6 par jour. Au-delà : ligne
`limite` (et rien ne part) ; journal `sms.alerte {alerte, envoyes, limites, erreurs, fournisseur}`.

**Push** : `alertes.push` (vrai par défaut) filtre les notifications « alerte » et « signalement » du membre ; « Un
ordre attend votre signature » part toujours ; un membre suspendu ne reçoit rien.

**Formule** : `alertes_sms` (Équipe, Entreprise) ; après un retour à Solo, plus de SMS ni de code ; numéro et
préférences gardés.

### 46.6 Réglages

`KANTAMA_SCIM_APPELS_GARDES` (200), `KANTAMA_SCIM_PAGE_MAX` (100), `KANTAMA_SMS_FOURNISSEUR` (nimba), `KANTAMA_NIMBA_URL`
(`https://api.nimbasms.com`), `KANTAMA_NIMBA_SERVICE_ID`, `KANTAMA_NIMBA_SECRET`, `KANTAMA_NIMBA_EXPEDITEUR`,
`KANTAMA_SMS_DELAI_S` (10), `KANTAMA_SMS_CODE_DUREE_S` (600), `KANTAMA_SMS_CODE_ESSAIS` (5), `KANTAMA_SMS_CODE_RENVOI_S`
(60), `KANTAMA_SMS_CODES_HEURE` (3), `KANTAMA_SMS_CODES_JOUR` (6), `KANTAMA_SMS_MEMBRE_HEURE` (3),
`KANTAMA_SMS_MEMBRE_JOUR` (10), `KANTAMA_SMS_ESPACE_JOUR` (40), `KANTAMA_SMS_ENVIRONNEMENTS` (`["production", "prod"]`).

Essais : Go `boite_test.go` (relecture après redémarrage, écriture interrompue, fichier abîmé, priorités, accusés),
`boite_ws_test.go` (coupure, redémarrage, renvoi sous le même numéro, effacement à l'accusé) ; central
`test_file_envoi.py`, `test_scim.py` (faux client Okta et Entra), `test_sms.py` (faux Nimba, `serveur/outils/faux_nimba.py`) ;
navigateur `console/outils/fiabilite_acces_navigateur.mjs`.

## 47. Politiques signées : gel, plages horaires, règles par environnement (lot I)

Décisions : D206 à D222 (provisoires). Droit `politiques` de la formule (§36) : `gel` (Solo), `plages` (Équipe), `completes`
(Entreprise). Feuille de route : `feuille-de-route-controle.md` (I). Code : agent `internal/politique/`, `internal/ordre/ordre.go`
(jugement), `internal/central/execution.go` (écriture avant le reçu) ; central `politiques.py` ; console `/politiques`,
`components/TiroirOrdre.tsx`, `lib/politique.ts`. Migration `b8e3d6a1f5c7`.

### 47.1 Le fichier de l'agent

`<dossier d'état>/politique.json`, écrit par l'agent seul, sur ordre signé (temporaire synchronisé, puis renommé), relu à chaque
ordre par chaque processus :

```json
{"version": 1, "timezone": "Africa/Conakry",
 "freezes": [{"env": "production", "until": 1795000000, "reason": "Campagne Tabaski", "set_at": 1794990000, "set_by_order": "ord_…"}],
 "windows": [{"env": "production", "days": ["mon","tue","wed","thu"], "from": "09:00", "to": "17:00"}],
 "rules": [{"env": "production", "action": "db.restore", "min_signers": 2}, {"env": "production", "action": "preview.wipe", "deny": true}],
 "set_at": 1794…, "set_by_order": "ord_…"}
```

- Absent : politique vide (rien n'est refusé). Illisible (JSON abîmé, champ inconnu, forme invalide) : tout ordre jugé est refusé ;
  gouvernance et gestes de secours passent (D213).
- Un gel par environnement ; `days` parmi `mon`…`sun` ; `from` < `to`, `HH:MM`, `to` jusqu'à `24:00` ; une règle porte **soit**
  `deny: true`, **soit** `min_signers` de 2 à 5, jamais sur la gouvernance, l'état du projet ni un geste de secours.
- `kantama agent politique [--dossier D]` l'affiche sur le serveur.

### 47.2 Ordres

| Action | Paramètres | Niveau | Effet (écrit avant le reçu « accepted ») |
|---|---|---|---|
| `core.freeze.set` | `until` (entier, secondes Unix), `reason` (≤ 120) | single | gel de l'environnement **de l'ordre** jusqu'à `until` (dans l'avenir, ≤ 30 jours, horloge de l'agent) ; un gel en place plus long est gardé |
| `core.freeze.lift` | — | double | gel de l'environnement de l'ordre retiré |
| `core.policy.set` | `policy_sha256` (hex) + pièce jointe | single si elle serre, **double** si elle desserre (D210) | fuseau, plages et règles remplacés ; gels gardés |
| `core.policy.clear` | — | double | plus aucun gel, plage ni règle |

Gouvernance (§38) : signés par le propriétaire ou un membre signataire dans tous les environnements ; jamais en différé, donc jamais
par fichier (§45). La pièce jointe de `core.policy.set` voyage comme un lot de variables (§10.3) : message `order`, champ
`attachment` (base64url des octets exacts) ; l'agent exige `SHA-256(pièce) = policy_sha256`, la décode strictement
(`{version: 1, timezone, windows, rules}`, champ inconnu refusé — dont `emergency`, D214), la contrôle contre son manifeste
(environnements, actions de la liste fermée, fuseau de sa base), puis compare à sa politique : si elle desserre et qu'une seule
passkey a signé, refus « cette politique desserre (…) : deux appareils requis ».

### 47.3 Jugement de chaque ordre (agent)

Dans `ordre.Verificateur.Verifier` (donc dans `Traiter`, pour la connexion comme pour `appliquer`), à l'heure de l'agent :

1. gouvernance et `core.project.*` : jamais jugés ;
2. politique illisible : refus, sauf gestes de secours ;
3. gestes de secours (`core.rollback`, `core.service.restart`, `core.preview.remove`, `core.backup.run`, `core.backup.test`) :
   permis ;
4. gel actif sur l'environnement (`maintenant < until`) : refus « refusé par la politique de l'agent : gel de production jusqu'au
   2026-11-20 18:00 Africa/Conakry (Campagne Tabaski) » ;
5. l'environnement a des plages et `maintenant` (lu dans le fuseau de la politique) n'est dans aucune : refus « … hors des heures
   autorisées en production (lun–jeu 09:00–17:00 Africa/Conakry) » ;
6. règle `deny` : refus « … db.restore est interdite en production » ;
7. règle `min_signers` : membres distincts exigés = max(niveau, `signers`, `min_signers`) ; sinon refus « N membres distincts requis
   par la politique de l'agent pour … ».

Le refus ne part qu'après la vérification des signatures (un reçu « refusé par la politique » ne concerne qu'un ordre authentique),
et l'ordre refusé n'entre pas au registre des ordres vus : un ordre en différé refusé pendant un gel reste applicable après, tant
que sa validité signée court (D215).

### 47.4 Inventaire `policy`

Ajouté à chaque inventaire par un agent du lot I (sa présence dit au central que l'agent applique les politiques) :

```json
"policy": {"version": 1, "sha256": "<SHA-256 de politique.json, vide s'il n'existe pas>", "clock": 1794…, "secours": […], "freeze_max": 2592000,
           "timezone": "Africa/Conakry", "freezes": [{…, "until_local": "2026-11-20 18:00 Africa/Conakry"}], "windows": […], "rules": […],
           "set_at": 1794…, "set_by_order": "ord_…", "open": {"production": [[début, fin], …]}, "open_horizon": [veille, J+14],
           "summary": {"production": "lun–jeu 09:00–17:00"}, "unreadable": true?}
```

`clock` est l'heure de jugement de l'agent ; `open` traduit les plages en intervalles UTC (calculés par l'agent, dans sa base de
fuseaux) de la veille à J+14 : le central juge sans base de fuseaux, avec les bornes de l'agent. Informatif : le central ne peut
rien en changer.

### 47.5 Central

| Requête | Qui | Effet | Journal |
|---|---|---|---|
| `GET /v1/politiques` | session | `{droit, formule, gestionnaire, agents: [{agent, projet, environnements, applique, politique, document, heure_agent, decalage_s, maintenant: {env: verdict}, actions, en_cours}], calendrier, secours, gel_max_s}` | — |
| `POST /v1/politiques/gel {env, jusqua, raison, agents?}` | membre actif | un `core.freeze.set` par agent qui a l'environnement et applique les politiques ; `ignores` : agents anciens ; 422 (fin passée ou > 30 j), 409 aucun agent | `ordre.prepare` |
| `POST /v1/politiques/degel {env, agents?}` | membre actif | un `core.freeze.lift` par agent gelé ; toujours préparable | `ordre.prepare` |
| `POST /v1/politiques/agents/{agent}/comparer {document}` | session | `{desserre, niveau, requis, au_dela, fige}` | — |
| `POST /v1/politiques/agents/{agent}/politique {document}` | membre actif | `core.policy.set` (pièce jointe gardée dans `ordres.piece_jointe`, niveau selon `desserre`) ; 422 mal formée ; 402 au-delà du droit (sauf figée, D219) ; 409 agent à mettre à jour | `ordre.prepare` |
| `POST /v1/politiques/agents/{agent}/effacer` | membre actif | `core.policy.clear` ; toujours préparable | `ordre.prepare` |

- `POST /v1/ordres/preparation` refuse `core.freeze.*` et `core.policy.*` (422 : ils se préparent par l'écran Politiques).
- Vues d'ordre (`GET /v1/ordres`, `/v1/ordres/{id}`, préparation) : `politique {etat: permis|refuse|inconnu|non_protege, raison,
  regle?, jusqua?, min_signers, applique}` ; détail : `politique_jointe {octets, desserre, actuelle}` d'un `core.policy.set`.
  Jamais bloquant (D217). `membres_requis` compte une règle `min_signers`.
- Boucle du central : alerte `gel:<agent>:<env>:<until>`, règle `gel`, « Fin du gel de <env> · <projet> » (D220).

### 47.6 Formule, résiliation

Hors du droit : 402 `{ressource: "politiques", requis}` à la préparation d'une politique qui en a besoin. Une politique déjà chez
l'agent continue de s'appliquer après un retour de formule ; elle se desserre ou s'efface toujours. Après la résiliation (§42),
l'espace est en lecture seule : rien ne se prépare ; la fermeture de l'espace sur l'agent (gouvernance) n'est jamais jugée.

### 47.7 Compatibilité

Un agent d'avant le lot I n'a pas `core.freeze.*` ni `core.policy.*` dans sa liste fermée (il les refuserait) et n'annonce pas
`policy` : le central ne lui prépare rien de tout cela (409) et la console le marque « non protégé · agent à mettre à jour »
(D216). Aucun champ n'est ajouté aux octets signés d'un ordre : les ordres ordinaires ne changent pas ; la pièce jointe est hors de
l'enveloppe, comme celle de `core.secrets.apply`.

Essais : Go `internal/politique/politique_test.go` (veille de week-end, jour du fuseau contre UTC, heure d'été, intervalles UTC
conformes au jugement, desserrer, contrôles, fichier illisible, gel jamais raccourci), `internal/central/politique_test.go` (gel
signé puis ordre valable refusé, secours, levée à une passkey refusée, survie au redémarrage, ordre différé par fichier pendant un
gel, politique jointe substituée ou paramètres réécrits par le central : ignorés, serrer / desserrer, `min_signers`, `deny`, règle
sur un geste de secours refusée, illisible, jamais en différé) ; central `tests/test_politiques.py` ; console `lib/politique.test.ts` ;
navigateur `console/outils/politiques_navigateur.mjs`.

## 48. Procédures et ordres planifiés (lot J)

Décisions : D223 à D240 (provisoires). Droits de la formule (§36) : `procedures` (Équipe, Entreprise), `ordres_planifies`
(Entreprise). Feuille de route : `feuille-de-route-controle.md` (J). Format de l'ordre : `protocole-ordres-signes.md`
(« Procédure », « Ordre planifié »). Code : agent `internal/manifeste/procedures.go`, `internal/ordre/ordre.go` (vérification),
`internal/central/planifies.go` (file, boucle, procédures), `internal/central/sonde.go` ; central `procedures.py`, `planifies.py` ;
console `/projets/{nom}/procedures`, `/planifies`, `components/TiroirOrdre.tsx`, `lib/procedure.ts`. Aucune migration : étapes, heure
et fenêtre se lisent dans les octets de l'ordre (tête Alembic inchangée, `b8e3d6a1f5c7`).

### 48.1 Procédure déclarée

Bloc `procedures` de `kantama.yaml` (schéma `spec/kantama.schema.json`) : `id` (`[a-z][a-z0-9_-]{0,47}`, unique), `label`,
`description?`, `environments?` (absent : tous), `steps` (1 à 10) = `{action, params?}`. Un paramètre écrit dans une étape est
**fixé** (validé comme ceux de l'action, normalisé) ; un paramètre absent se **choisit à la préparation**. Interdites dans une étape :
la gouvernance (`core.trust.*`, `core.member.*`, `core.rp.*`, `core.space.*`, `core.freeze.*`, `core.policy.*`), `core.project.*`,
`core.procedure.run`, `core.schedule.cancel`, `core.secrets.apply` et toute action dont un paramètre porte `unusual` (D223). Au plus 50
procédures. Une action d'étape doit être disponible dans tous les environnements de la procédure.

**Empreinte** (`manifeste.Procedure.Empreinte`) : `SHA-256("kantama/procedure/v1" ‖ 0x00 ‖ JSON compact {id, environments, steps:
[{action, params: fixés normalisés en chaînes, clés triées}]})` ; libellé et description n'y entrent pas. Annoncée dans l'inventaire
`procedures: [{id, label, description, environments, sha256, steps: [{action, params}]}]` (présent, même vide, chez un agent du lot J)
et affichée par `kantama agent manifeste`.

Nouvelles actions du socle : `core.procedure.run {procedure (choix des id), procedure_sha256}` (présente si le manifeste déclare des
procédures) ; `core.probe.check {service, timeout?}` (services qui ont une sonde : `health.http`, ou service `app` en ligne ; délai 5 à
600 s, 60 par défaut ; la sonde est appelée toutes les 2 s jusqu'à une réponse saine ; lecture seule) ; `core.schedule.cancel
{order_id}` (§48.4).

### 48.2 Ordre de procédure

Un seul ordre `core.procedure.run` ; ses octets portent `"steps": [{action, params}]`, la liste **exacte**, dans l'ordre, paramètres
fixés et choisis compris, et `params.procedure_sha256`. L'agent (`Verifier`) :

1. retrouve la procédure dans **son** manifeste (inconnue ou hors de ses environnements : hors liste fermée) ;
2. calcule niveau et membres exigés : le plus exigeant des étapes (`NiveauEn`, `SignatairesEn`), plus une règle `min_signers` de sa
   politique sur n'importe quelle étape (max) ;
3. juge **chaque étape** par sa politique (gel, plages, `deny`) : une seule refusée → l'ordre entier est refusé, **avant la première
   étape** (« … (étape 3/3, db.check : aucune étape n'a été exécutée) »), non inscrit au registre (D215) ;
4. vérifie les signatures, **puis** compare les étapes signées à la procédure : même empreinte, même nombre, même action à chaque rang,
   paramètres fixés égaux, paramètres choisis valides ; sinon `procédure refusée`. Une étape ajoutée, retirée, déplacée ou modifiée après
   la signature est d'abord une **signature invalide** ;
5. `steps` sur une autre action : mal formé.

Avant le reçu (`Reserver`), chaque étape doit être exécutable par cet agent (sinon refus, aucune étape lancée) ; une seule procédure à la
fois par environnement. L'exécution enchaîne les étapes : au départ de chacune, la politique la **rejuge** (gel posé entre-temps, plage
fermée, `min_signers` > membres qui ont signé) puis la place est réservée comme pour un ordre seul ; refusée ou en échec, elle arrête la
procédure ; les suivantes sont `skipped`. Aucune étape n'est rejouée seule (registre des ordres vus).

**Résultat** : un seul résultat signé (`kantama/resultat/v1`) : `action: "core.procedure.run"`, `procedure`, `status`
(`succeeded` si toutes réussissent, sinon `failed`, `reason: "étape 2/3 (outil.echouer) en échec : …"`), `steps: [{step, action,
status: succeeded|failed|refused|skipped, reason?, target?, command?, exit_code?, duration_ms?, …}]` (les champs d'identité de l'ordre
n'y sont pas répétés). **Déroulé** : `debut` (« procédure … · N étape(s) »), puis pour chaque étape `etape` (« 2/3 · Libellé ·
action »), ses lignes ordinaires et `etape_fin` (« terminé », « échec : … », « 3/3 · non exécutée : arrêt à l'étape 2 », « 2/3 ·
refusée au départ : … ») ; `fin`.

### 48.3 Ordre planifié

Octets : `"deferred": true`, `"not_before": T` (secondes Unix), `expires_at` = fin de la fenêtre ; l'agent exige `not_before ≥
issued_at`, `not_before < expires_at ≤ not_before + 3 600` (`ordre.FenetreMax`) et `expires_at − issued_at ≤ 72 h`
(`DureeDiffereMax`). Toute action **différable** (§45) se planifie, une procédure si toutes ses étapes le sont. Par fichier
(`appliquer`) : refusé (« un ordre planifié passe par la connexion »).

1. **Réception** (connexion) : vérification entière (signatures, rôles, liste fermée, paramètres, procédure, espace) **sans** juger la
   politique ; inscription au registre des ordres vus ; écriture synchronisée de `<dossier d'état>/planifies/<id>.json`
   (`kantama/planifie/v1` : `order_id, sha256, action, env, procedure?, not_before, expires_at, received_at, envelope`) **avant** le
   reçu `status: "scheduled"`. Arrivé après son heure mais dans sa fenêtre : exécuté tout de suite, comme un ordre ordinaire.
2. **Attente** : la boucle de l'agent (chaque seconde, `connecter` seulement) lit la file avec son **horloge de jugement** (celle de sa
   politique). L'heure venue, le fichier est **renommé** `<id>.pris` (une seule exécution), l'ordre est **rejugé en entier**
   (`Verificateur.Rejuger` : signatures contre la liste de confiance d'alors, espace, procédure, politique à cette heure, `not_before ≤
   heure < expires_at`), réservé, exécuté ; le résultat signé porte `not_before` et part par la file d'envoi (§46) ; `.pris` est effacé.
3. **Refus à son heure** (politique, passkey retirée, projet en pause, place occupée) : résultat signé `failed`, « refusé par l'agent à
   l'heure prévue : … » ; pas de nouvel essai.
4. **Agent arrêté** : relancé dans la fenêtre → exécuté aussitôt ; relancé après → jamais exécuté, résultat signé `failed` « fenêtre
   d'exécution signée dépassée … » ; arrêté pendant l'exécution → au démarrage, résultat `failed` « exécution interrompue … », jamais
   rejoué. Un fichier illisible est mis de côté (`.illisible`), jamais exécuté. Au plus 200 ordres en attente.
5. Inventaire `schedule: {window_max: 3600, max: 200, orders: [{order_id, action, env, procedure?, not_before, expires_at,
   received_at}]}` : sa présence dit au central que l'agent connaît les ordres planifiés.

### 48.4 Annulation

`core.schedule.cancel {order_id}` — **une** passkey (annuler serre), signée dans l'environnement de l'ordre visé par un membre qui y signe,
jamais en différé ni planifiée, jamais jugée par la politique. Avant son reçu `accepted`, l'agent retire l'ordre de sa file (refus s'il
n'y est pas : déjà pris, exécuté, annulé, inconnu, ou d'un autre environnement) ; puis il signe deux résultats : celui de l'ordre annulé
(`status: "cancelled"`, « annulé avant son heure par l'ordre signé … ») et celui de l'annulation. Sans annulation, un ordre planifié non
exécuté dans sa fenêtre ne l'est jamais.

### 48.5 Central

| Requête | Qui | Effet | Journal |
|---|---|---|---|
| `GET /v1/projets/{nom}/procedures` | session | `{droit, formule, agent_a_jour, planifies {droit, agent_a_jour, fenetres_s, fenetre_defaut_s}, procedures: [{id, label, description, sha256, environnements, etapes [{action, label, fixes, a_choisir, connue, irreversible}], niveaux, membres, planifiable}], recents}` | — |
| `POST /v1/projets/{nom}/procedures/{id}/preparation {env, etapes: [{param: valeur}…], planifie_a?, fenetre_s?}` | membre actif (préparateur dans l'env pour chaque étape) | UN `core.procedure.run` portant `steps` ; niveau = le plus exigeant ; **402** `{ressource: "procedures"}` hors Équipe ; 409 agent ancien (`procedures` absent) ; 422 paramètre fixé surchargé (`champ: "i.param"`), paramètre invalide, environnement ; 404 procédure inconnue | `ordre.prepare {etapes}`, `procedure.preparee` |
| `POST /v1/ordres/preparation {…, planifie_a, fenetre_s?}` | préparateur | ordre planifié : **402** `{ressource: "ordres_planifies"}` hors Entreprise ; 422 `non_planifiable`, `planifie_a` (moins de 2 min, plus de 72 h fenêtre comprise), `fenetre` (5 min à 1 h), « pas les deux » avec `differe_s` ; 409 agent ancien (`schedule` absent) | `ordre.prepare {planifie_a, fin}` |
| `POST /v1/ordres/{id}/planification {planifie_a \| null, fenetre_s?}` | préparateur | brouillon **sans signature** refait planifié (ou ordinaire), même identifiant ; mêmes refus ; 409 après une signature | `ordre.planifie` |
| `POST /v1/ordres/{id}/annulation` | membre actif | prépare `core.schedule.cancel {order_id}` (même agent, même env) ; **toujours** (toutes formules, projet en attente) ; 409 brouillon (« abandonnez-le »), déjà fini ou échu ; 422 ordre non planifié | `ordre.prepare`, `ordre.annulation` |
| `GET /v1/planifies` | session | `{droit, formule, maintenant, fenetres_s, fenetre_defaut_s, ordres: [{id, projet, env, action, libelle, procedure, etapes, planifie_a, fin, statut, a_venir, annulation {id, statut}?, resultat?}]}` (à venir et 7 derniers jours) | — |

- `POST /v1/ordres/preparation` refuse `core.procedure.run` et `core.schedule.cancel` (422 : pages Procédures et Planifiés).
- Signer un ordre planifié dont l'heure est passée : 409 (« préparez-le de nouveau »).
- Vues d'ordre : `planifie {a, fin, fenetre_s}`, `procedure {id, sha256, etapes}` (lus dans les octets) ; `telechargeable` toujours faux
  pour un ordre planifié. Verdict de la politique (§47.5) : à l'heure prévue pour un ordre planifié (`a`), étape par étape pour une
  procédure (`etape`, raison « étape 3/3 (…) : … ») ; jamais bloquant.
- Reçu `scheduled` → statut `scheduled` (journal `ordre.recu_agent {status: "scheduled"}`) ; résultat `cancelled` → statut `cancelled`
  (pas d'alerte « exécution en échec ») ; résultat d'un ordre planifié : notification push « Un ordre planifié a été traité » (texte fixe,
  §34) ; `ordre.execute` porte `etapes [{step, action, status}]` et `planifie_a`. Statuts gardés en base sans migration (chaînes).

### 48.6 Formule, résiliation

`procedures` (Équipe, Entreprise), `ordres_planifies` (Entreprise) : au-delà, 402 à la **préparation** seulement. Un retour de formule ne
bloque aucun ordre déjà préparé ou signé (signature, transmission, exécution à son heure : D108) ; l'annulation se prépare toujours.
Après la résiliation (§42) : lecture seule, rien ne se prépare ; un ordre planifié déjà chez l'agent s'exécute à son heure tant que
l'espace n'est pas fermé sur l'agent (`core.space.close`, qui fait refuser tout ordre rejugé).

### 48.7 Compatibilité

Un agent d'avant le lot J décode l'ordre strictement : il **refuse** tout ordre qui porte `steps` ou `not_before`, en entier (« ordre mal
formé ») ; il ne l'exécute jamais à moitié ni tout de suite. Il n'annonce ni `procedures` ni `schedule` : le central ne lui prépare ni
procédure ni ordre planifié (409) et la console dit « agent à mettre à jour ». Un ancien central lirait le reçu `scheduled` comme un refus :
il ne prépare de toute façon aucun ordre planifié. L'app mobile décode aussi strictement, avec les mêmes règles que l'agent : elle relit
et signe une procédure (étapes lues dans les octets) et un ordre planifié (heure et fenêtre signées) ; elle refuse ce que l'agent refuserait
pour sa forme (D237, révisée le 2026-11-17). Vecteurs `spec/vecteurs/ordre-procedure-v1.json` (`python outils/vecteurs_ordre_procedure.py`), relus par l'agent
(`internal/ordre/procedure_test.go`), le central (`tests/test_procedures.py`) et la console (`lib/procedure.test.ts`).

Essais : Go `internal/ordre/procedure_test.go` (vecteurs, empreinte, agent ancien, manifeste), `internal/central/procedure_test.go`
(ordre d'exécution, arrêt au premier échec, étapes couvertes par la signature, politique avant la première étape et au départ de chaque
étape, heure attendue, fenêtre, annulation, rejeu après redémarrage, interrompu, politique et passkey jugées à l'heure, sonde) ; central
`tests/test_procedures.py` ; console `lib/procedure.test.ts` ; navigateur `console/outils/procedures_navigateur.mjs`.

## 49. Dérive et conformité (lot K)

Décisions : D241 à D258 (provisoires). Droits de la formule (§36) : `derive` (toutes les formules), `conformite` (Entreprise).
Feuille de route : `feuille-de-route-controle.md` (K). Code : agent `internal/derive/` (référence, comparaison, avis, acceptation,
images, analyse), `internal/manifeste/derive.go` (bloc `drift`, `core.drift.accept`), `internal/central/execution.go` (référence reprise
après chaque ordre, acceptation avant le reçu) ; central `derive.py`, `conformite.py` ; console `/projets/{nom}/derive`, `/conformite`,
`components/DerivesSignees.tsx`, `lib/derive.ts` ; vérificateur publié `docs/ecrans/site/verifier_export.py`. Migration `c3f9a7d2e5b1`.

L'agent **constate et signe** ; il ne corrige jamais rien seul. Le central ne peut ni fabriquer une dérive (signature de l'agent), ni en
effacer une sans que la vérification hors ligne le voie (avis gardés tels quels, journal chaîné).

### 49.1 Référence

`<dossier d'état>/derive.json`, écrit par l'agent seul (temporaire synchronisé, puis renommé) :

```json
{"version": 1, "origin": "initial", "created_at": 1794…, "set_at": 1794…, "set_by_order": "ord_…",
 "subjects": {"app/production/web": {"kind": "app", "container": "kantama-…", "image_id": "sha256:…", "commit": "<sha>", "order_id": "ord_…",
                                     "started_at": "2026-11-17T08:00:00Z", "restart_count": 0, "running": true, "vars": {"DATABASE_URL": "<16 hex>"}, …},
              "compose/api": {"kind": "container", "container_id": "…", "image_id": "sha256:…", …},
              "compose-file/compose.yml": {"kind": "file", "sha256": "…"}, "manifest": {…}, "trust": {…, "keys": ["<16 car.>"]}, "policy": {…},
              "variables/production/api": {"kind": "file", "sha256": "…", "vars": {…}}},
 "open": {"<id>": {"id", "subject", "check", "severity", "since", "observed", "notified_at"}}}
```

| Sujet | Référence | Changée par |
|---|---|---|
| `app/<env>/<service>` | conteneur, image, commit et ordre du dernier déploiement signé (`deploiements.json`), puis démarrage, redémarrages et variables observés juste après | `core.deploy`, `core.rollback`, `core.secrets.apply` (remise en ligne), lus dans `deploiements.json` même écrit par `appliquer` ; `core.service.restart` (démarrage seulement) |
| `compose/<service>[-n]` | conteneur des fichiers compose déclarés (étiquette `com.docker.compose.project.config_files`), sauf `docker compose run` | `core.service.restart` (démarrage), `core.secrets.apply` (conteneur recréé, variables ; jamais l'image) |
| `compose-file/<chemin>`, `manifest` | SHA-256 de **chaque** fichier compose déclaré (un sujet par fichier empilé), de `kantama.yaml` | `core.drift.accept` seulement ; un fichier compose déclaré en plus ou en moins par un `kantama.yaml` en dérive est porté par la dérive du manifeste (`actual.compose_files_added` : chemin → SHA-256, `actual.compose_files_removed`) et adopté ou retiré avec elle (D294) |
| `trust`, `policy` | SHA-256 de `confiance.json` (et identifiants tronqués, membres), de `politique.json` | `core.trust.*`, `core.member.*`, `core.rp.*` ; `core.freeze.*`, `core.policy.*` (avant le reçu) |
| `variables/<env>/<service>` | SHA-256 et noms du fichier de variables de l'agent | `core.secrets.apply` |
| `container/<nom>` | conteneur étiqueté au nom du projet que l'agent n'a pas mis en ligne : jamais dans la référence d'office | `core.drift.accept` |

Un ordre ne reprend que **les champs qu'il change** (un redémarrage signé n'absout pas une image changée à la main). La première référence
est l'état trouvé au premier passage d'un agent du lot K (`origin: "initial"`) ; celle d'un service « app » vient toujours du dernier
déploiement signé. Aucune valeur : chaque variable (conteneur, fichier) est réduite à `HMAC-SHA-256(sel, nom ‖ 0 ‖ valeur)` (8 octets), le
sel (32 octets) restant dans `<dossier d'état>/derive-sel` (0600), jamais transmis.

### 49.2 Passage

Toutes les 10 min (`--derive 10m`, 0 : aucun), au démarrage, et à la demande du central (`{"type": "drift_check"}`, lecture seule) :
`docker ps -a`, `docker inspect`, `docker image inspect`, lecture des fichiers. Pas de passage pendant l'exécution d'un ordre. Un écart
nouveau est **revu après 30 s** (`--derive-confirmation`), sur une référence relue : seul ce qui persiste est signé.

| Contrôle | Constaté quand | Gravité |
|---|---|---|
| `image` | l'identifiant d'image du conteneur n'est plus celui de la référence | alerte |
| `container` | conteneur absent, arrêté (la référence le disait en marche), ou remplacé (autre identifiant) | alerte |
| `restart` | heure de démarrage changée **sans** que le compteur de redémarrages de Docker augmente | alerte |
| `env` | noms ou empreintes des variables d'environnement changés | alerte |
| `content` | empreinte d'un fichier changée, fichier apparu ou supprimé | alerte ; **panne** pour `trust` et `policy` |
| `unknown` | conteneur du projet absent de la référence | alerte |

Pas une dérive : redémarrage par la politique `restart` de Docker (compteur augmenté) ou au démarrage du serveur (moins de 10 min après le
`btime` de `/proc/stat`) — la référence prend la nouvelle heure ; prévisualisations (étiquette `kantama.preview`) ; version N-1 arrêtée ;
conteneurs de restauration d'essai et d'arrêt (sans étiquette du projet) ; tout conteneur qui n'appartient pas au projet.

### 49.3 Avis signés

Par la file d'envoi (§46), domaine `kantama/avis/v1`, un avis à l'ouverture (et de nouveau si l'état observé change encore), un à la fin :

```json
{"v": 1, "agent": "<empreinte>", "kind": "drift", "project": "boutique", "status": "open", "id": "<16 hex>", "subject": "app/production/web",
 "check": "image", "severity": "alert", "expected": {"image_id": "sha256:…", "commit": "<sha>", "container": "…"},
 "actual": {"image_id": "sha256:…", "image": "…", "container": "…"}, "observed": "<16 hex>", "detail": "web (production) : image … au lieu de …",
 "since": 1794…, "reference": {"set_at": 1794…, "set_by_order": "ord_…"}, "at": 1794…}
{"v": 1, "agent": "…", "kind": "drift", "project": "boutique", "status": "resolved", "id": "…", "subject": "…", "check": "image", "severity": "alert",
 "since": 1794…, "resolution": "order", "order_id": "ord_…", "at": 1794…}
```

`id` = 8 premiers octets de SHA-256(`subject` ‖ 0 ‖ `check`) ; `observed` = 8 premiers octets de SHA-256(JSON de `actual`, clés triées).
`resolution` : `observed` (revenu à l'état signé), `order` (référence reprise par un ordre signé exécuté par l'agent), `accepted`
(`core.drift.accept`). Les dérives ouvertes survivent au redémarrage de l'agent (`derive.json`) : pas de second avis.

**Attestation.** L'inventaire porte `drift` : `{version, interval, accept_max, last_check, reference, subjects, open, scanner, manifest_running,
skipped?, error?, state, signature}` ; `state` = octets signés (domaine `kantama/avis/v1`) `{"v":1,"agent","kind":"drift.state","project","at",
"interval","reference":{"sha256","origin","created_at","set_at","set_by_order"},"subjects":N,"open":[{id,subject,check,severity,since}]}` du
dernier passage. Sa présence dit au central que l'agent surveille la dérive.

### 49.4 Remettre en ordre (toujours un ordre à signer)

| Geste | Ordre | Préparé pour |
|---|---|---|
| Reprendre l'état signé | `core.deploy {service, commit}` du commit de la référence (une passkey, règles habituelles : rôle, politique, formule) | sujet `app/…`, contrôles `image`, `container`, `restart`, `env` ; rien pour un fichier ou un service compose (aucune version signée à y remettre) |
| Accepter comme nouvelle référence | `core.drift.accept {drifts, observed}` | toute dérive ouverte, 20 au plus par ordre |

`core.drift.accept` : gouvernance (§38 : propriétaire ou membre qui signe partout), **deux appareils**, jamais en différé, jamais jugée par la
politique. `drifts` et `observed` : identifiants et empreintes (16 hex) séparés par des virgules, autant de chaque, sans doublon. **Avant le
reçu**, l'agent revoit l'état : chaque dérive doit être constatée et son état observé **exactement** celui que l'ordre désigne (« l'état de …
a changé depuis la relecture » sinon) ; la référence des contrôles désignés prend l'état observé et est écrite ; les avis de fin
(`resolution: "accepted"`, `order_id`) partent à l'exécution. Rien n'est changé sur le serveur. Résultat signé : `target: "référence de dérive"`.

### 49.5 Images et vulnérabilités

Inventaire `images` : `[{subject, service, env, container, image, image_id, digests, created, platform, os: {id, version_id, pretty_name} | null,
scan?}]`. Le système de base est lu dans `/etc/os-release` (ou `/usr/lib/os-release`) par `docker cp -L <conteneur>:… -` : rien n'est
exécuté dans le conteneur, aucun réseau ; `null` s'il n'y en a pas.

Analyse **seulement** si `kantama.yaml` déclare un outil déjà installé :

```yaml
drift:
  scanner: {tool: trivy, path: /usr/local/bin/trivy, every: 24h}   # trivy | grype ; path absolu facultatif ; 1h à 744h
```

L'agent n'installe rien et ne télécharge aucune base : `trivy image --skip-db-update --skip-java-db-update --offline-scan --image-src docker
--scanners vuln --quiet --format json <image_id>` ; `grype docker:<image_id> -o json` avec `GRYPE_DB_AUTO_UPDATE=false`. Une image à la fois.
`scan` : `{tool, version, db_updated_at, at, counts: {critical, high, medium, low…}, total, error?}` — en échec (outil absent, base absente),
`error` et aucun compte. Informatif, non signé ; n'entre pas dans le rapport de conformité.

### 49.6 Central

| Requête | Qui | Effet | Journal |
|---|---|---|---|
| avis `kind: drift` (WebSocket) | agent | signature, empreinte et forme vérifiées ; ligne `derives` (avis gardés tels quels) ; règle d'alerte `derive`, clé `derive:<agent>:<id>`, ouverte (alerte / panne) puis résolue (`revenue`, `ordre`, `acceptee`) | `derive.constatee`, `derive.close` (`avis_sha256`) ; `avis.incoherent` sinon |
| `GET /v1/derive` | session | par projet : surveillé, dernier passage, dérives ouvertes, pannes | — |
| `GET /v1/projets/{nom}/derive` | session | état du dernier passage, référence, sujets, attestation **revérifiée**, images, analyse, dérives ouvertes (avec `reprise`) et closes | — |
| `POST /v1/projets/{nom}/derive/verification` | session | `drift_check` à l'agent (202) ; 409 agent ancien ou hors ligne | — |
| `POST /v1/projets/{nom}/derive/reprise {derive}` | préparateur | `core.deploy` **préparé** (brouillon) ; 409 sans état signé à reprendre | `ordre.prepare`, `derive.reprise_preparee` |
| `POST /v1/projets/{nom}/derive/acceptation {derives}` | membre actif | `core.drift.accept` **préparé** (deux appareils) ; 409 agent ancien ou dérive close ; `POST /v1/ordres/preparation` le refuse (422) | `ordre.prepare`, `derive.acceptation_preparee` |

`GET /v1/vue-ensemble` porte `derive {surveille, ouvertes, pannes, verifie_le}` par projet et `derives_ouvertes`.

### 49.7 Rapport de conformité (Entreprise)

`POST /v1/conformite/rapports {debut, fin}` (366 jours au plus, rien dans l'avenir ; 402 `{ressource: "conformite"}` hors Entreprise) ;
`GET /v1/conformite` (historique, droit) ; `GET /v1/conformite/rapports/{id}?format=json|html` (toujours relisible, même après un retour de
formule). Journal : `conformite.rapport {rapport, debut, fin, sha256, empreinte, par, nom}` — le SHA-256 des octets exacts du JSON est dans
la chaîne.

JSON `kantama/conformite/v1` : `id`, `genere_le`, `genere_par`, `periode`, `espace`, `journal {algorithme, ancre {seq, empreinte},
tete_a_la_generation, evenements}` (segment de la période), `agents` (clés publiques), `ordres` (créés dans la période : octets, approbations
avec le nom du signataire, reçu et résultat signés), `gels_politiques.politiques` (annoncées par chaque agent, **non signées**), `derives
{liste [{…, avis [{octets, signature, sha256, status, journal_seq}]}], attestations}`, `acces {membres, passkeys, sso, scim, evenements}`
(aucun secret, aucune adresse e-mail), `sauvegardes {essais [{…, preuve_sha256, preuve?}], declarees}`, `production` (exigences de
signature déclarées en production), `constats [{id, texte, valeur, preuves}]` et `empreinte` = SHA-256 du JSON canonique sans ce champ.
Constats (faits, jamais de score) : `ordres`, `preuves_agent`, `production_deux_signataires`, `membres_deux_passkeys`, `restaurations`,
`gels_politiques`, `derives`, `revue_acces` (lot L, §50.6 ; `null` dans un rapport généré avant le lot L), `acces_urgence` (lot L), `retention`.

La page imprimable (`format=html`, `Content-Security-Policy: default-src 'none'`) reprend les faits et **joint le JSON exact**
(`<script type='application/json' id='kantama-conformite'>`). Le vérificateur publié (Python, sans dépendance, sans réseau) lit l'un ou
l'autre et vérifie : empreinte du rapport ; chaîne du segment depuis son ancre ; clé ↔ empreinte de chaque agent ; ordres (octets, défi de
chaque passkey, reçu et résultat signés, reçu au journal) ; chaque avis de dérive signé par son agent et inscrit au journal à `journal_seq` ;
une dérive close l'est par un avis de fin signé qui le dit ; attestations ; preuve de chaque essai de restauration (avis signé du planning,
ou résultat signé de l'ordre) ; chaque constat recalculé à partir des preuves jointes.

Le central n'a pas de clé : le rapport n'est pas « signé par Kantama » ; il est vérifiable (preuves signées par les agents et les passkeys,
segment chaîné, empreinte au journal). Les avis de sauvegarde planifiés reçus avant ce lot n'ont gardé que leur empreinte : leur preuve est
absente (`preuve: null`), le vérificateur le tolère.

### 49.8 Formule, résiliation

`derive` : toutes les formules ; reprise et acceptation toujours préparables (`ACTIONS_LIBRES`), soumises aux règles habituelles. `conformite`
(Entreprise) : 402 à la génération seulement ; un rapport généré se relit toujours. Après la résiliation (§42), lecture seule : rien ne se
prépare.

### 49.9 Compatibilité

Aucun champ n'est ajouté aux octets signés d'un ordre. Un agent d'avant le lot K n'a pas `core.drift.accept` dans sa liste fermée (il le
refuserait) et n'annonce ni `drift` ni `images` : la console dit « agent à mettre à jour », le central ne prépare pas d'acceptation (409). Un
`kantama.yaml` avec un bloc `drift` est refusé par un agent ancien (clés inconnues refusées). L'app mobile n'est pas modifiée.

Essais : Go `internal/derive/derive_test.go`, `analyses_test.go` (Docker et outil d'analyse factices : référence initiale, image changée,
redémarrage à la main ou par la politique, démarrage du serveur, variables sans valeur, confiance et politique en panne, manifeste,
conteneur inconnu, service app redéployé, acceptation de l'état exact, écart transitoire, reprise après redémarrage, analyse hors ligne),
`internal/central/derive_test.go` (`core.drift.accept` signé : une passkey refusée, état différent refusé, accepté), `internal/central/
derive_reel_test.go` (`KANTAMA_DOCKER=1` : aucune dérive après un déploiement signé ni un redémarrage par Docker ; `docker restart`, conteneur
remplacé par une autre image, service recréé avec une variable → avis signés ; redéploiement signé et acceptation les closent) ; central
`tests/test_derive.py` ; console `lib/derive.test.ts` ; navigateur `console/outils/derive_navigateur.mjs`.

## 50. Accès d'urgence et revue des accès (lot L)

Décisions : D259 à D281 (provisoires). Droits de la formule (§36) : `acces_urgence` (Entreprise), `revue_acces` (Équipe, Entreprise).
Feuille de route : `feuille-de-route-controle.md` (L). Format de l'ordre : `protocole-ordres-signes.md` (« Ordre d'urgence »). Code : agent
`internal/politique/` (section `emergency`, `jugerTout`, `ExigerUrgence`), `internal/ordre/ordre.go` (vérification), `internal/ordre/oppositions.go`,
`internal/central/execution.go` (opposition avant le reçu, marque signée) ; central `urgence.py`, `revue_acces.py`, `conformite.py` ; console
`components/TiroirOrdre.tsx`, `components/Cadre.tsx` (bandeau), `/revue-acces`, `/politiques` (section d'urgence), `lib/urgence.ts` ; vérificateur publié
`docs/ecrans/site/verifier_export.py`. Migration `d5e2b8f4a7c3`.

L'urgence n'existe que si la politique **signée** de l'agent la prévoit ; l'agent impose les signataires, la justification, la carence, l'opposition et
la fenêtre ; la gouvernance n'est jamais accessible en urgence. La revue des accès ne retire rien seule : elle prépare des ordres signés.

### 50.1 Section `emergency` de la politique

Dans `politique.json` et dans la pièce jointe de `core.policy.set` (§47.2), décodées strictement :

```json
"emergency": {"envs": ["production"], "members": ["owner", "usr_…"], "signers": 2, "delay": 0, "duration": 900,
              "bypass": ["freeze"], "actions": ["payments.retry"]}
```

| Champ | Règle |
|---|---|
| `envs` | au moins un environnement du manifeste |
| `members` | facultatif, 1 à 20 : membres autorisés (`owner` : le propriétaire) ; absent : tout gestionnaire |
| `signers` | 2 à 5 gestionnaires distincts (propriétaire, ou membre qui signe dans tous les environnements) |
| `delay` | carence, 0 à 86 400 s (`politique.CarenceMax`) |
| `duration` | fenêtre d'exécution, 300 à 3 600 s |
| `bypass` | non vide, parmi `freeze`, `windows`, `deny` |
| `actions` | facultatif, 1 à 50 actions de la liste fermée, jamais exemptées (gouvernance, état du projet…) ; absent : toutes |

Ouvrir ou élargir la section (environnement, membre ou action en plus, règle franchissable en plus, moins de signataires, carence plus courte,
fenêtre plus longue) **desserre** : deux appareils (D210). La retirer ou la restreindre serre. Un agent du lot I refuse une pièce qui la porte (D214).
L'inventaire `policy` porte `emergency_v: 1` (l'agent connaît l'urgence), `emergency_limits` et la section en vigueur ; `kantama agent politique` l'affiche.

### 50.2 Ordre d'urgence

Champ signé `emergency {reason, not_before}` (`protocole-ordres-signes.md`). L'agent (`Verifier`, même code pour tous les transports), dans l'ordre :

1. forme : `reason` de 10 à 300 caractères sans caractère de contrôle ; ni `deferred`, ni `not_before` au premier niveau, ni `steps`, ni fermeture de
   l'espace ; pas par fichier (« un ordre d'urgence passe par la connexion ») ; registre écrit et oppositions présents ; `issued_at ≤ not_before ≤
   issued_at + 24 h` ; `not_before < expires_at ≤ not_before + 1 h` ; pas de règle « émis après le démarrage » ;
2. heure de l'agent < `not_before` : refus « délai de carence en cours : pas avant … » (non inscrit au registre) ;
3. liste fermée et paramètres, comme tout ordre ;
4. politique (`ExigerUrgence`) : lisible, section présente, environnement et action permis, `not_before − issued_at ≥ delay`, `expires_at −
   not_before ≤ duration`, chaque règle bloquante (`jugerTout` : gel, plages, `deny`) dans `bypass` ; jamais une action `Exempte` ; refus `accès
   d'urgence refusé par la politique de l'agent : …` ;
5. signatures : chacune d'un **gestionnaire** (`PeutSigner` comme pour la confiance) et, si `members`, d'un membre nommé ; membres distincts ≥
   max(`signers`, `min_signers`, déclaration) ; sinon « N gestionnaires distincts requis pour un ordre d'urgence » ;
6. espace résilié (lot D) : refus, comme tout ordre ;
7. opposition inscrite pour cet identifiant **dans cet environnement** : refus « opposition signée le … (ordre …) » ; elle est relue après
   l'inscription au registre (deux processus).

Accepté : reçu et résultat signés portent `"emergency": {"bypassed": ["freeze"]}` ; l'agent journalise « Ordre d'urgence … accepté : …, règles
franchies : … ». Exécution ordinaire ensuite.

### 50.3 Opposition

| Action | Paramètres | Niveau | Effet (écrit avant le reçu « accepted ») |
|---|---|---|---|
| `core.emergency.veto` | `order_id` | single | opposition `<dossier d'état>/oppositions/<order_id>`, liste `[{order_id, env, set_at, set_by_order, expires_at}]`, **une par environnement** (validité : 25 h ; l'ancien format, un seul objet, se relit) ; refus si l'ordre visé est déjà au registre des ordres vus (« trop tard ») |

Signée par tout membre qui signe dans l'environnement de l'opposition ; jamais jugée par la politique (ni par l'agent, ni dans le verdict du central :
`core.emergency.` fait partie des exemptions des deux côtés), jamais en différé, jamais dans une procédure, jamais transformée en ordre d'urgence (422
`non_urgence`). Une opposition d'un autre environnement ne vise pas l'ordre et n'empêche pas celle de son environnement d'être inscrite (D265, révisée
le 2026-11-17).

### 50.4 Central : urgence

| Requête | Qui | Effet | Journal |
|---|---|---|---|
| vues d'ordre | session | `urgence {justification, a, fin, carence_s, fenetre_s, franchi, revue, a_revoir}` (lu dans les octets ; `franchi` vient du reçu signé) ; détail et préparation : `urgence_offre {possible, raison, droit, agent_a_jour, signataires, membres, carence_s, fenetre_s, franchit}` quand la politique bloque un brouillon non signé | — |
| `POST /v1/ordres/{id}/urgence {justification}` | préparateur | brouillon **sans signature**, que l'agent annonce prévoir en urgence : refait avec `emergency`, `issued_at` = maintenant, `not_before` = + `delay`, `expires_at` = + `duration` ; **402** `{ressource: "acces_urgence"}` hors Entreprise ; 409 agent ancien (`emergency_v` absent) ; 422 `urgence_non_prevue`, `non_urgence` (gouvernance, état du projet, procédure, variables), justification | `urgence.demandee {justification, carence_s, fenetre_s, par, nom}` ; alerte |
| `POST /v1/ordres/{id}/approbations` | gestionnaire | ordre d'urgence : gestionnaires seulement (403 sinon), membres nommés ; `membres_requis` = max(`signers`, `min_signers`, déclaration) ; signé avant `not_before` : `retenu`, la boucle le transmet quand `not_before` est passé à l'heure du central **et** à l'heure estimée de l'agent (son horloge à l'inventaire + temps écoulé, D217 ; D267 révisée le 2026-11-17) | `ordre.retenu {jusqua, urgence}` |
| `POST /v1/ordres/{id}/opposition` | membre actif | prépare `core.emergency.veto {order_id}` (même agent, même environnement) ; toujours (formule, projet en attente) ; 409 ordre fini ou échu ; `POST /v1/ordres/preparation` le refuse (422) | `urgence.opposition` |
| `POST /v1/urgences/{id}/revue {commentaire}` | gestionnaire | revue après coup d'un ordre terminé (10 caractères au moins) ; ferme l'alerte (cause `revue`) ; 409 déjà revu (sauf revue à compléter) ou pas terminé. **Reçu tardif** (D269, révisée le 2026-11-17) : un reçu arrivé après la revue est rattaché à elle (`revue.recus_tardifs [{statut, at, raison, franchi}]`, journal `urgence.recu_apres_revue`) ; un refus n'ouvre rien ; une acceptation rend la revue `a_completer` et ouvre l'alerte « Accès d'urgence accepté après la revue », que ferme un **complément** (même route, ajouté à `revue.complements`, la première revue inchangée) | `urgence.revue {statut, nom, commentaire, signataire, complement?}` |
| `GET /v1/urgences` | session | `{droit, gestionnaire, en_cours, a_revoir, ordres}` (90 jours) : bandeau rouge et « à revoir » | — |

Alerte `urgence:<ordre>`, règle `urgence`, gravité `panne`, ouverte à la demande, mise à jour au reçu (« utilisé » / « refusé par l'agent ») ; ni sommeil
ni résolution à la main (409). Push `urgence` (texte fixe) à tous les gestionnaires, même alertes coupées ; SMS `urgence` (texte fixe) aux gestionnaires
qui ont choisi le SMS, quel que soit l'environnement, une fois. Reçu : `recu.urgence {bypassed}`, journal `ordre.recu_agent {urgence}` ; résultat :
`resultat.urgence`.

### 50.5 Revue des accès

| Requête | Qui | Effet | Journal |
|---|---|---|---|
| `GET /v1/revue-acces` | session | `{droit, gestionnaire, reglages, bornes, en_cours {…, elements}, historique, prochaine, signalements, libelles_signalements}` | — |
| `PUT /v1/revue-acces/reglages {periodicite_j, duree_j, inutilise_j, sans_connexion_j}` | gestionnaire | bornes 30–365, 3–60, 14–365, 14–365 ; 402 hors droit | `revue_acces.reglages` |
| `POST /v1/revue-acces/campagnes` | gestionnaire | ouvre une campagne (une à la fois, 409) ; 402 hors droit | `revue_acces.ouverte {elements, nom}` |
| `POST /v1/revue-acces/elements/{id} {decision: confirme\|retire}` | gestionnaire | une fois par élément ; 409 pour ses propres accès s'il existe un autre gestionnaire ; retirer : rôle → lecteur et `core.member.set` préparés, passkey suspendue et `core.trust.remove` préparé pour chaque agent qui l'annonce, jeton MCP ou SCIM révoqué, départ : `core.member.remove` préparé | `revue_acces.decision {genre, membre, decision, ordres}` (et l'événement du retrait) |
| `POST /v1/revue-acces/campagnes/{id}/cloture/options` | gestionnaire | tout décidé (409 sinon) : `{rapport (octets), defi_id, options}`, défi = SHA-256(`kantama/revue-acces/v1` ‖ 0x00 ‖ octets) | — |
| `POST /v1/revue-acces/campagnes/{id}/cloture {defi_id, credential}` | gestionnaire | assertion de SA passkey vérifiée ; rapport, SHA-256 et confirmation gardés ; alerte « revue » fermée | `revue_acces.close {sha256, nom, passkey, résumé}` |
| `GET /v1/revue-acces/campagnes/{id}` | session | campagne, éléments, rapport et confirmation | — |

Rapport `kantama/revue-acces/v1` : `{format, id, espace {slug, nom}, ouverte_le, echeance, ouverte_par, close_le, close_par {id, nom}, reglages,
elements [{id, membre, nom, genre, cible (passkey : 16 caractères), libelle, signalements, decision, decide_par, decide_le, non_revu_le, ordres}],
resume}`, JSON compact à clés triées, sans adresse e-mail.

Boucle du central (`revue_acces.echeances`, horloge injectable : `python outils/espace.py revue --a …`) : ouvre la campagne d'un espace qui a le droit
quand la périodicité est atteinte ; à l'échéance, chaque élément non revu prend `non_revu_le` et l'alerte `revue:<campagne>` (gravité alerte) s'ouvre ;
**rien n'est retiré**. Signalements calculés à la demande et figés à l'ouverture : `inutilisee` (passkey ou jeton), `sans_connexion`, `depart_a_signer`,
`suspendu`.

### 50.6 Rapport de conformité

Section `revue_acces {campagnes [{id, ouverte_le, echeance, statut, en_retard_le, close_le, close_par, resume, rapport, rapport_sha256,
confirmation {authenticator_data, client_data_json, signature, libelle, passkey}}]}` (campagnes qui recouvrent la période) ; chaque ordre porte
`urgence_revue`. Constats `revue_acces` et `acces_urgence` (§49.7 : plus de « non disponible »). Le vérificateur publié vérifie l'empreinte de chaque
rapport clos, son format et son résumé, et que la passkey a signé son défi (`clientDataJSON.challenge`), puis recalcule les deux constats.

### 50.7 Formule, résiliation

`acces_urgence` : 402 à la demande d'urgence et pour ouvrir ou élargir la section ; un ordre d'urgence préparé se signe et s'exécute après un retour de
formule (D108) ; une section figée se restreint ou se retire. `revue_acces` : 402 à l'ouverture et aux réglages ; une campagne en cours se termine ; les
campagnes closes se relisent. Après la résiliation (§42) : lecture seule, rien ne se prépare ni ne s'ouvre ; un ordre d'urgence déjà chez l'agent est
refusé par l'espace fermé.

### 50.8 Compatibilité

Un agent d'avant le lot L refuse en entier tout ordre qui porte `emergency` (décodage strict) et toute politique jointe qui porte `emergency` ; il n'a pas
`core.emergency.veto` ; il n'annonce pas `emergency_v` : le central ne lui prépare ni urgence ni section (409), la console dit « agent à mettre à jour ».
Un ancien central ignore `emergency` dans les reçus (lecture souple). L'app mobile relit et signe un ordre d'urgence (justification, carence et fenêtre lues dans les octets, maintien de 1,5 s) ;
décodage strict, mêmes règles que l'agent (D272, révisée le 2026-11-17). Vecteurs
`spec/vecteurs/ordre-urgence-v1.json` (`python outils/vecteurs_ordre_urgence.py`), relus par l'agent (`internal/ordre/urgence_test.go`), le central
(`tests/test_urgence.py`) et la console (`lib/urgence.test.ts`).

Essais : Go `internal/central/urgence_test.go` (gel franchi par deux gestionnaires, une seule signature, deux appareils d'un même membre, membre non
gestionnaire, passkey inconnue, sans justification, justification changée, expiré, gouvernance, espace résilié, règle non franchissable, environnement et
action hors section, membres nommés, carence, opposition, trop tard, par fichier, plages et `min_signers`, desserrer), `internal/ordre/urgence_test.go`
(vecteurs, agent ancien) ; central `tests/test_urgence.py`, `tests/test_revue_acces.py` ; console `lib/urgence.test.ts` ; navigateur
`console/outils/urgence_navigateur.mjs`.

## 51. Budgets de coûts (lot M)

Décisions : D282 à D293 (provisoires). Droit de la formule (§36) : `budgets_couts` (Équipe, Entreprise). Feuille de route :
`feuille-de-route-controle.md` (M). Code : central `budgets.py` (budgets, évaluation, anomalies, avertissement, suggestions, rapport),
`connecteurs.synchroniser_couts` (relevé du jour), `routes_couts.py` (réévaluation après une saisie), `routes_vue.py` (jauge) ; console
`app/(console)/couts/Budgets.tsx`, `lib/budgets.ts`, `components/TiroirOrdre.tsx` (avertissement), vue d'ensemble (colonne Budget) ; faux serveur
des plateformes : `POST /factice/charges`. Migration `e8c4a2f6b9d1`.

**Aucune nouvelle garantie côté agent, aucun champ signé nouveau** : un budget n'ordonne jamais rien et ne bloque rien (D284). Les coûts sont ceux
du §19, avec leur source ; rien n'est converti ni estimé (D283).

### 51.1 Budget

| Champ | Règle |
|---|---|
| `libelle` | 1 à 80 caractères |
| `projet` | facultatif : un projet de l'espace (non retiré) ; absent : tous |
| `plateforme` | facultatif : `vercel`, `cloudflare`, `supabase`, `eas`, `github`, `serveur`, `autre` ; absent : toutes |
| `montant` | mensuel, > 0, deux décimales au plus (`500`, `499,90`) |
| `devise` | ISO 4217 en majuscules ; **seuls les coûts de cette devise comptent** |
| `seuils` | 1 à 5 entiers distincts de 1 à 200 (%), triés ; défaut `[50, 80, 100]` |
| `panne_au_depassement` | booléen (défaut faux) : gravité « panne » au-delà de 100 % |

Un budget par périmètre (`projet`, `plateforme`) : 409 `budget_existant` ; 50 au plus par espace. Tout autre champ est refusé (422), un `taux`
de change en particulier. Mois en UTC. État par mois dans `budgets.etats[AAAA-MM]` : `{montant, devise, consomme, pct, franchis, projection,
maj_le}` (24 mois gardés) ; `franchis` ne décroît pas dans un mois.

### 51.2 Ce qui compte

Lignes du mois (§19) : coût lu par API (dernier relevé `couts_releves`, `releve_le`) et coût saisi (montant fixe si `depuis ≤ mois ≤ jusqua`,
jamais au-delà du mois en cours). Une ligne est dans le périmètre si son projet et sa plateforme correspondent. Parmi elles, **comptées** : celles
de la devise du budget ; les autres (y compris `""`, GitHub) sont rendues dans `hors_devise [{devise, montant, libelle}]`, jamais additionnées.
`consomme` = somme exacte (Decimal) ; `pct` = `consomme × 100 ÷ montant` arrondi au dixième (demi supérieur) ; `franchis` = seuils `s` tels que
`consomme × 100 ≥ montant × s`.

### 51.3 Projection de fin de mois

Sur les lignes comptées, mois `[début, fin)` :

- coût saisi : son montant ;
- coût lu par API : `montant × (fin − début) ÷ (releve_le − début)` (relevé borné au mois) ; un relevé postérieur à la fin vaut le montant ;
- un relevé qui couvre **moins d'un jour** du mois : `{disponible: false, raison}` (aucun chiffre) ;
- mois terminé : montant constaté (`mois_termine: true`).

Somme arrondie au centime (demi supérieur), avec `fixes`, le détail de chaque ligne (`jours_ecoules`, `jours_mois`, `projete`), `pct`, `depasse`
et le texte de la méthode. La projection est affichée, jamais alertée.

### 51.4 Évaluation et alertes

`budgets.evaluer_espace(t)` : à chaque inventaire qui porte des coûts (§17), à chaque saisie, fin ou retrait d'un coût (§19), à la création ou à la
modification d'un budget ; et par la boucle du central toutes les `KANTAMA_BUDGETS_S` secondes (600 ; 0 : jamais) pour le changement de mois et
les anomalies. Horloge injectable : `python outils/espace.py budgets --a AAAA-MM-JJ|SECONDES [--espace ESPACE]`.

| Événement | Effet |
|---|---|
| seuil(s) franchi(s) pour la première fois dans le mois | journal `budget.seuil {budget, libelle, mois, seuil, consomme, montant, devise, pct}` pour chacun ; alerte `budget:<id>:<mois>:<seuil le plus haut>`, règle `budget`, gravité `alerte` (`panne` si ≥ 100 et `panne_au_depassement`), `donnees {budget, mois, seuil, pct, consomme, montant, devise}` ; les alertes des seuils plus bas se résolvent (cause `seuil_suivant`) |
| consommé repassé sous un seuil (coût retiré, budget relevé) | alerte de ce seuil résolue (`sous_le_seuil`) ; le seuil reste franchi pour le mois |
| changement de mois | alertes du mois passé résolues (`mois_termine`) |
| budget modifié | état du mois effacé (les seuils se rejugent contre le nouveau budget), alertes résolues (`budget_modifie`) ; journal `budget.modifie {avant, …}` |
| budget retiré | alertes résolues (`budget_retire`) ; journal `budget.retire` |

Push (§34) et webhook (§9) comme toute alerte ; SMS (§46) seulement pour la gravité `panne`, aux membres qui l'ont choisi, texte fixe
`sms.TEXTES["budget"]` (« un budget est dépassé dans votre espace »), sans montant ni nom.

### 51.5 Anomalies

`couts_jours` : pour chaque coût lu par API du mois en cours, le dernier montant du jour UTC (`synchroniser_couts`), 92 jours gardés. Pour la
**veille** (jour terminé) de chaque série `(projet, connecteur, devise)` : hausse du jour = montant du jour − montant de la veille (même mois ;
le 1er : le montant, le cumul part de zéro ; sans relevé la veille : inconnue, rien n'est interpolé). Anomalie si au moins 3 hausses connues sur
les `anomalie_jours` jours précédents (7 ; 3 à 28), leur moyenne > 0 et hausse ≥ `anomalie_facteur` × moyenne (3 ; 1,5 à 20). Alerte
`anomalie:<projet>:<connecteur>:<devise>:<jour>`, règle `anomalie_cout`, gravité alerte, `donnees {projet, connecteur, plateforme, devise, jour,
hausse, moyenne, jours_base, facteur}`, **une fois** (même résolue à la main) ; journal `budget.anomalie`. Coûts saisis exclus (fixes). Espaces
qui ont le droit seulement.

### 51.6 Routes

| Requête | Qui | Effet |
|---|---|---|
| `GET /v1/budgets?mois=AAAA-MM` | session | `{droit, formule, gestionnaire, lecture_seule, mois, mois_courant, mois_disponibles, reglages, bornes, seuils_defaut, methode, budgets [{id, libelle, projet, plateforme, montant, devise, seuils, panne_au_depassement, etat {…51.2, projection, lignes, hors_devise}, historique [6 mois : {mois, consomme, montant, pct, franchis}], suggestions}], anomalies (31 jours), projets, plateformes, devises, actions_qui_coutent}` |
| `POST /v1/budgets` | gestionnaire | crée (201) ; 402 `{ressource: "budgets_couts"}` hors droit ; 422 `{champ, champs, message}` ; 409 ; journal `budget.cree` ; réévalue et rend la vue |
| `PUT /v1/budgets/{id}` | gestionnaire | modifie ; 402 hors droit (budget figé) |
| `DELETE /v1/budgets/{id}` | gestionnaire | retire, **toujours** permis (même hors droit) |
| `PUT /v1/budgets/reglages {anomalie_facteur, anomalie_jours}` | gestionnaire | 402 hors droit ; 422 hors bornes ; journal `budget.reglages` |
| `GET /v1/budgets/rapport?mois=&format=json\|html` | session, toutes formules | rapport `kantama/couts-mois/v1` ; `html` : page imprimable sans script (`default-src 'none'`) |
| `GET /v1/budgets/rapport.csv?mois=` | session, toutes formules | CSV `;`, UTF-8 avec BOM : `type;mois;projet;plateforme;poste;source;devise;montant;budget;pourcentage;projection;seuils_franchis`, lignes `cout`, `total`, `budget`, `hors_devise`, `anomalie` |

Rapport `kantama/couts-mois/v1` : `{format, espace {slug, nom}, mois, genere_le, mois_termine, periode {debut, fin}, lignes, totaux {devise:
montant}, budgets [{id, libelle, projet, plateforme, montant, devise, consomme, pct, franchis, projection, hors_devise}], anomalies, methode,
note}`. Il n'est pas versé au rapport de conformité (D290) ; les événements `budget.*` sont au journal chaîné.

Vue d'ensemble (`GET /v1/vue-ensemble`) : chaque projet porte `budget {id, libelle, devise, montant, consomme, pct, franchis, projection, seuils}`
(budget du projet entier, dernière évaluation du mois) ou `null`.

### 51.7 Avertissement, économies, contrôle

- **Avertissement** : préparation et détail d'un ordre portent `budget` quand l'action est dans `ACTIONS_QUI_COUTENT` (`core.preview.deploy`,
  `core.vercel.redeploy`, `core.vercel.promote`, `core.github.dispatch`, `core.github.rerun`) et qu'un budget qui couvre son projet (et la
  plateforme de l'action) a franchi 100 % ce mois-ci : `{budget, libelle, pct, consomme, montant, devise, message}`. Rien n'entre dans les octets
  signés ; rien n'est refusé, ni par le central ni par l'agent. Un geste de secours (§47, `politiques.SECOURS`) n'est jamais concerné.
- **Économies** (`suggestions`, dès qu'un seuil est franchi, mois en cours) : pour chaque projet du périmètre (agent approuvé, action déclarée)
  `core.preview.remove {service, branch}` par prévisualisation en ligne (environnement des prévisualisations) et `core.project.pause` (premier
  environnement `prod*`, sinon le premier) si le projet n'est pas en pause. La console les prépare par `POST /v1/ordres/preparation` : un
  brouillon, transmis seulement une fois signé.
- **Contrôle à 100 %** : avertir seulement (D284). Pas de règle `budget` dans la politique signée (§47) : l'agent ne connaît ni les coûts saisis
  ni ceux des autres agents ; un état de budget signé par le central lui permettrait de bloquer la production par un faux dépassement, ou de la
  débloquer. Qui veut arrêter les déploiements signe un gel (§47).

### 51.8 Formule, résiliation, compatibilité

`budgets_couts` (Équipe, Entreprise) : 402 à la création, à la modification et aux réglages ; Solo lit ses coûts et le rapport du mois. Après un
retour à Solo, un budget existant continue d'être évalué et d'alerter ; il se retire, il ne se modifie plus (règle commune 4) ; les anomalies ne
sont plus cherchées. Espace résilié (§42) : lecture seule, plus d'évaluation. Aucun agent, aucune app mobile à mettre à jour.

Essais : central `tests/test_budgets.py` (projection exacte, devise respectée, anomalie, formule figée, taux refusé, seuils 50/80/100 avec push
et SMS au dépassement seulement, avertissement sans blocage et gestes de secours, suggestions jamais transmises, changement de mois, rapport JSON,
CSV et HTML) ; console `lib/budgets.test.ts` ; Go `internal/connecteurs/factice/factice_test.go` ; navigateur `console/outils/budgets_navigateur.mjs`.

## 52. Déploiement compose

Décisions : D297 à D307 (validées le 2026-11-17 par délégation du propriétaire). Code : agent `internal/manifeste/source.go` (bloc `source`,
`build`, actions du socle), `internal/deploiement/compose.go` (la pile), `internal/sondes/docker.go` (sonde « santé Docker »),
`internal/central/execution.go` (`deployerCompose`, `GesteDeclare`) ; central `compose.py` ; console
`app/(console)/projets/[nom]/deploiements/PileCompose.tsx`, `lib/compose.ts`, `components/TiroirOrdre.tsx`.

Un projet **docker compose existant** (une production derrière son propre frontal, qu'on ne change pas) se met à jour par un ordre signé, au lieu
de la commande tapée sur le serveur (`cd /opt/kaloum-shop && git pull && docker compose --env-file .env.prod -f docker-compose.yml -f
docker-compose.prod.yml up -d --build <services> && docker compose … exec -T nginx nginx -s reload`). Les services `kind: app` (§6, kamal-proxy)
ne changent pas.

### 52.1 Manifeste

```yaml
source:
  path: /opt/kaloum-shop        # clone de travail sur le serveur (chemin absolu)
  branch: develop              # seuls les commits de <remote>/<branch> se déploient
  remote: origin               # défaut
  env: production              # facultatif s'il n'y a qu'un environnement
  after_deploy: [nginx.reload] # actions déclarées, sans paramètre, dans l'ordre
  fetch_every: 5m              # défaut 5m (1m à 24h)
  health_timeout: 5m           # défaut 5m (10s à 30m)
services:
  - {name: api_core, kind: compose, compose: [base.yml, prod.yml], env_file: .env.prod, build: true, health: {docker: true}}
actions:
  - {id: nginx.reload, label: Recharger nginx, level: single, run: {service: nginx, command: [nginx, -s, reload]}}
```

| Règle | Refus (`kantama.yaml invalide`) |
|---|---|
| `build: true` | seulement `kind: compose` avec `compose` ; jamais sans `source` ; tous les services `build` ont **les mêmes** `compose` et `env_file` (une seule commande `docker compose up`) |
| `source` | `path` absolu, `branch` comme `deploy.branch`, `remote` `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, `env` déclaré (obligatoire s'il y en a plusieurs), au moins un service `build` |
| `after_deploy` | 8 au plus, sans doublon, chacun une action **déclarée** (pas `core.`), `level: single`, un seul membre (`signers`), pas `irreversible`, disponible dans `source.env`, sans paramètre requis ni garde « montant inhabituel » |
| `health.docker` | `kind: compose` avec `compose` ; ni `http` ni `expect` à côté |

Décodage strict (clés inconnues refusées) : un agent d'avant ce lot **refuse** un manifeste qui porte `source`, `build` ou `health.docker`, au
lieu d'en ignorer une partie. Schéma : `spec/kantama.schema.json`.

### 52.2 Ordres du socle

Présents dans la liste fermée seulement si le manifeste déclare `source`. `environments: [source.env]` ; une passkey (`single`, D10) ; différables
et planifiables ; possibles comme étape de procédure (commit et services choisis à la préparation).

| Paramètre | Type | Règle (revérifiée par l'agent) |
|---|---|---|
| `commit` | string | `[0-9a-f]{40}` : le commit **exact** ; ni branche ni SHA abrégé |
| `services` | string | `a,b,c` : services `build`, sans doublon, au moins un |
| `after_deploy` | string, facultatif | **égal** à `source.after_deploy` joint par des virgules (absent s'il est vide) : le signataire voit ce qui suivra |

`core.compose.deploy` : `commit` doit être sur `<remote>/<branch>`. `core.compose.rollback` : `commit` doit être un **déploiement enregistré**
(§52.5) ; c'est un geste de secours (§47) : ni un gel ni une plage horaire ne l'empêchent.

### 52.3 Ce que fait l'agent

| # | Étape (`step` du déroulé) | Refus ou échec | Touché |
|---|---|---|---|
| 1 | `source` : HEAD sur `refs/heads/<branch>` ; `git status --porcelain=v1 --untracked-files=no` vide | « l'arbre … n'est pas sur la branche », « arbre modifié (n fichier(s) suivi(s) : …) » | rien |
| 2 | `source` : `git fetch --quiet --no-tags <remote> +refs/heads/<branch>:refs/remotes/<remote>/<branch>` | « git fetch impossible » | rien |
| 3 | `source` : `cat-file -e <commit>^{commit}` ; deploy : `merge-base --is-ancestor <commit> refs/remotes/<remote>/<branch>` ; rollback : commit enregistré ; HEAD sur la branche distante ou enregistré (aucun commit local perdu) | « n'est pas sur origin/develop », « n'est pas un déploiement enregistré », « absent de … (commit local ?) » | rien |
| 4 | `source` : `git reset --keep --quiet <commit>` (rien si HEAD y est déjà), puis HEAD relu | git refuse (fichier non suivi qui serait écrasé…) : rien n'est touché | l'arbre |
| 5 | `build` : `docker compose --project-directory <dossier du 1er fichier> -f … --env-file … up --detach --build --no-deps <services>` ; 400 lignes en direct, les 20 dernières jointes au résultat en cas d'échec (masquées) | « reconstruction en échec » | les services signés |
| 6 | `sante` : `docker compose … ps --all --format json <service>` toutes les 2 s : tous les conteneurs `running`, et `healthy` s'ils ont un healthcheck | `unhealthy`, `exited`, `dead` : tout de suite ; sinon au bout de `health_timeout` | — |
| 7 | `gestes` : chaque action de `after_deploy`, comme une action déclarée (argv dans le service, son `run.timeout`) | la première en échec arrête les suivantes (`skipped`) | ce que fait le geste |
| 8 | enregistrement dans `compose.json` (si l'étape 4 est atteinte) | — | — |

Placement (D299) : `git reset --keep` garde la branche locale (un `git pull` à la main reste possible ensuite, il avance la branche), ne touche à
aucun fichier non suivi, refuse plutôt que d'écraser une modification locale ou un fichier non suivi, et ne lance aucun hook. Jamais
`git reset --hard`, jamais `git clean`, jamais `git checkout --detach`. Toutes les commandes en argv ; les `env_file` ne sont ouverts que par
Docker Compose. Un seul déploiement compose à la fois (place `env/core.compose`, déploiement et retour confondus) ; délai total 60 min.

Après l'étape 4, un échec **ne revient pas en arrière** : la raison dit sur quel commit est l'arbre et « revenir à <commit d'avant> se signe depuis
la console ».

### 52.4 Résultat signé

Champs habituels (§6) plus `commit` et `duration_ms`, et :

```json
"compose": {
  "path": "/opt/kaloum-shop", "remote": "origin", "branch": "develop",
  "commit": "<40 hex>", "previous": "<HEAD trouvé avant, 40 hex>",
  "services": ["api_core", "celery_worker"], "rollback": false,
  "phase": "termine", "tree_moved": true,
  "health": [{"service": "api_core", "state": "kaloum-shop-api_core-1 running/healthy", "healthy": true}],
  "after_deploy": [{"action": "nginx.reload", "status": "succeeded"}],
  "duration_ms": 61000
}
```

`phase` : `verification` (rien n'a été touché), `arbre`, `reconstruction`, `sante`, `gestes`, `termine` : la dernière atteinte. `tail` : dernières
lignes de la reconstruction, seulement en échec. Aucune valeur de `env_file` n'y entre.

### 52.5 Historique et retour arrière

`compose.json` (dossier d'état, 0600) : `{deployments: [{order_id, commit, subject, previous, services, rollback, status, reason, phase, at,
duration_ms}]}`, du plus récent au plus ancien, 50 gardés ; un ordre refusé aux étapes 1 à 3 n'y entre pas. **Cibles de retour** : le `commit`
d'un déploiement réussi, et le `previous` de tout déploiement enregistré (le commit en place avant le premier déploiement par Kantama compris).

### 52.6 Inventaire « source »

```json
"source": {
  "env": "production", "path": "/opt/kaloum-shop", "remote": "origin", "branch": "develop",
  "services": ["api_core", "celery_worker"], "after_deploy": ["nginx.reload"],
  "head": {"sha": "…", "author": "…", "at": 0, "subject": "…"}, "on_branch": true, "modified": 0,
  "commits": [{"sha": "…", "author": "…", "at": 0, "subject": "…"}],
  "fetched_at": 0, "fetch_every": 300, "error": null,
  "history": ["… 20 derniers …"], "rollback_targets": ["…"], "busy": false
}
```

`commits` : les 15 derniers de `refs/remotes/<remote>/<branch>` (SHA, auteur, date, titre). L'agent fait `git fetch` au démarrage puis toutes
les `fetch_every`, et renvoie un inventaire quand la branche distante a bougé ; « Actualiser » (message `refresh`) fait un fetch tout de suite.

### 52.7 Central

- Inventaire : `compose.source_propre` (types, bornes, SHA de 40 hex seulement) ; `GET /v1/projets/{nom}` rend `source` (`null` sans bloc).
- Préparation (`POST /v1/ordres/preparation`, 422 `{champ, message}`) : `commit` doit être l'un des `commits` annoncés (deploy) ou des
  `rollback_targets` (rollback) — **le central ne fabrique jamais un SHA** ; `services` parmi `source.services` ; `after_deploy` égal à
  `source.after_deploy` ; environnement `source.env`. L'agent revérifie tout.
- Résultat : `resultat.compose` (`compose.bilan_propre`) ; journal `ordre.execute` avec `services`, `precedent`, `phase`. Un échec ouvre l'alerte
  « exécution en échec » (§9).

### 52.8 Sonde « santé Docker »

`health: {docker: true}` : l'agent lance `docker compose … ps --all --format json <service>` (en argv) à chaque passage des sondes (§9). Mesure
`{key: "docker/<service>", service, env: "", kind: "compose", target: "santé Docker · compose <service>", ok, latency_ms, error}` ; `ok` si
tous les conteneurs sont `running` et `healthy` (ou sans healthcheck) ; `unhealthy`, `exited`, `dead`, `starting`, `restarting` ou aucun
conteneur : échec. Mêmes règles d'alerte, même historique, même `core.probe.check` qu'une sonde HTTP.

### 52.9 Politiques, procédures, différé, planifiés, dérive

- Politique (§47) : un gel ou une plage horaire bloque `core.compose.deploy` ; `core.compose.rollback` est un geste de secours (`Secours`, agent,
  central et console). L'accès d'urgence (§50) peut porter `core.compose.deploy`.
- Procédure (§48) : `core.compose.deploy` peut être une étape ; ses paramètres non fixés se choisissent à la préparation.
- Différé (§45) et planifié (§48) : permis ; l'agent revérifie à l'exécution (arbre, branche, commit).
- Dérive (§49) : après un ordre compose **qui a passé ses vérifications** (`phase` ≠ `verification`), la référence reprend l'état observé des
  services signés (conteneur, image, variables) et de chaque fichier compose déclaré (l'arbre a changé) : pas de fausse dérive. Un refus (arbre
  modifié…) ne reprend rien : une modification à la main reste une dérive.

### 52.10 Compatibilité

- Agent d'avant ce lot : il refuse un manifeste avec `source` (décodage strict) ; un ordre `core.compose.*` lui arrive hors de sa liste fermée
  (reçu « refused »). Essais : `internal/manifeste/source_test.go`, `internal/ordre/compose_test.go`.
- Central d'avant ce lot : il ignore `source` et `resultat.compose`.
- Console : sans `source`, la page Déploiements est celle du lot 3.
- `exemples/kaloum-shop.kantama.yaml` est inchangé (vecteurs partagés) ; la forme à écrire pour un projet compose est au §52.1.

Essais : Go `internal/deploiement/compose_test.go` (vrai Git, Docker simulé : refus sans rien toucher, `reset --keep`, fichier non suivi gardé,
`git pull` possible après un retour, échec sans retour seul), `internal/manifeste/source_test.go`, `internal/sondes/docker_test.go`,
`internal/ordre/compose_test.go`, `internal/politique` (gel) ; Go + Docker `KANTAMA_DOCKER=1 go test ./internal/central/ -run ComposeReel -v` ;
central `tests/test_compose.py` ; console `lib/compose.test.ts` ; navigateur `console/outils/deploiement_compose_navigateur.mjs`.

## 53. Ressources de l'hôte (lot N1)

Décisions : D308 à D316 (validées le 2026-11-18 par délégation du propriétaire). Feuille de route : `feuille-de-route-controle-total.md`.
Code : agent `internal/hote` (lecture), `internal/observation/mesures.go` (champ `host`) ; central `hote.py` ; console
`app/(console)/projets/[nom]/serveur/page.tsx`, `lib/hote.ts`.

### 53.1 Ce que l'agent lit

Le paquet `internal/hote` lit, sous la racine `--hote-racine` (`/` par défaut ; `/host` pour un agent en conteneur qui monte `/` en lecture
seule), avec la seule bibliothèque standard et **sans lancer aucune commande** :

| Source | Mesure |
|---|---|
| `proc/stat` (ligne `cpu`, lignes `cpuN`) | processeur occupé en %, par différence entre deux lectures (inactif = `idle` + `iowait` ; `guest` déjà dans `user`) ; nombre de cœurs |
| `proc/meminfo` | `MemTotal`, `MemAvailable` (à défaut `MemFree + Buffers + Cached`), `SwapTotal`, `SwapFree` (kB → octets) |
| `proc/loadavg` | charge 1, 5, 15 min |
| `proc/uptime` | secondes depuis le démarrage |
| `proc/net/dev` | octets reçus et envoyés par seconde, par différence ; ni `lo` ni `veth*`, `br-*`, `docker*`, `virbr*`, `cni*`, `flannel*`, `cali*`, `vxlan*`, `tunl*`, `kube*` ; 8 interfaces au plus |
| `proc/self/mounts` (`proc/1/mounts` sous une autre racine) + `statfs(<racine><point>)` | un disque par périphérique (le point de montage le plus court), sans système de fichiers virtuel ou en mémoire (`tmpfs`, `overlay`, `proc`, `cgroup2`…) ni point sous `/proc`, `/sys`, `/dev`, `/run`, `/snap`, ni **sous** `/var/lib/docker/` (le point `/var/lib/docker` lui-même est gardé), ni monté en lecture seule (option `ro` : une image ou un pilote ne se remplit pas, il serait à 100 % pour rien) ; 16 au plus |

Pourcentage d'un disque **comme df** : utilisé ÷ (utilisé + disponible), la réserve de root ne compte pas comme disponible. Une partie
illisible est nommée dans `errors` et le reste part ; rien de lisible (agent hors de Linux) : `unavailable`.

### 53.2 Message

Champ `host` du message `metrics` (§27), non signé, à chaque relevé (30 s), même sans conteneur :

```json
"host": {"cpu": 12.5, "cores": 2, "mem_total": 4294967296, "mem_available": 1073741824, "mem_pct": 75,
         "swap_total": 0, "swap_free": 0, "swap_pct": 0, "load1": 0.52, "load5": 0.4, "load15": 0.3, "uptime": 864000,
         "disks": [{"mount": "/", "fs": "ext4", "total": 0, "free": 0, "avail": 0, "used": 0, "used_pct": 84.21,
                    "inodes": 0, "inodes_free": 0, "inodes_pct": 12.3}],
         "net": [{"iface": "eth0", "rx": 1200.5, "tx": 300}], "errors": [], "unavailable": ""}
```

L'agent lit `proc/stat` et `proc/net/dev` une fois avant le premier envoi : dès le premier message, `cpu` et `net` sont des taux.

### 53.3 Central

- Nettoyage (`hote.propre`) : types et bornes (pourcentages 0-100, tailles ≤ 10^18), 16 disques et 8 interfaces au plus, point de montage absolu ;
  dernier relevé dans `agents.ressources` (`ressources_le`).
- Points dans `mesures` (8 jours, §27) : `h_cpu`, `h_mem`, `h_swap` (seulement avec un échange), `h_load1`, `h_load5`, `h_load15` (étiquette vide),
  `h_disk` (% utilisé), `h_disk_o` (octets utilisés), `h_inode` (%) par point de montage, `h_rx`, `h_tx` (octets/s) par interface.
- `GET /v1/projets/{nom}/hote?fenetre=&fin=` : `agent`, `releve`, `releve_le`, séries en 60 cases (`moy`, `max`), `previsions` par disque,
  `seuils`, `defauts`, `bornes`, `droit` (formule), `gestionnaire`, `alertes` actives de la règle `hote` du projet.
- `PUT /v1/projets/{nom}/hote/seuils` (gestionnaire §38, droit `ressources_hote`, espace non résilié) : saisie partielle, 422 `{champ,
  message}` hors bornes ou incohérente ; `{"defauts": true}` revient aux valeurs par défaut ; journal `hote.seuils`.

### 53.4 Seuils et règle d'alerte `hote`

| Réglage | Défaut | Bornes | Jugé sur |
|---|---|---|---|
| `disque` / `disque_panne` | 85 / 95 % | 50-99 / 50-100, panne > alerte | dernier relevé ; fermée sous `disque` − 2 points |
| `inodes` | 90 % | 50-100 | dernier relevé (disques qui ont des inodes) ; fermée sous le seuil − 2 points |
| `memoire`, `processeur` | 90 %, 95 % | 50-100 | **minimum** des points de la durée de soutien ≥ seuil (3 points au moins, couvrant 80 % de la durée) ; fermée quand la **moyenne** repasse dessous |
| `charge` | 2,0 par cœur | 0,5-20 | même règle, sur `load1` comparé à `charge × cores` |
| `soutien_s` | 300 s | 60-3600 | — |
| `prevision_j` / `prevision_panne_j` | 14 / 3 jours | 1-90 / 1-30, panne < alerte | prévision (53.5), au plus une fois par heure et par agent |

Sujets : `hote:<agent>:disque:<point>`, `…:inodes:<point>`, `…:memoire`, `…:processeur`, `…:charge`, `…:prevision:<point>`. Un relevé daté de plus
de 3 min (remonté après une coupure) ou `unavailable` complète l'historique sans juger les seuils. Mêmes cycles, notifications, webhook et SMS
(panne) que les autres règles (§9, §46). Une panne ouverte qui ne franchit plus que le seuil d'alerte (seuils desserrés) est **atténuée** en alerte, sans être fermée ni rouverte.

### 53.5 Prévision « disque plein »

Moyenne de `h_disk_o` par heure (début de l'heure), 7 jours au plus ; moindres carrés (x en jours) ; `insuffisant` sous 12 heures relevées ou une
couverture de moins de 24 h (première → dernière heure + 1 h) ; pente ≤ 0 : `stable` ; sinon `jours = avail ÷ pente`, `plein_le = maintenant +
jours`. Champs : `etat`, `methode`, `heures`, `couverture_h`, `pente_octets_j`, `r2`, `jours`, `plein_le`.

### 53.6 Compatibilité

Agent d'avant ce lot : pas de champ `host` ; la console dit « aucun relevé du serveur, agent à mettre à jour ». Central d'avant ce lot : il ignore le
champ (§27). Aucun ordre, aucun bloc de `kantama.yaml` nouveau : rien à refuser.

Essais : Go `internal/hote/hote_test.go` (fichiers `/proc` d'exemple, filtres, octal, racine injectée, statfs simulé, relevé réel sous Linux),
`internal/observation` (champ `host`) ; central `tests/test_hote.py` ; console `lib/hote.test.ts` ; navigateur `console/outils/hote_navigateur.mjs`.

## 54. Branchements à la pile de suivi (lot N2)

Décisions : D317 à D326 (validées le 2026-11-18 par délégation du propriétaire). Code : agent `internal/manifeste/suivi.go` (bloc
`observability`), `internal/suivi` (lecture, recherche Loki), `internal/central/connexion.go` (`loki_request`, `observability_refresh`) ;
central `suivi.py` ; console `app/(console)/projets/[nom]/suivi/page.tsx`, `lib/suivi.ts`, Variables (cible `observability`).

Le serveur a souvent déjà sa pile de suivi (KALOUM-SHOP : Prometheus et ses exporters, Loki et Alloy, GlitchTip, Uptime Kuma, Umami, Grafana),
joignable seulement en local ou par le réseau Docker. L'agent la lit **lui-même**, en local ; le central ne s'y connecte jamais et aucun port
n'est ouvert.

### 54.1 Manifeste

```yaml
observability:
  - name: prometheus                   # cible de variables si un token est déclaré ; nom unique avec services et connecteurs
    kind: prometheus                   # prometheus | loki | glitchtip | uptime_kuma | umami (liste fermée)
    url: http://suivi_prometheus:9090  # boucle locale, réseau privé, ou nom de conteneur (un seul segment) ; jamais public
    env: production                    # où vit le jeton (défaut : le premier environnement)
    every: 1m                          # 30s à 1h ; Loki : état seulement, recherche à la demande
    queries:                           # 1 à 20 ; SEULES ces requêtes partent
      - {id: erreurs_5xx, label: Erreurs 5xx, promql: '…', unit: r/s, warn: 0.5, critical: 2}
      - {id: cibles, label: Cibles en ligne, promql: 'avg(up)', warn: 1, critical: 0.8, below: true}
  - {name: loki, kind: loki, url: http://suivi_loki:3100, streams: ['{compose_project="kaloum-shop"}']}
  - {name: glitchtip, kind: glitchtip, url: http://suivi_glitchtip:8000, token: GLITCHTIP_TOKEN, organization: kaloum-shop}
  - {name: kuma, kind: uptime_kuma, url: http://suivi_kuma:3001, status_page: kaloum-shop}
  - {name: umami, kind: umami, url: http://suivi_umami:3000, token: UMAMI_TOKEN, website: <uuid>}
```

| Règle | Refus (`kantama.yaml invalide`) |
|---|---|
| `url` | http(s), sans identifiants, paramètres ni fragment, 200 caractères ; hôte : IP de boucle locale, privée (RFC 1918, ULA) ou de lien local, `localhost`, ou nom de conteneur `^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$` (sans point : un nom de domaine est refusé) |
| `token` | le NOM d'une variable ; obligatoire pour `glitchtip` et `umami`, facultatif ailleurs (Bearer) |
| champs propres | `queries` (prometheus), `streams` (loki), `organization`/`project` (glitchtip), `status_page` (uptime_kuma), `website` (umami, UUID) : un champ d'un autre genre est refusé |
| `queries` | `id` `^[a-z0-9][a-z0-9_.-]{0,47}$` unique, `label` ≤ 80, `promql` 1 à 1 000 caractères, `unit` ≤ 12, `warn`/`critical` numériques, `critical` au-delà de `warn` (au-dessous avec `below`) |
| `streams` | 1 à 10 sélecteurs `{…}` de 300 caractères au plus, une accolade de chaque côté et aucune ailleurs, sans barre verticale **hors des guillemets** ni retour à la ligne (pas de pipeline LogQL ; une alternative `level=~"warning|error"` reste permise) |

10 sources au plus. Décodage strict : un agent d'avant ce lot **refuse** un manifeste qui porte `observability`. Schéma : `spec/kantama.schema.json`.

### 54.2 Connexions de l'agent

Une seule porte de sortie : le `DialContext` de `internal/suivi`. Pour chaque connexion, l'hôte est résolu (DNS ; pour un nom de conteneur
introuvable — agent sur l'hôte —, `docker inspect` donne ses adresses, gardées 5 min) et **chaque adresse est revérifiée** (boucle locale, privée,
lien local) : un nom qui se mettrait à pointer vers une adresse publique est refusé. Aucune redirection n'est suivie, aucun proxy d'environnement
n'est utilisé ; délai 10 s par appel, réponse de 2 Mio au plus. Le jeton est lu dans le magasin de l'agent (`env`, cible = nom de la source) et
part seulement en `Authorization: Bearer` vers l'adresse déclarée.

| Genre | Appels (GET) | Rendu |
|---|---|---|
| prometheus | `/api/v1/query?query=<promql déclarée>` pour chaque requête | `value` (première série ou scalaire ; `NaN` → null), 10 séries `{labels, value}` (étiquettes triées, sans `__name__`, masquées), `error` par requête |
| loki | `/ready` (état, toutes les minutes) ; recherche : `/loki/api/v1/query_range?query=<flux> \|= "<texte>"&start&end&limit&direction=backward` | lignes `{at (ms), labels, text}` masquées, les plus récentes d'abord |
| glitchtip | `/api/0/organizations/<org>/issues/?query=is:unresolved&limit=20` (filtre `project` côté agent) | `id`, `short_id`, `title` et `culprit` masqués, `count`, `users`, `level`, `first_seen`, `last_seen` |
| uptime_kuma | `/api/status-page/<page>` et `/api/status-page/heartbeat/<page>` (API publique de la page) | moniteurs : `name`, `status` (up, down, pending, maintenance), `ping`, `uptime_24h`, dernier `msg` masqué |
| umami | `/api/websites/<id>/stats?startAt&endAt` (24 h) et `/active` | `pageviews`, `visitors`, `visits`, `bounces`, `totaltime`, `active` (formes `{value}` et nombre acceptées) |

Le texte cherché dans Loki est encodé comme une **chaîne LogQL** (JSON) : guillemets et barres obliques sont échappés, aucun opérateur ne peut
être ajouté. Le flux est l'un des `streams` déclarés, choisi par son rang.

### 54.3 Messages

- Agent → central, toutes les 15 s si une source est due (et au démarrage) : `{"type": "observability", "at", "sources": [{name, label, kind, url,
  env, token (NOM), every, at, ok, error, latency_ms, <kind>: {…}}]}` — toutes les sources, avec la dernière lecture de chacune. Non signé,
  transitoire (non gardé par la file d'envoi : il est refait).
- Central → agent : `{"type": "observability_refresh"}` (« Relire maintenant ») ; `{"type": "loki_request", "request": {id, source, stream, text,
  since, until, limit}}`. Agent → central : `{"type": "loki", "id", "lines", "total", "truncated", "query", "since", "until"}` ou `{error}`.
- Un agent d'avant ce lot ignore ces deux messages : la recherche répond 503 au bout de 20 s.

### 54.4 Central

- `suivi.propre_source` : genres connus, chaînes et nombres bornés ; dernier message dans `agents.suivi` (`suivi_le`), avec, par source, le nombre de
  lectures en échec de suite (`echecs`).
- Points `mesures` (8 jours) : `prom` (étiquette `<source>/<requête>`, la valeur), `kuma` (`<source>/<moniteur>`, 1 en ligne, 0 en panne), une fois
  par lecture (une lecture rejouée, même `at`, n'est comptée qu'une fois).
- Règle d'alerte `suivi` (lecture de moins de 10 min) : requête au-delà de `critical` → panne, de `warn` → alerte (seuils franchis **strictement** ;
  `below` : au-dessous), atténuée quand elle redescend sous `critical`, fermée sous `warn` ; moniteur Kuma `down` → panne, `up` → fermée ; source en
  échec 3 lectures de suite → alerte « injoignable », fermée à la première lecture réussie ; source retirée du manifeste → ses alertes fermées.
- `GET /v1/projets/{nom}/suivi?fenetre=` (sources, séries en 60 cases `moy`/`min`/`max`, alertes, `droit`) ; `POST …/suivi/actualiser` (202, 409 sans
  agent, 503 hors ligne) ; `GET …/suivi/loki?source=&flux=&texte=&depuis=&jusqua=&limite=` (source Loki annoncée sinon 404, flux déclaré sinon 422,
  texte d'une ligne de 200 caractères, 7 jours, 1 000 lignes ; relayé à CET agent, 20 s, rien n'est gardé). Droit `branchements_suivi` (402).

### 54.5 Jetons

Une source qui déclare `token` est une **cible de variables** (`core.secrets.apply`, paramètre `service`), de genre `observability` dans
l'inventaire des variables, dans son seul `env` (un ordre dans un autre environnement est refusé par l'agent). Après l'application, l'agent relit
toutes les sources (`effect: observability_reloaded`). Sans jeton, la source le dit (« jeton UMAMI_TOKEN non saisi ») et n'est pas appelée.

### 54.6 Compatibilité

Agent d'avant ce lot : il refuse le manifeste (décodage strict, essai `internal/manifeste/suivi_test.go`) ; aucun ordre nouveau. Central d'avant ce
lot : il ignore `observability` et `loki`. Console : sans source, la page Suivi le dit.

Essais : Go `internal/manifeste/suivi_test.go`, `internal/suivi/suivi_test.go` (faux Prometheus, Loki, GlitchTip, Kuma, Umami ; adresse publique
refusée à la connexion ; `docker inspect` ; redirection non suivie ; masquage ; échappement LogQL) ; Go + Docker `KANTAMA_DOCKER=1 go test
./internal/suivi/ -run PileReelle -v` (vrais Prometheus, node_exporter, Loki) ; central `tests/test_suivi.py` ; console `lib/suivi.test.ts` ;
navigateur `console/outils/suivi_navigateur.mjs`.

## 55. Interrupteurs signés (lot N3)

Décisions : D327 à D333 (validées le 2026-11-18 par délégation du propriétaire). Code : agent `internal/manifeste/interrupteurs.go`,
`internal/central/interrupteurs.go` (lecture, bascule, inventaire) ; central `interrupteurs.py` ; console
`app/(console)/projets/[nom]/interrupteurs/page.tsx`.

### 55.1 Manifeste

```yaml
switches:
  - id: maintenance                               # ^[a-z][a-z0-9_-]{0,31}$, unique
    label: Site en maintenance                    # 1 à 80 caractères ; description : 300
    environments: [production]                    # vide : tous
    file: /var/lib/kaloumshop-urgence/maintenance  # témoin : présent = activé
  - id: inscriptions
    label: Inscriptions fermées
    on: inscriptions.fermer                       # actions DÉCLARÉES, sans paramètre requis ni garde
    off: inscriptions.ouvrir
    state: {service: api_core, command: [python, -m, app.ops, etat], timeout: 30s}   # dernière ligne : on/off, 1/0, true/false
```

`file` (chemin absolu, sans `..`, pas un dossier) **ou** `on` + `off` + `state` ; 20 interrupteurs au plus. Décodage strict : un agent
d'avant ce lot **refuse** un manifeste qui porte `switches`. Schéma : `spec/kantama.schema.json`.

### 55.2 Ordre `core.switch.set`

Présent dans la liste fermée seulement si `switches` est déclaré. Paramètres signés : `switch` (choix parmi les `id`) et `state` (`on` ou
`off`). Une passkey (`single`) : geste réversible et immédiat, comme un redémarrage ; une règle `min_signers` de la politique (§47) peut en
exiger davantage. **Pas un geste de secours** : un gel ou une plage horaire l'arrête (l'accès d'urgence, §50, peut le porter). Différable,
planifiable, étape de procédure possible.

| # | Ce que fait l'agent | Refus ou échec |
|---|---|---|
| 1 | avant le reçu : interrupteur déclaré, disponible dans l'environnement de l'ordre | reçu `refused` |
| 2 | lit l'état (témoin : `lstat`, un lien ou un dossier est une erreur ; actions : la commande `state` dans son service) | — |
| 3 | déjà dans l'état demandé : **rien n'est lancé**, résultat réussi (`gesture: aucun`) | — |
| 4 | témoin : `on` crée le fichier **vide** (`O_CREATE\|O_EXCL`, 0644) dans un dossier qui existe déjà (jamais créé), `off` le retire ; actions : lance l'action `on` ou `off` comme une action déclarée | état avant illisible (témoin) : rien n'est touché ; dossier absent ; action en échec |
| 5 | relit l'état | état relu différent de l'état voulu : échec |

Résultat signé : champs habituels (§6) et `switch: {id, wanted, before, after, gesture, read_error}` ; pour une action, `command`, `exit_code`,
`lines`, `tail`.

### 55.3 Inventaire « switches »

`[{id, label, description, environments, kind (file | actions), target (chemin du témoin, ou « on / off »), state (on | off | inconnu), error,
at}]`, relu à chaque inventaire (au démarrage, après chaque ordre, sur « Actualiser »).

### 55.4 Central

`interrupteurs.propres` (inventaire), `interrupteurs.bilan_propre` (`resultat.switch`) ; `GET /v1/projets/{nom}/interrupteurs`
(`interrupteurs`, `lu_le`, `pris_en_charge`, `droit`) ; à la préparation, 422 `{champ: "switch"}` pour un interrupteur non annoncé ou un
environnement où il ne se bascule pas (l'agent revérifie). Droit `interrupteurs` (toutes les formules).

### 55.5 Compatibilité

Agent d'avant ce lot : manifeste refusé (décodage strict) ; `core.switch.set` hors de sa liste fermée (reçu `refused`). Essais :
`internal/manifeste/interrupteurs_test.go`, `internal/ordre/interrupteur_test.go`, `internal/central/interrupteurs_test.go` ; central
`tests/test_interrupteurs.py` ; navigateur `console/outils/interrupteurs_navigateur.mjs`.

## 56. Notifications sortantes : Telegram, Slack, Discord, webhook (lot N4)

Décisions : D334 à D341 (validées le 2026-11-18 par délégation du propriétaire). Code : central `canaux.py` (appelé par
`webhooks.notifier`) ; console `app/(console)/alertes/reglages/Canaux.tsx`. L'agent n'est pas concerné.

### 56.1 Canaux

| Type | Saisie | Envoi (POST) | Refus à la saisie (422) |
|---|---|---|---|
| `telegram` | `jeton` du bot, `chat` | `https://api.telegram.org/bot<jeton>/sendMessage` `{chat_id, text, disable_web_page_preview}` | jeton hors `^[0-9]{5,15}:[A-Za-z0-9_-]{30,64}$`, discussion hors nombre / `@canal` |
| `slack` | `url` | l'URL `{text}` | hors `https://hooks.slack.com/services/…` |
| `discord` | `url` | l'URL `{content, allowed_mentions: {parse: []}}` (aucune mention) | hors `https://discord.com/api/webhooks/…` (ou `discordapp.com`) |
| `webhook` | `url` | l'URL, JSON `{id, type, at, texte, alerte: {id, projet, regle, titre, gravite, etat}}`, signé comme le webhook de l'espace (§9, `Kantama-Signature`) avec un secret **propre au canal**, montré une seule fois | adresse refusée par la règle du webhook de l'espace (https, publique, revérifiée avant chaque envoi) |

Table `canaux` : l'adresse (`jeton`/`chat`, `url`, `secret`) est **chiffrée** (AES-256-GCM, clé `KANTAMA_CANAUX_CLE`, 32 octets
base64url, jamais en base ; données associées : l'identifiant du canal) ; seule une forme masquée est rendue (« bot …saw0 · discussion
-100123 »). Sans clé : 503 à la création. L'adresse ne se modifie pas : on retire le canal et on en crée un autre.

Filtres : `projets` (vide : tous), `gravite_min` (`panne` par défaut, ou `alerte`), `resolues` (prévenir à la résolution), `actif` (pause).

### 56.2 Ce qui part

Événements `alerte.ouverte`, `alerte.aggravee`, `alerte.reveillee`, `alerte.resolue`, après la validation en base, en tâche de fond. Texte
**fixe** : `[<gravité> · <état>] <titre de l'alerte>` puis l'adresse de la page Alertes de la console. Jamais le détail d'une alerte (message
d'erreur d'une sonde, chiffres d'un coût), ni un journal, ni une valeur, ni un paramètre d'ordre. Aucune action ne se signe depuis un canal.

Débit : 10 messages par minute et par canal (fenêtre glissante) ; au-delà, l'alerte est comptée et le message suivant dit « (+N alertes non
envoyées) ». Délai 5 s, aucune redirection suivie. Dernier envoi, réussite et erreur gardés sur le canal.

### 56.3 Routes

`GET /v1/canaux` (tous les membres : canaux masqués, `limite`, `gestionnaire`, `chiffrement`) ; `POST /v1/canaux` (gestionnaire §38 ;
402 `canaux_notification` au-delà de la formule : 1 / 5 / illimité ; secret d'un webhook rendu une seule fois) ; `PUT /v1/canaux/{id}`
(libellé, filtres, pause) ; `DELETE /v1/canaux/{id}` ; `POST /v1/canaux/{id}/essai` (message d'essai fixe, compté dans le débit). Journal :
`canal.cree`, `canal.modifie`, `canal.retire`, `canal.essai`. Une limite de formule ne retire rien : les canaux existants continuent d'envoyer.

Essais : central `tests/test_canaux.py` (faux Telegram, Slack, Discord et webhook locaux, `outils/faux_canaux.py`) ; navigateur
`console/outils/canaux_navigateur.mjs`.

## 57. Hébergeur : Hetzner Cloud (lot N5)

Décisions : D342 à D347 (validées le 2026-11-18 par délégation du propriétaire). Code : agent `internal/connecteurs/hetzner.go`
(et `factice/hetzner.go`), `internal/manifeste/connecteurs.go` ; central `connecteurs.py` (fournisseur, gestes) ; console `Plateformes.tsx`
(générique, §17-§18).

Un connecteur du lot 6 (§14 à §18) de plus : `provider: hetzner`, API fixe `https://api.hetzner.cloud/v1`, jeton de projet (lecture, ou
lecture et écriture pour les snapshots) saisi dans Variables, jamais au central.

```yaml
connectors:
  - name: hebergeur
    provider: hetzner
    token: HCLOUD_TOKEN           # NOM de la variable (cible « hebergeur », dans son env)
    server: kaloum-shop-prod       # identifiant numérique ou nom : le SEUL serveur lu et touché
    costs: catalogue              # facultatif : prix mensuel catalogue du type de serveur
```

| Lecture (GET) | Section de l'inventaire |
|---|---|
| `/servers/{id}` ou `/servers?name=` (correspondance exacte du nom) | `server` : état (`running` ok ; `off` panne ; autres alerte), type, vCPU, RAM, disque, centre, IPv4, protection, fenêtre de sauvegarde, trafic sortant / inclus ; geste proposé `core.hetzner.snapshot` |
| `/images?type=snapshot&sort=created:desc&per_page=50` | `snapshots` : seulement ceux dont `created_from.id` est le serveur déclaré (20 au plus) ; geste proposé `core.hetzner.snapshot_delete` pour un snapshot disponible |
| `/firewalls?per_page=50` | `firewall` (lecture seule) : règles des pare-feu appliqués au serveur (sens, protocole, port, nombre de plages d'adresses) |
| prix du type à l'emplacement du serveur (`costs: catalogue`) | coût du mois : `price_monthly.gross` en EUR, détail « prix catalogue, plafond de la facturation horaire ; sauvegardes et trafic non comptés » (Hetzner n'a pas d'API de facture) |

| Geste | Paramètres signés | Niveau | Ce que fait l'agent |
|---|---|---|---|
| `core.hetzner.snapshot` | `connector`, `description` (facultative, `[\p{L}\p{N} _.:/()-]{1,80}`) | une passkey | résout le serveur déclaré, `POST /servers/{id}/actions/create_image {type: snapshot, description, labels: {kantama: "1"}}` ; `ref` = image créée |
| `core.hetzner.snapshot_delete` | `connector`, `image` (`[0-9]{1,15}`) | **deux appareils**, partout ; `irreversible` | relit `GET /images/{image}` : refus si ce n'est pas un snapshot **créé depuis le serveur déclaré** ; sinon `DELETE /images/{image}` |

Aucun geste d'arrêt, de redémarrage, de reconstruction, de changement de type ni de suppression du serveur ; aucune modification du pare-feu.
Un geste à la fois par connecteur ; signé dans l'environnement du connecteur ; jeton requis (comme les autres connecteurs). Agent ancien :
manifeste refusé (`provider: hetzner`, `server` inconnus) ; `core.hetzner.*` hors de sa liste fermée. Budgets (§51) : `core.hetzner.snapshot`
est une action qui coûte (avertissement au-delà de 100 %).

Essais : Go `internal/connecteurs/hetzner_test.go` (faux Hetzner : nom et identifiant, snapshot d'un autre serveur jamais montré ni supprimé,
prix), `internal/ordre/interrupteur_test.go` (`TestOrdreHetznerEtAncienAgent`) ; central `tests/test_hetzner.py`.

## 58. Console de base de données en lecture seule (lot N6)

Décisions : D348 à D355 (validées le 2026-11-18 par délégation du propriétaire). Code : agent `internal/manifeste/bases.go` (bloc
`databases`, contrôle préalable `ControlerLecture`), `internal/lecturesql` ; central `bases.py` ; console `app/(console)/projets/[nom]/bases/page.tsx`.

### 58.1 Manifeste

```yaml
databases:
  - name: base
    service: postgres            # service compose (le conteneur postgres)
    database: kaloumshop
    user: kaloumshop_lecture      # idéalement un rôle sans droit d'écriture (GRANT SELECT seulement)
    env: production
    mask: [telephone, iban]      # en plus des motifs par défaut (password, secret, token, hash, otp, pin, api_key…)
    free: true                   # requêtes libres permises (toujours en lecture seule) ; défaut : déclarées seulement
    timeout: 10s                 # 1s à 60s
    queries:
      - {id: impayes, label: Commandes impayées depuis hier, sql: "select count(*) from orders where …"}
```

5 bases et 30 requêtes déclarées par base au plus ; chaque requête déclarée passe le contrôle préalable au chargement. Décodage strict :
un agent d'avant ce lot refuse le bloc.

### 58.2 Ce que fait l'agent

1. Base déclarée ; requête déclarée (par son `id`) **ou** requête libre si `free: true`.
2. Contrôle préalable (`ControlerLecture`) : une seule instruction (`;` hors chaînes et commentaires refusé), commençant par `SELECT`, `WITH`,
   `VALUES`, `TABLE` ou `EXPLAIN` (sans `ANALYZE`) ; ni barre oblique inverse (aucune méta-commande psql), ni chaîne dollar ; fonctions qui
   agissent hors transaction ou lisent le disque refusées (`pg_terminate_backend`, `pg_cancel_backend`, `pg_read_file`, `lo_export`, `dblink`,
   `set_config`, `pg_advisory_*`, `pg_notify`, `COPY`, `INTO`…).
3. `docker compose --project-directory … -f … --env-file … exec -T <service> psql -X -q -v ON_ERROR_STOP=1 --csv -U <user> -d <database>`
   avec, chacune par `-c` (jamais par l'entrée standard) : `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` ;
   `SET LOCAL statement_timeout = '<timeout>s'` ; `SET LOCAL idle_in_transaction_session_timeout = '30s'` ;
   `SELECT * FROM (<requête>) AS kantama_lecture LIMIT 501` (un `EXPLAIN` n'est pas enveloppé) ; `ROLLBACK`.
4. **La garantie est PostgreSQL** : dans une transaction READ ONLY, toute écriture est refusée, même cachée (`WITH x AS (DELETE … RETURNING *)`,
   `SELECT … FOR UPDATE`, `nextval`). Le contrôle préalable ne fait que refuser tôt et fermer ce qui agit hors transaction.
5. Sortie CSV : 500 lignes au plus (`truncated`), cellules de 500 caractères ; colonnes dont le nom contient un motif de `mask` (ou par défaut)
   remplacées par `••••` ; toute autre valeur passée au masquage des secrets (§8).

Réponse : `{"type": "sql", "id", "query", "columns", "rows", "masked_columns", "truncated", "duration_ms", "read_only": true}` ou `{error}`
(premier message d'erreur de PostgreSQL, masqué ; « délai de N s dépassé »). Inventaire `databases` : nom, service, base, utilisateur, env,
`free`, `timeout_s`, masques, requêtes déclarées (texte compris) ; jamais un mot de passe (psql se connecte par le socket local du conteneur).

### 58.3 Central

`GET /v1/projets/{nom}/bases` (bases annoncées, droit `console_sql`, `gestionnaire`) ; `POST /v1/projets/{nom}/bases/{base}/lecture`
`{requete}` ou `{sql}` : requête déclarée pour tout membre ; requête libre seulement si la formule le permet (`console_sql: libres`, sinon
402), si la base la permet (403) et par un gestionnaire (§38). Relayée à l'agent du projet (`sql_request`), délai = `timeout` + 25 s, réponse
jamais gardée. Journal `sql.lu` : projet, base, `requete` (id) ou `sql` (texte, 1 000 caractères), nombre de lignes, erreur oui/non, auteur —
jamais une valeur.

Essais : Go `internal/lecturesql/lecturesql_test.go` (contrôle préalable, commande, masquage, bornes, agent ancien) et, avec Docker,
`KANTAMA_DOCKER=1 go test ./internal/lecturesql/ -run Reel -v` (vrai PostgreSQL : écritures cachées refusées par PostgreSQL, table intacte,
délai, rôle sans accès) ; central `tests/test_bases.py`.

## 59. Conteneurs : arrêter, démarrer, mettre à l'échelle (lot N7)

Décisions : D356 à D361 (validées le 2026-11-18 par délégation du propriétaire). Code : agent `internal/manifeste/conteneurs.go`,
`internal/actions/actions.go` (`Conteneurs`), `internal/observation/topologie.go` (inspection) ; console Architecture.

### 59.1 Ordres du socle

Présents dès que le manifeste déclare un service compose avec ses fichiers ; une passkey chacun ; ni secours ni exemptés : un gel ou une plage
horaire les arrête (§47), une règle `min_signers` ou `deny` peut les viser ; différables, planifiables, étapes de procédure.

| Ordre | Paramètres signés | Commande de l'agent (argv) |
|---|---|---|
| `core.service.stop` | `service` (service compose déclaré) | `docker compose … stop <service>` |
| `core.service.start` | `service` | `docker compose … up --detach --no-deps --no-build <service>` |
| `core.service.scale` | `service` (déclarant `scale`), `replicas` (entier 0 à 20, **et** dans `scale.min`…`scale.max`, revérifié par l'agent) | `docker compose … up --detach --no-deps --no-build --scale <service>=<n> <service>` |
| `core.service.recreate` (niveau **double**, agent ≥ 1.3.1) | `service` (compose **sans** `build`) | `docker compose … pull <service>` (échec : rien n'est touché), puis `up --detach --no-deps --no-build --force-recreate <service>`, puis attente de l'état sain (5 min) ; la référence de dérive du service (conteneur, image, variables) suit l'ordre |

`docker compose …` : les fichiers compose et `env_file` déclarés (§8, D294, D295) ; tous doivent exister. `--no-deps` : aucun autre service
n'est touché ; `--no-build` : rien n'est reconstruit. Un geste à la fois par service (place `env/core.service/<service>`). Délai : celui d'un
redémarrage.

```yaml
services:
  - {name: celery_worker, kind: compose, compose: [base.yml, prod.yml], env_file: .env.prod, scale: {min: 1, max: 4}}
```

`scale` : `0 ≤ min ≤ max ≤ 20`, `max ≥ 1`, service compose seulement. Agent ancien : manifeste avec `scale` refusé (décodage strict) ; ordres
hors de sa liste fermée.

### 59.2 Lecture : ports, volumes, noms de variables

À chaque inventaire, `docker inspect` des conteneurs du projet (§27) ajoute à chaque conteneur de `topology.containers` : `ports`
(`0.0.0.0:443→443/tcp`, ou `5432/tcp` non publié), `mounts` (`volume <nom> → <destination> (rw)`, `bind <source> → <destination> (ro)`) et
`env_names` (les NOMS des variables de `Config.Env`, triés, 100 au plus ; **jamais une valeur** : seul ce qui précède `=` est gardé).

Essais : Go `internal/actions/conteneurs_test.go` (argv, bornes, refus sans rien lancer ; avec Docker : `KANTAMA_DOCKER=1 go test
./internal/actions/ -run ConteneursReel -v`), `internal/observation` (inspection sans valeur), `internal/ordre` (bornes signées, agent
ancien) ; central `tests/test_conteneurs.py`.

## 60. Fichiers de configuration (lot N8)

Décisions : D362 à D369 (validées le 2026-11-18 par délégation du propriétaire). Code : agent `internal/manifeste/fichiers.go`,
`internal/fichiers` (lecture, contrôle, écriture en place, test, rechargement, retour) ; central `fichiers.py` ; console
`app/(console)/projets/[nom]/fichiers/page.tsx`, `lib/fichiers.ts`, tiroir de l'ordre.

### 60.1 Manifeste

```yaml
config_files:
  - id: securite                                     # ^[a-z][a-z0-9_-]{0,31}$, unique
    label: En-têtes de sécurité (nginx)              # 1 à 80 caractères ; description : 300
    path: /opt/kaloum-shop/infra/nginx/securite.conf  # absolu, sans « .. », fichier ordinaire, 64 Kio au plus
    env: production                                  # où il se modifie (défaut : le premier environnement)
    test: {service: nginx, command: [nginx, -t], timeout: 30s}
    reload: {service: nginx, command: [nginx, -s, reload], timeout: 30s}
  - {id: geo, label: Plages Cloudflare, path: /opt/kaloum-shop/infra/nginx/cloudflare_geo.conf}   # sans test : lecture seule
```

20 fichiers au plus, chemins distincts ; `test` et `reload` ont la forme de `run` (argv dans un service déclaré, aucun shell,
paramètre interdit) ; `reload` exige `test`. Décodage strict : un agent d'avant ce lot **refuse** un manifeste qui porte
`config_files`. Schéma : `spec/kantama.schema.json`.

### 60.2 Lecture

Inventaire `config_files` : `[{id, label, description, path, env, editable, test, reload, size, sha256, modified_at, in_source, error}]`,
jamais le contenu ; `editable` = `test` déclaré ; `in_source` = sous `source.path`.

Demande `{"type": "config_request", "request": {"id", "file"}}` ; réponse `{"type": "config", "id", "file", "path", "content", "masked",
"sha256", "size", "modified_at", "editable"}` ou `{error}`. L'agent lit par `lstat` puis ouverture et comparaison (`SameFile`) :
lien, dossier, fichier spécial, plus de 64 Kio, binaire ou hors UTF-8 → erreur. `content` est masqué ligne à ligne (`actions.Masqueur` :
blocs PEM, motifs, valeurs des secrets) ; `masked` dit si une ligne a changé ; `sha256` est celui des octets réels ; `editable` est faux
si quelque chose a été masqué.

### 60.3 Ordre `core.config.apply`

Présent dans la liste fermée seulement si un fichier déclare `test`. Paramètres signés : `file` (choix parmi ces fichiers), `sha256`
(nouveau contenu) et `previous_sha256` (contenu lu), 64 caractères hexadécimaux, différents. Niveau : deux appareils dans un
environnement protégé (`prod…`), une passkey ailleurs. Ni différable, ni étape de procédure, ni geste de secours. Pièce jointe :
`attachment` du message `order` (base64url des octets exacts), comme `core.policy.set` (§47).

| # | Ce que fait l'agent | Refus ou échec |
|---|---|---|
| 1 | avant le reçu : fichier déclaré et modifiable, ordre dans l'environnement du fichier ; pièce jointe de SHA-256 `sha256`, UTF-8 sans octet nul, 64 Kio au plus, sans `••••` ; fichier actuel de SHA-256 `previous_sha256` | reçu `refused`, rien n'est écrit |
| 2 | relit le fichier et revérifie `previous_sha256` ; garde l'ancien contenu dans `<dossier>/config/<id>/<heure>-<ordre>.avant` (0600, les 10 derniers) | échec, rien n'est écrit |
| 3 | écrit **en place** : `lstat`, ouverture `O_WRONLY\|O_TRUNC` sans création, même fichier, écriture, `fsync` | échec |
| 4 | lance `test` | code non nul ou délai : ancien contenu remis en place, **rien n'est rechargé**, échec |
| 5 | lance `reload` (s'il est déclaré) | code non nul : ancien contenu remis et rechargé, échec |
| 6 | relit l'empreinte | différente de `sha256` : échec |

Résultat signé : champs habituels (§6), `target` (« fichier <chemin> ») et `config: {id, path, before, wanted, after, size, test, reload,
restored, phase}` ; `test` et `reload` : `{command, exit_code, tail, error}` (dernières lignes masquées) ; `phase` : `checked`, `written`,
`tested`, `reloaded` ou `restored`. Un geste à la fois par fichier (place `env/core.config/<id>`).

### 60.4 Central

`GET /v1/projets/{nom}/fichiers` (`fichiers`, `lu_le`, `pris_en_charge`, `annonce`, `droit`, `formule`) ; `POST
/v1/projets/{nom}/fichiers/{id}/lecture` relaie `config_request` (25 s), rend la réponse de l'agent sans la garder, journal `config.lu`
(projet, fichier, chemin, masqué, auteur ; jamais le contenu) ; `POST /v1/projets/{nom}/fichiers/{id}/modification` `{contenu,
precedent_sha256}` : 402 `fichiers_config` hors formule (Solo), 422 pour un fichier sans test, un contenu avec `••••`, inchangé ou de
plus de 64 Kio, 409 si l'empreinte annoncée par l'inventaire n'est plus celle lue ; prépare l'ordre (pièce jointe dans
`ordres.piece_jointe`) et rend la vue du tiroir avec `fichier_joint: {octets}` (aussi dans `GET /v1/ordres/{id}`). La préparation
générique refuse `core.config.apply` (422).

### 60.5 Compatibilité

Agent d'avant ce lot : manifeste refusé (décodage strict) ; `core.config.apply` hors de sa liste fermée (reçu `refused`). Essais : Go
`internal/manifeste/fichiers_test.go`, `internal/fichiers/fichiers_test.go` (refus avant le reçu, écriture en place, test refusé,
rechargement en échec, masquage, lien jamais suivi) et, avec Docker, `KANTAMA_DOCKER=1 go test ./internal/fichiers/ -run NginxReel -v`
(vrai nginx, fichier monté seul : refusé par `nginx -t` puis remis ; accepté, vu par le conteneur et rechargé) ;
`internal/ordre/interrupteur_test.go` (`TestOrdreFichierConfigEtAncienAgent`) ; central `tests/test_fichiers.py` ; navigateur
`console/outils/fichiers_navigateur.mjs`.

## 61. Sécurité de l'hôte (lot N9)

Décisions : D370 à D375 (validées le 2026-11-18 par délégation du propriétaire). Code : agent `internal/securite` ; central
`securite.py` (migration `f4b8d2a6c9e1` : `agents.securite`, `agents.securite_le`) ; console `app/(console)/projets/[nom]/serveur/Securite.tsx`,
`lib/securite.ts`.

### 61.1 Ce que l'agent lit (sans commande)

Sous la racine `--hote-racine` (§53). Intervalle `--securite` (10 min par défaut, 0 : aucun relevé) ; un relevé part aussi sur
« Actualiser » (`refresh`).

| Section | Fichiers | Ce qui part |
|---|---|---|
| `updates` | `/var/lib/update-notifier/updates-available` ; `/var/lib/apt/periodic/update-success-stamp` (date) | `pending`, `security` (« N updates can be applied immediately », « N of these updates are standard security updates », et les anciennes formes « N packages can be updated », « N updates are security updates »), `computed_at`, `lists_updated_at` |
| `reboot` | `/run/reboot-required` (puis `/var/run/…`), `.pkgs` | `required`, `since` (date du fichier), `packages` (20 noms au plus) |
| `ssh` | fin de `/var/log/auth.log` (ou `/var/log/secure`), 512 Kio | `accepted` (20 plus récentes : `user`, `method`, `from` tronquée, `at`), `accepted_count`, `failed` (lignes `Failed … for <utilisateur existant>` et `Invalid user`), `failed_sources` (plages distinctes), `window_from` |
| `ssh` | `/etc/ssh/sshd_config`, `Include` | `permit_root_login`, `password_authentication`, `kbd_interactive_authentication`, `defaults` (mots-clés non écrits) |
| `firewall` | `/etc/ufw/ufw.conf`, `/etc/ufw/user.rules`, `/etc/ufw/user6.rules` (lignes `### tuple ###`) | `enabled`, `rules` (50 : `action`, `proto`, `port`, `from` = partout / restreint, `ipv6`, `direction`) |

Heures : ISO 8601 (rsyslog récent) ou syslog (`Nov 18 14:02:11`, année courante, l'année d'avant si la date tombe dans l'avenir,
fuseau du serveur). Adresses : `Tronquer` (IPv4 → `a.b.c.0/24`, IPv6 → `/48`, autre chose → « nom d'hôte »). Chaque section a
`known` et, sinon, `reason`.

Message : `{"type": "host_security", "report": {at, updates, reboot, ssh, firewall}}`, transitoire (pas dans la file persistante, §46).

### 61.2 Central

`securite.recevoir` : relevé nettoyé (`propre` : bornes, une adresse qui n'a pas la forme tronquée devient « masquée », champs inconnus
écartés), gardé dans `agents.securite`. Règle d'alerte `securite`, sujets `securite:<agent>:maj` (mises à jour de sécurité en attente),
`:redemarrage` (requis depuis 7 jours ou plus), `:ssh_root` (`PermitRootLogin yes` et `PasswordAuthentication yes`), gravité
`alerte`, résolus (cause `releve`) au relevé qui ne les montre plus. `GET /v1/projets/{nom}/securite` : `releve`, `recu_le`, `droit`
(`securite_hote`), `seuil_redemarrage_j`.

### 61.3 Compatibilité

Aucun ordre, aucun bloc de manifeste : un agent d'avant ce lot n'envoie pas de relevé (la console dit « aucun relevé »). Essais :
Go `internal/securite/securite_test.go` (racines d'exemple, et le relevé réel d'un vrai Linux) ; central `tests/test_securite.py` ;
navigateur `console/outils/securite_navigateur.mjs`.

## 62. DNS attendus (lot N10)

Décisions : D376 à D380 (validées le 2026-11-18 par délégation du propriétaire). Code : agent `internal/manifeste/dns.go`, `internal/dns` ;
central `dns.py` (migration `a5c1e9f3b7d2` : `agents.dns`, `agents.dns_le`) ; console `app/(console)/projets/[nom]/dns/page.tsx`, `lib/dns.ts`.

### 62.1 Manifeste

```yaml
dns:
  resolver: 1.1.1.1                     # facultatif : adresse IP (port 53 par défaut) ; absent : le résolveur du serveur
  records:                              # 1 à 50
    - {name: kaloumshop.example, type: MX, expect: [route1.mx.cloudflare.net, route2.mx.cloudflare.net, route3.mx.cloudflare.net]}
    - {name: kaloumshop.example, type: TXT, contains: "v=spf1 include:_spf.mx.cloudflare.net"}
    - {name: kaloumshop.example, type: A, within: [188.114.96.0/20, 104.16.0.0/13]}
```

`name` : nom de domaine (minuscules, `_` permis dans un libellé, point final ignoré) ; `type` : `A`, `AAAA`, `CNAME`, `MX`, `TXT`, `NS` ; une
paire (nom, type) une seule fois ; **une** attente : `expect` (1 à 20 valeurs ; adresses de la bonne famille pour A/AAAA), `within` (A,
AAAA : 1 à 20 plages CIDR de la bonne famille) ou `contains` (TXT, 255 caractères). Décodage strict : un agent d'avant ce lot **refuse**
le bloc `dns`.

### 62.2 Ce que fait l'agent

Toutes les `--dns` (10 min par défaut ; 0 : sur « Actualiser » seulement) et à chaque `refresh`, il résout chaque enregistrement (5 s
chacun) : `A`/`AAAA` par `LookupIP` (`ip4`/`ip6`), `CNAME`, `MX` (`<préférence> <hôte>`), `TXT`, `NS` ; noms en minuscules, sans point final ;
20 valeurs de 255 caractères au plus. Comparaison : `expect` → `missing` (attendues absentes) et `extra` (résolues non attendues), conforme
si les deux sont vides (MX, NS : sur l'hôte) ; `within` → `extra` = adresses hors des plages, conforme si au moins une adresse et aucune
hors plage ; `contains` → conforme si un TXT contient le texte. Échec : `error` (« aucun enregistrement de ce type, ou domaine introuvable
(NXDOMAIN) », « le résolveur n'a pas répondu à temps »…), non conforme.

Message : `{"type": "dns_report", "report": {at, resolver, records: [{name, type, mode, expected, values, ok, error, missing, extra}]}}`,
transitoire.

### 62.3 Central

`dns.recevoir` : relevé nettoyé (types et modes connus, bornes), gardé dans `agents.dns`. Règle d'alerte `dns`, sujet
`dns:<agent>:<nom>:<type>`, gravité `alerte`, titre « DNS <nom> <type> différent de l'attente » ou « … introuvable », détail (ce qui manque,
ce qui est en trop ou hors des plages) ; résolue (cause `retour`) à la première résolution conforme, fermée (cause `retiree`) quand
l'enregistrement n'est plus déclaré. `GET /v1/projets/{nom}/dns` : `releve`, `recu_le`. Pas de drapeau de formule.

### 62.4 Compatibilité

Agent d'avant ce lot : manifeste refusé (décodage strict) ; aucun ordre nouveau. Essais : Go `internal/dns/dns_test.go` (comparaisons,
écarts, refus du bloc, agent ancien, `localhost` réel) ; central `tests/test_dns.py` ; navigateur `console/outils/dns_navigateur.mjs` (faux
serveur DNS local en UDP).

## 63. Tableaux enregistrés (lot N11)

Décisions : D381 à D385 (validées le 2026-11-18 par délégation du propriétaire). Code : central `tableaux.py` (migration `b8d4f2a7c1e5` :
table `tableaux`) ; console `app/(console)/projets/[nom]/tableaux/page.tsx`, `lib/tableaux.ts`. L'agent n'est pas concerné.

### 63.1 Table et routes

`tableaux` : `id` (`tab_…`), `espace_id`, `projet`, `nom` (80), `fenetre` (3 600, 21 600, 86 400 ou 604 800 s), `panneaux` (JSON :
`[{titre, series: [{cle, etiquette}]}]`, 12 panneaux, 1 à 4 séries), `cree_le`, `cree_par`, `maj_le`.

| Route | Effet |
|---|---|
| `GET /v1/projets/{nom}/tableaux` | `tableaux`, `series` (catalogue : `{cle, etiquette, libelle, unite}` des séries gardées dans `mesures` pour ce projet sur 8 jours, clés `h_*` sauf `h_disk_o`, `prom`, `sonde`), `limite`, `usage` (tableaux de l'espace), `fenetres` |
| `POST /v1/projets/{nom}/tableaux` `{nom, fenetre, panneaux}` | 402 `tableaux` au-delà de la formule (3 en Solo) ; 422 pour une fenêtre hors liste ou une série hors du catalogue ; journal `tableau.cree` |
| `PUT /v1/projets/{nom}/tableaux/{id}` | mêmes contrôles, sans limite ; journal `tableau.modifie` |
| `DELETE /v1/projets/{nom}/tableaux/{id}` | 204 ; journal `tableau.retire` |
| `GET /v1/projets/{nom}/tableaux/{id}/donnees[?fenetre=]` | `debut`, `fin`, `pas`, `panneaux: [{titre, series: [{cle, etiquette, libelle, unite, valeurs (60, null = aucun point)}]}]` |

Libellés : hôte (« Processeur », « Disque / »…), PromQL (libellé et unité de la requête déclarée, lus dans le dernier relevé de la pile de
suivi), sonde (« Sonde <service> · latence », ms).

Essais : central `tests/test_tableaux.py` ; console `lib/tableaux.test.ts` ; navigateur `console/outils/tableaux_navigateur.mjs` (agent Linux
en conteneur, vrai `/proc`).

## 64. Procédures proposées par les alertes (lot N12)

Décisions : D386 à D389 (validées le 2026-11-18 par délégation du propriétaire). Code : central `runbooks.py` (migration `c3e7a1d9f5b4` :
table `runbooks`), `routes_surveillance.py` (`GET /v1/alertes`) ; console `app/(console)/alertes/reglages/Runbooks.tsx`, page Alertes, page
Procédures (`?voir=<id>&preparer=1`). L'agent n'est pas concerné : la procédure reste `core.procedure.run` (§48), signée et revérifiée.

### 64.1 Liens

`runbooks` : `id` (`rbk_…`), `espace_id`, `projet`, `regle`, `motif` (facultatif, 80), `procedure` (48), `cree_le`, `cree_par`.

| Route | Effet |
|---|---|
| `GET /v1/runbooks` | `runbooks` (avec `label` et `annoncee`), `regles` (nom → libellé), `procedures` (par projet : celles de l'inventaire `procedures` de son agent), `gestionnaire` |
| `POST /v1/runbooks` `{projet, regle, motif?, procedure}` | gestionnaire (§38) ; 422 pour une règle inconnue, un projet sans agent, une procédure non annoncée ; 100 par espace ; journal `runbook.cree` |
| `DELETE /v1/runbooks/{id}` | gestionnaire ; journal `runbook.retire` |

### 64.2 Proposition

`GET /v1/alertes` ajoute à chaque alerte `procedure_proposee` : `null`, ou `{runbook, projet, procedure, label}` pour une alerte **active**
(ouverte, prise, en sommeil) dont le projet et la règle correspondent à un lien, et dont le titre contient le motif s'il y en a un (casse
ignorée) ; les liens au motif le plus long passent d'abord ; la procédure doit être **encore annoncée** par l'agent. Aucun ordre n'est
créé : la console mène à `/projets/<projet>/procedures?voir=<id>&preparer=1`, qui ouvre le formulaire de préparation (paramètres libres,
environnement) ; l'ordre suit ensuite le chemin habituel (§48 : relecture, signatures, revérification par l'agent).

Essais : central `tests/test_runbooks.py` ; navigateur `console/outils/runbooks_navigateur.mjs`.

## 65. Mise à jour signée de l'agent (core.agent.update)

Ordre du socle, déclaré par tout agent depuis la version **1.8.0**, une passkey :

```json
{"action": "core.agent.update", "params": {"version": "1.8.1", "sha256": "<SHA-256 du binaire pour CE système>"}}
```

- La console lit `/telecharger/dernier.json` (production/publier-agent.sh) et prend l'empreinte du fichier qui
  correspond au système annoncé par l'agent (`linux/amd64` → `kantama-linux-amd64`). L'empreinte fait partie de
  l'ordre **signé** : le central ne peut ni choisir le fichier ni le modifier.
- L'agent refuse la version qu'il a déjà ; télécharge `<central>/telecharger/<version>/kantama-<os>-<arch>` (200 Mo
  au plus) dans un fichier temporaire du dossier du binaire ; refuse des octets dont l'empreinte diffère ; essaie le
  nouveau binaire (`agent version` doit répondre la version, `agent manifeste <kantama.yaml en place>` doit réussir) ;
  met l'ancien de côté (`kantama.<ancienne version>`) et le nouveau à sa place. Tout refus laisse le binaire intact.
- **Binaire partagé** par plusieurs agents (plusieurs services, un fichier) : si le binaire sur le disque a déjà
  l'empreinte signée, l'agent ne télécharge rien et se relance.
- Dossier du binaire non modifiable par l'agent (installé par root dans `/usr/local/bin`) : refus expliqué ; relancer
  le script d'installation.
- Résultat signé : `agent_update = {from, to, sha256, binary, previous, download}`, `effect: "agent_restarting"`.
  L'agent attend au plus 10 s l'accusé du résultat (déjà écrit dans sa file persistante), puis se relance : `exec`
  sur place sous Linux et macOS (même PID, le superviseur ne voit rien), arrêt (code 3) sous Windows. Le nouvel
  agent se reconnecte et annonce sa version.
- Retour arrière : remettre `kantama.<ancienne version>` à la place du binaire et relancer le service.

## 66. Reconnaissance des déploiements (origine d'une dérive)

Agent 1.9.0. Un avis `kind: drift` d'ouverture sur un service compose (`compose/<service>` : `image`, `container`,
`restart`, `env`, `unknown`) ou sur un fichier du dossier d'un projet compose (`compose-file/<chemin>` : `content`) porte,
quand l'agent la constate, l'**origine** du changement :

```json
"origin": {"kind": "git", "project": "kaloum-shop", "dir": "/opt/kaloum-shop", "commit": "<40 hex>",
           "branch": "origin/develop", "title": "…", "committed_at": 1797070000}
```

- L'agent lit les étiquettes Docker du conteneur (`com.docker.compose.project`, `…project.working_dir`), puis, dans ce
  dossier et en lecture seule (`GIT_OPTIONAL_LOCKS=0`, `core.fsmonitor=false`, aucune invite) : `rev-parse HEAD`, la
  branche suivie (`<source.remote>/<source.branch>` si le dossier est le clone du bloc `source`, sinon `@{u}`),
  `merge-base --is-ancestor HEAD <branche>`, `status --porcelain --untracked-files=no`, date et titre du commit.
- `kind: "git"` (reconnu) : copie propre, commit sur la branche, conteneur démarré après le commit. Sinon
  `kind: "compose"` et `reason` (pas de dépôt, dépôt d'un autre compte, fichiers suivis modifiés, commit absent de la
  branche, conteneur plus ancien que le commit, Git indisponible).
- Service non reconstruit au dernier déploiement (conteneur démarré avant le commit courant) : l'agent lit le reflog
  de HEAD (`reflog --date=unix --format='%H %gd' -n 200 HEAD`), prend le commit en place au démarrage du conteneur, et
  le reconnaît s'il est sur la branche suivie et antérieur au démarrage : `kind: "git"`, `"earlier": true` (agent 1.9.1).
- L'origine est **hors empreinte** : `observed` (ce que `core.drift.accept` désigne) ne change pas. Un changement
  d'origine pour le même état observé renvoie l'avis.
- Central : origine bornée (`origine_propre`), gardée sur la dérive (`derives.origine`) ; `kind: git` sans commit ou avec
  une réserve est ramené à `compose`. Groupe : `git:<commit>`, sinon `compose:<projet compose>`. Une alerte par groupe
  (`deploiement:<agent>:<groupe>`, règle `derive`) remplace celles des écarts (cause `regroupee`) ; titre et compte mis à
  jour ; résolue quand le dernier écart du groupe se ferme. `GET /v1/projets/{nom}/derive` rend `deploiements`
  (reconnus d'abord) et `origine` / `deploiement` sur chaque dérive.
- Rien ne change à l'acceptation : un ordre `core.drift.accept` (deux appareils) qui désigne les écarts du groupe.

## 67. Sondes extérieures (le central vu d'Internet)

Les sondes de l'agent partent du serveur. Une sonde extérieure est faite par le **central** vers une adresse publique
du projet : elle voit ce que voient les visiteurs, et reste mesurée quand l'agent ou son serveur est tombé. Aucun ordre,
rien d'exécuté sur le serveur ; l'agent n'est pas concerné (aucune version requise).

- Table `sondes_externes` (espace, projet, `url`, `nom`, `attendu`, `mot_cle`, `intervalle` 60–3600 s, `active`, dernier
  état : `ok`, `code`, `latence_ms`, `erreur`, `echecs`, `depuis`, `derniere`, `cert_expire_le`, `recentes` = 60 dernières
  mesures `[at, ok, latence]`). 10 par projet.
- Routes (session de la console) : `GET /v1/projets/{nom}/exterieur` (sondes, `max`, `suggestions` = domaines dont l'agent
  relève le certificat, état de l'agent) ; `POST` (201), `PUT …/{id}`, `DELETE …/{id}` (204) : propriétaire ou membre
  qui signe partout (`exiger_gestionnaire`), inscrits au journal (`sonde_externe.ajoutee|modifiee|retiree`) ;
  `POST …/{id}/essai` : une mesure tout de suite, enregistrée comme les autres.
- Garde-fou, à l'enregistrement ET à chaque mesure : `http`/`https`, port 80, 443, 8080 ou 8443, pas d'identifiants dans
  l'adresse, 500 caractères ; toutes les adresses résolues publiques (`is_global`, ni privée, ni locale, ni réservée) ;
  aucune redirection suivie (un 30x est une réponse comme une autre) ; délai 10 s ; 8 mesures simultanées. Le corps n'est
  lu (256 Kio au plus) que pour chercher `mot_cle`, jamais gardé. Réglage `sondes_ext_reseau_local` : essais seulement.
- Mesure réussie : code dans `attendu` (`200-399`, `200,301-302`…) et `mot_cle` trouvé. Échéance du certificat lue sur
  la connexion TLS de la mesure.
- Boucle : tâche de fond à part (`sondes_ext_s`, 15 s), mesure les sondes dont l'intervalle est écoulé.
- Règle `sonde_externe` : clé `sonde_ext:<id>`, **panne** à 2 échecs de suite ; le détail donne l'état de l'agent du
  projet (`muet` : serveur ou réseau sans doute coupé ; `connecte` : injoignable d'Internet) ; résolue à la première
  mesure réussie (`retour`), à la pause (`manuelle`), au retrait (`retiree`). Clé `sonde_ext_cert:<id>` : alerte à
  `cert_alerte_j`, panne à `cert_panne_j` ; résolue au renouvellement (`renouvele`).
- Exception assumée au principe « le central ne résout rien lui-même » (§62) : c'est le regard de l'extérieur.

## 68. Entretiens planifiés (alertes en sommeil pendant une intervention)

Une plage annoncée pour un projet. Rien n'est envoyé à l'agent, rien n'est fait sur le serveur ; seul le central change
la naissance des alertes de ce projet.

- Table `entretiens` (espace, `projet`, `debut`, `fin`, `termine_le`, `motif`, auteur). Durée 24 h au plus ; début 90 jours
  à l'avance au plus (un début passé commence tout de suite) ; 20 entretiens non finis par projet.
- Routes (session de la console) : `GET /v1/entretiens` (en cours, à venir, et ceux des 30 derniers jours, avec le nombre
  d'alertes endormies) ; `POST /v1/entretiens` (201) ; `PUT /v1/entretiens/{id}` (`fin`, `motif`, tant qu'il n'est pas
  fini) ; `POST /v1/entretiens/{id}/terminer` (fin anticipée, ou annulation s'il n'a pas commencé). Propriétaire ou membre
  qui signe partout ; journal `entretien.planifie|modifie|termine|annule`.
- `surveillance.ouvrir` : pour une alerte NOUVELLE dont le projet a un entretien en cours (`debut ≤ t < fin`, non
  terminé), état `sommeil`, `sommeil_jusqua = fin + 300`, `donnees.entretien = <id>` ; l'événement `alerte.ouverte` est
  inscrit au journal (avec `entretien`) mais ne part ni au webhook, ni aux téléphones, ni par SMS, ni aux canaux.
  Aggravation pendant la plage : même silence. Résolution d'une alerte encore endormie par l'entretien : silencieuse.
- Jamais en sourdine : `signalement`, `urgence`, `faille`, `securite`, `budget`, `anomalie_cout`, et `derive` en
  `panne`. Une alerte déjà active avant la plage n'est pas touchée. Une alerte sans projet n'est jamais concernée.
- Fin : la boucle des réveils réveille les alertes à `sommeil_jusqua` (`alerte.reveillee`, `raison: fin_entretien`) ;
  prolonger recale leur échéance, terminer la ramène à maintenant.

## 69. Premier démarrage (une seule adresse, secrets générés)

(D416) Un central auto-hébergé démarre avec **un seul réglage** :

- `KANTAMA_ADRESSE` — l'origine publique de Kantama (`https://kantama.maison.fr`, ou `http://localhost:8190` pour un
  essai sur le poste). En découlent, sauf s'ils sont posés explicitement : `KANTAMA_RP_ID` (nom d'hôte), `KANTAMA_ORIGINES`
  (cette origine), `KANTAMA_COOKIE_SECURISE` (vrai en https), `KANTAMA_URL_CONSOLE`, `KANTAMA_URL_PUBLIQUE` et
  `KANTAMA_URL_RECEPTION` (cette origine). Une adresse avec un chemin, une requête ou sans schéma http/https est refusée
  au démarrage. Changer l'adresse change le RP ID : les passkeys déjà créées ne marchent plus (comme pour `KANTAMA_RP_ID`).
- `KANTAMA_DONNEES` (facultatif, ex. `/data`) — dossier persistant. Les secrets internes absents de l'environnement
  (`canaux_cle`, `sso_cle` : 32 octets en base64url) y sont créés au premier démarrage, dans `secrets.json` (droits
  0600, écriture atomique), puis relus aux démarrages suivants. Une clé posée dans l'environnement n'est jamais remplacée
  ni recopiée dans le fichier. Perdre ce fichier rend illisibles les canaux et les secrets SSO déjà enregistrés : il fait
  partie des sauvegardes du volume.
- Le back-office d'exploitant reste désactivé tant que `KANTAMA_OPERATEURS` est vide (toutes ses routes : 404).
- Les identifiants de fournisseurs (Nimba, Expo, S3…) ne sont jamais générés : sans eux, la fonction concernée le dit.
