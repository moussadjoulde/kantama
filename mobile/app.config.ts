// Configuration de l'app Kantama (Expo). TOUT ce qui dépend du propriétaire passe par des variables :
// rien n'est figé ici, le domaine n'étant pas encore choisi (README de mobile/, « Avant le premier build »).
//
//   KANTAMA_DOMAINE          domaine HTTPS de la console = RP ID des passkeys, ex. kantama.app
//                            → iOS : associatedDomains « webcredentials:<domaine> » et « applinks:<domaine> »
//                            → Android : liens https://<domaine>/lier vérifiés (assetlinks.json servi par la console)
//   KANTAMA_CENTRAL          adresse du central pour la saisie à la main (défaut : https://<domaine>)
//   KANTAMA_IOS_BUNDLE_ID    identifiant de l'app iOS          (défaut : com.kantama.mobile)
//   KANTAMA_ANDROID_PACKAGE  identifiant de l'app Android      (défaut : com.kantama.mobile)
//   KANTAMA_EAS_PROJECT_ID   identifiant du projet EAS (jetons de notification Expo)
//   KANTAMA_HTTP_LOCAL       « 1 » : accepte un central en http sur le réseau local (version de développement seulement)

import type { ConfigContext, ExpoConfig } from "expo/config";

const env = (nom: string, defaut = "") => (process.env[nom] ?? defaut).trim();

export default ({ config }: ConfigContext): ExpoConfig => {
  const domaine = env("KANTAMA_DOMAINE").toLowerCase();
  if (domaine && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domaine)) throw new Error(`KANTAMA_DOMAINE invalide : « ${domaine} » (un nom de domaine, sans https://)`);
  const ios = env("KANTAMA_IOS_BUNDLE_ID", "com.kantama.mobile");
  const android = env("KANTAMA_ANDROID_PACKAGE", "com.kantama.mobile");
  const projet = env("KANTAMA_EAS_PROJECT_ID");
  return {
    ...config,
    name: "Kantama",
    slug: "kantama",
    scheme: "kantama",
    version: "0.1.0",
    orientation: "portrait",
    icon: "./assets/icone.png",
    userInterfaceStyle: "automatic",
    backgroundColor: "#121212",
    ios: {
      bundleIdentifier: ios,
      supportsTablet: false,
      // Passkeys : l'app n'est autorisée pour le RP ID que si le domaine la déclare (apple-app-site-association).
      associatedDomains: domaine ? [`webcredentials:${domaine}`, `applinks:${domaine}`] : [],
      infoPlist: { ITSAppUsesNonExemptEncryption: false },
    },
    android: {
      package: android,
      adaptiveIcon: { foregroundImage: "./assets/icone-android.png", backgroundColor: "#F6F7F9" },
      // Lien universel du QR (https://<domaine>/lier?…), vérifié par assetlinks.json ; les passkeys, elles,
      // s'appuient sur la relation « get_login_creds » du même fichier.
      intentFilters: domaine
        ? [{ action: "VIEW", autoVerify: true, data: [{ scheme: "https", host: domaine, pathPrefix: "/lier" }], category: ["BROWSABLE", "DEFAULT"] }]
        : [],
      blockedPermissions: ["android.permission.RECORD_AUDIO"],
    },
    plugins: [
      "expo-router",
      "expo-secure-store",
      ["expo-camera", { cameraPermission: "Kantama utilise la caméra pour lire le code de liaison affiché par la console.", recordAudioAndroid: false }],
      ["expo-notifications", { icon: "./assets/notification.png", color: "#2142D6" }],
      ["expo-splash-screen", { image: "./assets/signe.png", imageWidth: 96, backgroundColor: "#F8F8F8", dark: { backgroundColor: "#121212", image: "./assets/signe-nuit.png" } }],
      "expo-font",
    ],
    experiments: { typedRoutes: false },
    extra: {
      kantama: {
        domaine,
        central: env("KANTAMA_CENTRAL", domaine ? `https://${domaine}` : ""),
        httpLocal: env("KANTAMA_HTTP_LOCAL") === "1",
      },
      ...(projet ? { eas: { projectId: projet } } : {}),
    },
  };
};
