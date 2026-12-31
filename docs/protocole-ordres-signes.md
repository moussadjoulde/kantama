# Protocole des ordres signés — v1

## Enveloppe transmise à l'agent

```json
{
  "order": "<base64url des octets exacts de l'ordre>",
  "approvals": [
    {
      "credential_id": "<base64url>",
      "authenticator_data": "<base64url>",
      "client_data_json": "<base64url>",
      "signature": "<base64url>"
    }
  ]
}
```

## Ordre (les octets signés)

```json
{
  "v": 1,
  "id": "0f6c…",
  "agent": "a1b2c3d4e5f60718",
  "project": "kaloum-shop",
  "env": "production",
  "action": "payments.retry",
  "params": { "reference": "PAY-1042" },
  "issued_at": 1794300000,
  "expires_at": 1794300300,
  "nonce": "<base64url, ≥ 16 octets>"
}
```

- `id` : unique, 16 à 64 caractères `[A-Za-z0-9_-]`.
- `agent` : empreinte de l'agent destinataire.
- `issued_at`, `expires_at` : secondes Unix ; `expires_at` au plus 300 s après `issued_at`. Exceptions : `core.space.close` (fermeture de l'espace à la résiliation, protocole central ↔ agent §42), jusqu'à 31 jours ; un ordre **en différé** (ci-dessous), jusqu'à 72 h.
- `deferred` (facultatif, lot G) : `true` = ordre **en différé**, valable jusqu'à 72 h (`expires_at − issued_at ≤ 259 200`). Absent : 5 minutes. Jamais `false`.
- `steps` (lot J, `core.procedure.run` seulement) : les étapes **exactes** d'une procédure, dans l'ordre, `[{action, params}]` (ci-dessous).
- `not_before` (facultatif, lot J) : heure signée d'un ordre **planifié** (secondes Unix) ; exige `deferred: true` et
  `not_before ≥ issued_at`, `not_before < expires_at ≤ not_before + 3 600` (fenêtre d'exécution).
- `emergency` (facultatif, lot L) : ordre **d'urgence** `{"reason": "…", "not_before": T}` : justification signée (10 à 300 caractères) et fin
  du délai de carence ; `issued_at ≤ T ≤ issued_at + 86 400`, `T < expires_at ≤ T + 3 600` (ci-dessous).
- Champs inconnus : **refusés**.

## Défi WebAuthn

```
défi = SHA-256( "kantama/ordre/v1" ‖ 0x00 ‖ octets_de_l_ordre )
```

Le préfixe sépare les domaines : une signature d'ordre ne peut pas servir ailleurs (connexion, etc.).

## Vérifications de l'agent, dans l'ordre

1. Décodage de l'enveloppe et de l'ordre (JSON strict).
2. `v = 1`, `agent` = sa propre empreinte.
3. Dates : `issued_at` ≤ maintenant + 30 s ; `expires_at` > maintenant ; durée ≤ 300 s ; `issued_at` ≥ démarrage de l'agent. `core.space.close` échappe aux deux dernières règles (il ne fait que retirer du pouvoir) ; son rejeu est borné par l'état écrit sur le disque de l'agent (`espace.json` : une fermeture signée avant la dernière réouverture est refusée). Lot G : un ordre `deferred: true` y échappe aussi (durée ≤ 72 h, pas de règle de démarrage) ; son action doit être **différable** d'après le manifeste de l'agent (ci-dessous), et l'agent doit tenir le registre écrit des ordres vus (étape 8), sinon refus. Un ordre remis **par fichier** n'est accepté que s'il est en différé ou s'il est `core.space.close`.
   Lot J : un ordre `not_before` exige `deferred` et la fenêtre ci-dessus ; par fichier, il est refusé.
   Lot L : un ordre `emergency` n'est ni en différé, ni planifié, ni une procédure ; par fichier, il est refusé ; il échappe à la durée de 300 s
   et à la règle de démarrage (carence + fenêtre, registre écrit obligatoire) ; avant `emergency.not_before` (heure de l'agent), il est refusé.
4. `project` et `env` connus, `action` dans la liste fermée (socle + `kantama.yaml`). Lot J : `core.procedure.run` vise une procédure
   de **son** manifeste, disponible dans `env` ; `steps` sur une autre action : mal formé.
5. Paramètres validés contre la déclaration de l'action (type, obligatoire, motif, bornes, choix, longueur). Paramètres inconnus refusés.
6. Signatures : chaque assertion doit venir d'une passkey **de la liste de confiance locale** :
   - `clientDataJSON.type = "webauthn.get"`, `challenge` = défi, `origin` ∈ origines autorisées (comparaison exacte avec
     la politique épinglée : console `https://…`, app iOS `https://<rp_id>`, app Android
     `android:apk-key-hash:<SHA-256 du certificat>`, voir `protocole-central-agent.md` §33), pas `crossOrigin` ;
   - `rpIdHash` = SHA-256(rpId épinglé) ; bits UP et UV obligatoires ;
   - domaine personnalisé (lot E, `protocole-central-agent.md` §43) : une passkey de la liste qui porte `rp_id` est
     vérifiée contre **son** domaine (`rpIdHash` = SHA-256(`rp_id`), `origin` ∈ origines de ce domaine), qui doit avoir
     été ajouté par l'ordre signé `core.rp.add` ; sans `rp_id`, contre la politique épinglée, qui ne change jamais ;
   - signature ES256 (P-256) ou RS256 sur `authenticatorData ‖ SHA-256(clientDataJSON)`.
7. Niveau : `single` → 1 passkey valide ; `double` → **2 passkeys distinctes** valides. Une action du
   socle peut avoir un niveau propre à un environnement (lot 5 : `core.secrets.apply`).
   Équipe (lot B, `protocole-central-agent.md` §38-§39) :
   - **rôle** : chaque passkey appartient à un membre (`member` dans la liste de confiance ; absent = le
     propriétaire, qui signe partout). Une passkey d'un membre qui n'est pas signataire dans `env` fait
     **refuser l'ordre**, même si toutes les signatures sont valides. Pour la confiance de l'agent
     (`core.trust.*`, `core.member.*`, `core.space.*`, `core.rp.*`, et depuis le lot I `core.freeze.*`, `core.policy.*`), seules comptent les passkeys du propriétaire ou d'un membre
     signataire dans **tous** les environnements du manifeste ;
   - **membres distincts** : une action déclarée avec `signers: N` (ou `{env: N}`) exige N membres
     distincts (deux appareils d'un même membre en font un), et max(niveau, N) passkeys distinctes.
7 bis. Politique de l'agent (lot I, `protocole-central-agent.md` §47) : à l'heure de l'agent, un ordre authentique est refusé
   pendant un gel de son environnement, hors des plages horaires de son environnement (fuseau de la politique), ou s'il est
   interdit par une règle ; une règle `min_signers` ajoute des membres distincts exigés. Jamais jugés : la gouvernance, l'état
   du projet ; toujours permis : les gestes de secours. Politique illisible : refus, sauf gouvernance et secours. Lot J : une procédure est
   jugée étape par étape (une seule refusée : toute la procédure, avant la première étape) ; un ordre planifié dont l'heure n'est pas venue
   n'est pas jugé à sa réception mais à son heure. Lot L : un ordre d'urgence est jugé par la section `emergency` de la politique (ci-dessous) ;
   seules les règles qu'elle désigne (gel, plages, `deny`) sont franchies ; une opposition signée (`core.emergency.veto`) le fait refuser.
7 ter. Procédure (lot J) : après les signatures, les étapes signées doivent être exactement celles de la procédure de l'agent (même
   empreinte `procedure_sha256`, même nombre, même action à chaque rang, paramètres fixés égaux, paramètres choisis valides) ; niveau et
   membres = ceux de l'étape la plus exigeante.
8. Anti-rejeu : `id` mémorisé jusqu'à son expiration ; un second passage est refusé. Lot G : l'`id` de chaque ordre accepté est inscrit **sur le disque** (`ordres-vus/<id>`, création exclusive) jusqu'à son expiration + 10 min, partagé entre la connexion et `kantama agent appliquer` ; il survit au redémarrage ; registre illisible ou impossible à écrire → refus.

Le compteur de signatures WebAuthn est ignoré : les passkeys synchronisées renvoient 0.

## Ordre en différé (lot G, formule Entreprise)

`"deferred": true` fait partie des **octets signés** : changer la validité ou retirer le champ invalide les signatures.
L'agent l'applique (refus à `expires_at`, même par fichier) ; le central ne fait que proposer (plafond de l'espace, 402
hors Entreprise). **Différable** (`manifeste.Differable`) : toute action sauf la gouvernance (`core.trust.*`,
`core.member.*`, `core.rp.*`, `core.space.*`), l'état du projet (`core.project.*`), `core.secrets.apply` et les actions
déclarées `irreversible: true`. Les actions à deux signatures ou à plusieurs membres sont différables.

**Compatibilité.** Un agent antérieur au lot G décode l'ordre strictement (champs inconnus refusés) : il **refuse** un
ordre qui porte `deferred`, en entier ; sans le champ, il refuse toute durée > 300 s. Il ne lit donc jamais un ordre
différé comme un ordre de 5 minutes. Le central n'en prépare pas pour un agent qui n'annonce pas `deferred_max`.

**Transport par fichier** (`protocole-central-agent.md` §45) : fichier `.kantama-ordre`, l'enveloppe ci-dessus et des
champs informatifs ; `kantama agent appliquer FICHIER` fait exactement les vérifications ci-dessus.

Vecteurs : `spec/vecteurs/ordre-differe-v1.json` (vraie passkey P-256, assertions réelles, verdicts de l'agent à des
instants donnés : accepté avant l'expiration, rejeu par l'autre transport refusé, expiré, validité modifiée, 72 h + 1 s,
format d'avant le lot G, `deferred: false`), relus par l'agent (`internal/ordre/differe_test.go`), le central
(`tests/test_hors_ligne.py`), la console (`lib/ordre.test.ts`) et l'app mobile (`lib/ordre.test.ts`) ; générés par
`serveur/outils/vecteurs_ordre_differe.py`.

## Procédure (lot J, formules Équipe et Entreprise)

```json
{"v": 1, "id": "…", "agent": "…", "project": "boutique", "env": "production", "action": "core.procedure.run",
 "params": {"procedure": "release", "procedure_sha256": "<hex>"},
 "steps": [{"action": "cache.clear", "params": {}}, {"action": "db.migrate", "params": {"version": "42"}},
           {"action": "core.probe.check", "params": {"service": "outil", "timeout": 120}}],
 "issued_at": 1794300000, "expires_at": 1794300300, "nonce": "…"}
```

`procedure_sha256 = SHA-256("kantama/procedure/v1" ‖ 0x00 ‖ JSON compact {id, environments, steps: [{action, params fixés normalisés
en chaînes}]})` (`manifeste.Procedure.Empreinte`), annoncée dans l'inventaire `procedures`. Une seule signature couvre toutes les
étapes ; l'agent les exécute dans l'ordre, rejuge chacune par sa politique à son départ, s'arrête à la première en échec, et signe un seul
résultat qui porte `procedure` et `steps: [{step, action, status: succeeded|failed|refused|skipped, …}]`
(`protocole-central-agent.md` §48).

## Ordre planifié (lot J, formule Entreprise)

`"deferred": true, "not_before": T, "expires_at": T + fenêtre` (fenêtre ≤ 1 h ; `expires_at − issued_at ≤ 72 h`). L'agent vérifie
l'ordre à sa réception (sans juger la politique), l'inscrit au registre des ordres vus, le garde sur son disque, répond le reçu
`scheduled`, puis le **rejuge en entier** et l'exécute à son heure (son horloge), une seule fois ; jamais avant `not_before`, jamais à
partir de `expires_at` ; jamais par fichier. Annulation : `core.schedule.cancel {order_id}` (ci-dessous) ; l'ordre annulé reçoit un
résultat signé `cancelled`.

**Compatibilité** : un agent antérieur au lot J refuse en entier tout ordre qui porte `steps` ou `not_before` (décodage strict) : jamais une
procédure à moitié, jamais un ordre planifié exécuté tout de suite.

Vecteurs : `spec/vecteurs/ordre-procedure-v1.json` (vraie passkey P-256 ; procédure conforme, étape ajoutée, retirée ou réordonnée
après la signature, réordonnée puis signée, paramètre fixé changé, autre empreinte, `steps` hors procédure, ordre planifié reçu puis
rejugé avant, à et après son heure, rejoué, procédure planifiée, heure modifiée, sans `deferred`, fenêtre trop longue, par fichier ;
verdict d'un agent ancien), relus par l'agent (`internal/ordre/procedure_test.go`), le central (`tests/test_procedures.py`) et la console
(`lib/procedure.test.ts`) ; générés par `serveur/outils/vecteurs_ordre_procedure.py`.

## Ordre d'urgence (lot L, formule Entreprise)

```json
{"v": 1, "id": "…", "agent": "…", "project": "boutique", "env": "production", "action": "payments.retry", "params": {"reference": "PAY-1042"},
 "issued_at": 1794300000, "expires_at": 1794300900, "nonce": "…",
 "emergency": {"reason": "Paiements en panne depuis 14 h : correctif 1.4.2", "not_before": 1794300000}}
```

L'agent ne l'accepte que si **sa** politique signée a une section `emergency` qui le prévoit (environnement, action, `not_before − issued_at ≥
delay`, `expires_at − not_before ≤ duration`, chaque règle bloquante dans `bypass`), signé par `signers` **gestionnaires distincts** (le
propriétaire, ou un membre qui signe dans tous les environnements ; ceux de `members` si la section les nomme), sans opposition inscrite, l'espace
ouvert. Jamais la gouvernance, l'état du projet, l'annulation, une procédure (`protocole-central-agent.md` §50). Reçu et résultat signés portent
`"emergency": {"bypassed": ["freeze"]}`.

**Compatibilité** : un agent antérieur au lot L refuse en entier tout ordre qui porte `emergency` (décodage strict) : jamais un bris de glace lu
comme un ordre ordinaire ; le central ne lui en prépare pas (il n'annonce pas `policy.emergency_v`).

Vecteurs : `spec/vecteurs/ordre-urgence-v1.json` (vraies passkeys P-256 du propriétaire et d'une gestionnaire ; politique avec gel et section
`emergency` ; accepté après la carence malgré le gel puis rejoué, une seule signature, justification changée après la signature, sans
justification, expiré, carence trop courte, fenêtre trop longue, gouvernance, par fichier, ordre ordinaire refusé par le gel ; verdict d'un agent
ancien), relus par l'agent (`internal/ordre/urgence_test.go`), le central (`tests/test_urgence.py`) et la console (`lib/urgence.test.ts`) ;
générés par `serveur/outils/vecteurs_ordre_urgence.py`.

## Actions du socle (espace réservé `core.`)

| Action | Niveau |
|---|---|
| `core.trust.add` — ajouter une passkey de confiance (exécuté : `protocole-central-agent.md` §25) ; `member` facultatif (lot B, §38) : le membre à qui elle appartient | double |
| `core.trust.remove` — retirer une passkey (jamais la dernière, jamais celle sans laquelle plus personne ne signerait la confiance ; exécuté : §25) | **retrait** : min(2, passkeys de gouvernance restantes) (voir « Retraits de la liste de confiance ») |
| `core.member.set {member, name, sign?}` — environnements où ce membre signe (lot B, §38) | double |
| `core.member.remove {member}` — retirer un membre et toutes ses passkeys (lot B, §38) | **retrait** : min(2, passkeys de gouvernance restantes) |
| `core.service.restart` — redémarrer un service (exécuté depuis le lot 4) | single |
| `core.rp.add {rp_id, origins}` — accepter les passkeys créées sur un domaine personnalisé, depuis ces origines exactes (lot E, §43) | double |
| `core.rp.remove {rp_id}` — ne plus accepter ce domaine ; ses passkeys sortent de la liste (jamais la dernière, jamais ingouvernable) | **retrait** : min(2, passkeys de gouvernance restantes) |
| `core.freeze.set {until, reason}` — geler l'environnement de l'ordre jusqu'à `until` (≤ 30 jours ; lot I, `protocole-central-agent.md` §47) | single |
| `core.freeze.lift` — lever le gel de l'environnement de l'ordre (lot I) | double |
| `core.policy.set {policy_sha256}` — définir fuseau, plages et règles ; la politique est jointe à part, l'ordre signe son SHA-256 (lot I) | single si elle serre, **double** si elle desserre (l'agent compare) |
| `core.policy.clear` — effacer la politique (lot I) | double |
| `core.procedure.run {procedure, procedure_sha256}` + `steps` signés — exécuter une procédure déclarée (lot J) | celui de l'étape la plus exigeante |
| `core.schedule.cancel {order_id}` — retirer un ordre planifié de la file de l'agent avant son heure (lot J ; jamais en différé, jamais jugé par la politique) | single |
| `core.probe.check {service, timeout?}` — attendre qu'une sonde de santé réponde saine (lot J, lecture seule) | single |
| `core.emergency.veto {order_id}` — s'opposer à un ordre d'urgence pendant sa carence (lot L ; jamais en différé, jamais jugé par la politique ; signé par un membre qui signe dans l'environnement) | single |
| `core.secrets.apply {service, batch}` — appliquer un lot de variables chiffré (lot 5) ; `batch` = SHA-256 hexadécimal des octets exacts du lot, joint à part (`protocole-central-agent.md` §10) | **double** dans un environnement dont le nom commence par `prod`, single ailleurs |

**Retraits de la liste de confiance** (D75, révisée le 2026-11-17). `core.trust.remove`, `core.member.remove` et
`core.rp.remove` sont déclarés `single` dans le catalogue (format inchangé), mais l'agent exige **min(2, passkeys de
gouvernance restantes)** passkeys distinctes : celles qui resteraient dans la liste après le retrait et qui gouvernent
l'agent (propriétaire, ou membre signataire dans tous les environnements). Une passkey que l'ordre retire ne le signe
jamais (sa signature fait refuser l'ordre). Refus : `signatures insuffisantes ou invalides : retrait de la liste de
confiance : …`, reçu `refused`. La règle est rejugée avant le reçu et sous le verrou de l'écriture, contre la liste du
moment. Ainsi, une passkey de gouvernance volée ne retire plus seule les autres ; un appareil perdu se retire quand
même quand une seule passkey de gouvernance reste. Le central suit la même règle d'après l'inventaire `trust` de
l'agent (niveau `double` de l'ordre préparé dès que deux passkeys de gouvernance restent).

Un `kantama.yaml` ne peut pas déclarer d'action en `core.`. Les actions du socle n'ont pas de `signers`
(une seule personne peut toujours les réunir) ; la confiance des agents a sa propre règle (ci-dessus).

## Liste de confiance de l'agent (équipe, lot B)

Format `confiance.json` version 1 : `{"version": 1, "keys": [{id, alg, public_key, label, added_at}]}` ; version 2
(dès qu'un membre y entre) : chaque clé peut porter `member`, et `members: [{id, name, sign: [env…], set_at}]`.
Une version 1 se relit telle quelle (toutes les passkeys au propriétaire). Lot E : `relying_parties: [{rp_id, origins,
added_at}]` et, par clé, `rp_id` (version 2 dès qu'un domaine y entre) ; vecteurs : `agent/internal/ordre/domaine_test.go`. Vecteurs d'essai : les essais Go
`agent/internal/ordre/equipe_test.go` (signature valide d'un préparateur refusée, membres distincts, confiance).

## Relecture sur le téléphone (app mobile, D92)

L'app décode les octets sur le téléphone, recalcule le défi ci-dessus et le compare à celui du central ; la
passkey native signe **ce défi recalculé**. Vecteurs partagés (défi, sceau, nombre de l'ordre) :
`spec/vecteurs/ordre-v1.json`, relus par `serveur/tests/test_mobile.py` et `mobile/lib/ordre.test.ts`.
Elle lit aussi `deferred`, `steps`, `not_before` et `emergency` avec les règles de forme de l'agent (vecteurs
`ordre-differe-v1.json`, `ordre-procedure-v1.json`, `ordre-urgence-v1.json`). Elle ne signe pas `core.policy.set` ni
`core.secrets.apply` : leur contenu tient dans une pièce jointe dont l'ordre ne porte que l'empreinte, que seule la console
recalcule et affiche (D92, révisée le 2026-11-17).

## Vérification humaine d'un montant (écrans fidèles, D83)

Champ facultatif de l'ordre : `"verified": {"<paramètre>": <horodatage>}`. Il fait partie des octets signés.
L'agent exige ce champ pour tout paramètre déclaré `unusual` dont la valeur dépasse la garde, et refuse
`verified` sur un paramètre sans garde (voir `protocole-central-agent.md` §31).
