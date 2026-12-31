// Réglages lus dans app.config.ts (variables KANTAMA_*), au moment du build.
import Constants from "expo-constants";

type Extra = { kantama?: { domaine?: string; central?: string; httpLocal?: boolean }; eas?: { projectId?: string } };
const extra = (Constants.expoConfig?.extra ?? {}) as Extra;

export const CONFIG = {
  /** Domaine HTTPS de la console = RP ID des passkeys (vide : pas encore choisi). */
  domaine: extra.kantama?.domaine ?? "",
  /** Adresse du central proposée pour la saisie à la main. */
  central: extra.kantama?.central ?? "",
  /** Version de développement : central en http sur le réseau local accepté. */
  httpLocal: !!extra.kantama?.httpLocal,
  /** Projet EAS : nécessaire au jeton de notification Expo. */
  projetEas: extra.eas?.projectId ?? "",
};
