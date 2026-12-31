// App mobile : fichiers « .well-known » qui autorisent l'app Kantama à utiliser les passkeys du domaine de la
// console (RP ID) et à ouvrir les liens https://<domaine>/lier. Construits à partir de variables
// d'environnement, lues À L'EXÉCUTION (le domaine et les identifiants ne sont pas encore choisis) :
//
//   KANTAMA_APPLE_TEAM_ID      identifiant d'équipe Apple (10 caractères), ex. AB12CD34EF
//   KANTAMA_IOS_BUNDLE_ID      identifiant de l'app iOS, ex. com.kantama.mobile
//   KANTAMA_ANDROID_PACKAGE    identifiant de l'app Android, ex. com.kantama.mobile
//   KANTAMA_ANDROID_SHA256     empreinte(s) SHA-256 du certificat de signature Android (« AB:CD:… »,
//                              plusieurs séparées par des virgules : clé d'envoi et clé de Google Play)
//
// Non réglé ou mal formé : le fichier n'est pas servi (404), jamais un fichier à moitié faux.

export type Env = Record<string, string | undefined>;

const TEAM = /^[A-Z0-9]{10}$/;
const BUNDLE = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const PAQUET = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const EMPREINTE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

/** apple-app-site-association : passkeys (webcredentials) et liens universels de liaison (applinks). */
export function aasa(env: Env): object | null {
  const team = (env.KANTAMA_APPLE_TEAM_ID ?? "").trim();
  const bundle = (env.KANTAMA_IOS_BUNDLE_ID ?? "").trim();
  if (!TEAM.test(team) || !BUNDLE.test(bundle)) return null;
  const app = `${team}.${bundle}`;
  return {
    webcredentials: { apps: [app] },
    applinks: { details: [{ appIDs: [app], components: [{ "/": "/lier", comment: "Liaison d'un téléphone (QR de la console)" }, { "/": "/lier/*" }] }] },
  };
}

/** Empreintes normalisées (majuscules, deux-points) ; une seule mal formée invalide tout. */
export function empreintes(brut: string | undefined): string[] | null {
  const l = (brut ?? "")
    .split(",")
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);
  return l.length && l.every((x) => EMPREINTE.test(x)) ? l : null;
}

/** assetlinks.json : passkeys (get_login_creds) et liens https://<domaine>/lier vérifiés (handle_all_urls). */
export function assetlinks(env: Env): object[] | null {
  const paquet = (env.KANTAMA_ANDROID_PACKAGE ?? "").trim();
  const sha = empreintes(env.KANTAMA_ANDROID_SHA256);
  if (!PAQUET.test(paquet) || !sha) return null;
  return [
    {
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name: paquet, sha256_cert_fingerprints: sha },
    },
  ];
}

/** Origine d'une assertion faite par l'app Android native, à ajouter à KANTAMA_ORIGINES du central. */
export function origineAndroid(empreinte: string): string {
  const octets = Buffer.from(empreinte.replace(/:/g, ""), "hex");
  if (octets.length !== 32) throw new Error("empreinte SHA-256 attendue (32 octets)");
  return `android:apk-key-hash:${octets.toString("base64url")}`;
}
