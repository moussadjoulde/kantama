# Kantama · application mobile (iOS et Android)

L'écran de confiance du téléphone : **relire et signer** les ordres par passkey native (Face ID, empreinte),
recevoir les ordres à signer et les alertes. L'app ne prépare rien et n'exécute rien : elle relit l'ordre dans
ses octets exacts, recalcule son défi, fait retrouver le nombre affiché par la console, puis la passkey du
téléphone signe. C'est l'agent, sur le serveur, qui vérifie et exécute.

| | |
|---|---|
| Socle | Expo SDK **58.0.25** (React Native 0.88.1, React 19.3.0), expo-router, TypeScript strict |
| Passkeys | `react-native-passkey` **3.6.2** (iOS AuthenticationServices, Android Credential Manager) |
| Paquets | pnpm, `nodeLinker: hoisted` (`pnpm-workspace.yaml`), toutes les versions épinglées |
| Écrans | planche `docs/ecrans/v8/ecrans_d.py` (écrans `M:`), jetons de la planche (`components/theme.ts`) |

## Ce qui est où

| Dossier | Contenu |
|---|---|
| `lib/` | Logique **sans React Native**, testée sous Node : octets (base64url, UTF-8 strict, SHA-256), relecture d'un ordre (défi, sceau, nombre), appui maintenu, phases, QR de liaison, **client du central** (le même que le parcours simulé) |
| `etat/` | Session (trousseau), passkey native, notifications, configuration |
| `components/` | Pièces de la planche (listes groupées iOS, cartes Material 3, enclos, sceau, maintien…) |
| `app/` | Écrans (expo-router) : `(onglets)/` À signer, Alertes, Projets, Appareils ; `ordre/[id]`, `signaler/[id]`, `alerte/[id]`, `lier` |
| `outils/passkey-logicielle.ts` | Passkey logicielle pour les essais (jamais dans l'app) |

| Écran de la planche | Fichier |
|---|---|
| `M:signer`, `M:signer-vide`, `M:android-signer` | `app/(onglets)/index.tsx` |
| `M:ordre-debut`, `M:ordre-nombre`, `M:ordre-faux`, `M:ordre-maintenir`, `M:ordre-simple`, `M:biometrie` (fenêtre du système), `M:execution`, `M:execute`, `M:expire`, `M:refuser`, `M:refuse`, `M:android-ordre-simple`, `M:android-biometrie-simple`, `M:android-ordre-maintenir` | `app/ordre/[id].tsx` (+ `components/Ordre.tsx`) |
| `M:signaler`, `M:refuse-signale` | `app/signaler/[id].tsx` |
| `M:alertes`, `M:android-alertes` | `app/(onglets)/alertes.tsx` |
| `M:alerte-detail` | `app/alerte/[id].tsx` |
| `M:projets` | `app/(onglets)/projets.tsx` |
| `M:appareils`, `M:android-appareils` | `app/(onglets)/appareils.tsx` |
| `M:lier` | `app/lier.tsx` |
| `M:verrou` (notification sur l'écran verrouillé) | `etat/notifications.ts` : texte fixe, actions « Ouvrir » / « Refuser » qui ouvrent l'app |

## Vérifier (sans émulateur)

```sh
cd mobile
pnpm install --frozen-lockfile
pnpm exec tsc --noEmit
pnpm exec eslint .
pnpm test                                   # node --test lib/*.test.ts (vecteurs partagés avec le central)
npx expo export --platform ios --output-dir dist-ios
npx expo export --platform android --output-dir dist-android
```

Le parcours de bout en bout (console + vrai central + vrai agent + la couche client de l'app sous Node) :
`cd console && pnpm build && node outils/mobile_navigateur.mjs AGENT CAPTURES`.

## Avant le premier build (à renseigner par le propriétaire)

Rien n'est figé dans le code : tout passe par des variables. Il faut **un domaine HTTPS** pour la console
(ex. `kantama.app`) : c'est le RP ID des passkeys, et l'app doit y être déclarée.

### 1. Variables de l'app (EAS)

| Variable | Exemple | Rôle |
|---|---|---|
| `KANTAMA_DOMAINE` | `kantama.app` | RP ID ; iOS `webcredentials:` + `applinks:` ; Android liens `https://<domaine>/lier` |
| `KANTAMA_CENTRAL` | `https://kantama.app` | adresse proposée pour la saisie à la main (défaut : `https://<domaine>`) |
| `KANTAMA_IOS_BUNDLE_ID` | `com.kantama.mobile` | identifiant iOS (défaut ci-contre) |
| `KANTAMA_ANDROID_PACKAGE` | `com.kantama.mobile` | identifiant Android (défaut ci-contre) |
| `KANTAMA_EAS_PROJECT_ID` | `xxxxxxxx-…` | projet EAS, nécessaire au jeton de notification Expo |

`eas.json` déclare les profils `development` (client de développement, distribution interne, `KANTAMA_HTTP_LOCAL=1`
pour accepter un central en http sur le réseau local), `preview` (interne) et `production`. Chaque profil lit
l'environnement EAS du même nom :

```sh
eas init                                           # crée le projet EAS ; recopier son identifiant
eas env:create --environment development --name KANTAMA_DOMAINE --value kantama.app
eas env:create --environment development --name KANTAMA_EAS_PROJECT_ID --value <identifiant du projet>
# (même chose pour preview et production)
eas build --profile development --platform ios     # puis android
```

*(Aucune commande EAS n'a été lancée pendant le développement : c'est au propriétaire de le faire, avec son compte.)*

### 2. Identifiants Apple et Android

- **Apple** : le *Team ID* (10 caractères, page Membership du compte développeur). L'identifiant d'app doit
  avoir la capacité *Associated Domains* (EAS la règle d'après `associatedDomains`).
- **Android** : l'empreinte **SHA-256 du certificat de signature** (`eas credentials -p android`, ou la page
  *App integrity* de Google Play : prendre la clé d'envoi ET la clé de signature Play si les deux servent).

### 3. Console : fichiers `.well-known` (même domaine)

La console sert, à partir de ses variables d'environnement (lues à l'exécution, 404 tant qu'elles manquent) :

| Variable de la console | Exemple |
|---|---|
| `KANTAMA_APPLE_TEAM_ID` | `AB12CD34EF` |
| `KANTAMA_IOS_BUNDLE_ID` | `com.kantama.mobile` |
| `KANTAMA_ANDROID_PACKAGE` | `com.kantama.mobile` |
| `KANTAMA_ANDROID_SHA256` | `AB:CD:…:EF` (plusieurs séparées par des virgules) |

→ `https://<domaine>/.well-known/apple-app-site-association` (`webcredentials` + liens `/lier`) et
`https://<domaine>/.well-known/assetlinks.json` (`get_login_creds` + `handle_all_urls`). Vérifier qu'ils
répondent **200, en JSON, sans redirection**.

### 4. Central : origines acceptées

Une passkey utilisée par l'app ne porte pas la même origine qu'un navigateur :

- **iOS** : `https://<domaine>` — la même que la console ;
- **Android** : `android:apk-key-hash:<SHA-256 du certificat, en base64url>`.

```sh
python -c "from kantama_central.config import origine_android; print(origine_android('AB:CD:…:EF'))"
KANTAMA_RP_ID=kantama.app
KANTAMA_ORIGINES='["https://kantama.app", "android:apk-key-hash:…"]'
```

Le central refuse au démarrage une origine mal formée. Cette liste est **remise aux agents à leur
approbation** et épinglée par chacun (`central.json`) : un agent approuvé **avant** l'ajout de l'origine
Android ne vérifiera pas une signature faite par l'app Android tant qu'on ne l'a pas réenrôlé (ou que son
administrateur n'a pas ajouté l'origine à `policy.origins` de son `central.json`). iOS n'est pas concerné
(même origine que la console). Voir D94.

### 5. Lier le téléphone

Console : **Appareils › Ajouter un appareil › Lier un téléphone avec l'app Kantama** → QR (5 min, usage unique).
App : scanner, comparer le code d'appairage, « Signer l'ajout » dans la console, puis Face ID / empreinte sur le
téléphone. Ensuite, dans la console : **Préparer l'ajout chez les agents** — deux appareils déjà connus signent
`core.trust.add` ; c'est seulement alors que le téléphone peut signer pour ces agents.
