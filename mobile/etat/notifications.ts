// Notifications (expo-notifications) : jeton Expo du téléphone enregistré au central, ouverture du bon écran.
//
// Une notification ne porte JAMAIS le contenu de l'ordre (le central n'envoie qu'un texte fixe et un
// identifiant) et on ne signe JAMAIS depuis une notification : ses deux actions, « Ouvrir » et « Refuser »,
// ouvrent l'app sur l'ordre, qu'on relit dans ses octets avant toute décision (planche M:verrou).

import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { router } from "expo-router";
import { Platform } from "react-native";
import type { Client } from "@/lib/client.ts";
import { CONFIG } from "./config";

Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: true }),
});

let pret = false;

/** Catégorie « ordre » et canaux Android : à faire une fois, au lancement. */
export async function preparer(): Promise<void> {
  if (pret) return;
  pret = true;
  await Notifications.setNotificationCategoryAsync("ordre", [
    { identifier: "ouvrir", buttonTitle: "Ouvrir", options: { opensAppToForeground: true } },
    { identifier: "refuser", buttonTitle: "Refuser", options: { opensAppToForeground: true, isDestructive: true } },
  ]).catch(() => undefined);
  if (Platform.OS === "android") {
    // eslint-disable-next-line import/namespace -- énumération réexportée depuis un fichier de types
    await Notifications.setNotificationChannelAsync("default", { name: "Ordres et alertes", importance: Notifications.AndroidImportance.HIGH }).catch(() => undefined);
  }
}

export type IssueNotifications = { actives: boolean; raison?: string };

/** Demande l'autorisation, lit le jeton Expo et l'enregistre au central (attaché à la passkey de la session). */
export async function activer(client: Client): Promise<IssueNotifications> {
  if (!Device.isDevice) return { actives: false, raison: "Les notifications demandent un vrai téléphone." };
  if (!CONFIG.projetEas) return { actives: false, raison: "Projet EAS non réglé (KANTAMA_EAS_PROJECT_ID) : pas de jeton de notification." };
  let { status } = await Notifications.getPermissionsAsync();
  if (status !== "granted") status = (await Notifications.requestPermissionsAsync()).status;
  if (status !== "granted") return { actives: false, raison: "Notifications refusées dans les réglages du téléphone." };
  const { data } = await Notifications.getExpoPushTokenAsync({ projectId: CONFIG.projetEas });
  await client.enregistrerJetonPush(data, Platform.OS === "android" ? "android" : "ios");
  return { actives: true };
}

/** Ouvre l'écran visé par une notification touchée (ou une de ses actions). */
export function ouvrirDepuis(r: Notifications.NotificationResponse): void {
  const d = r.notification.request.content.data as { genre?: string; id?: string } | undefined;
  if (!d?.id || typeof d.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(d.id)) return;
  if (d.genre === "ordre") {
    router.push({ pathname: "/ordre/[id]", params: { id: d.id, ...(r.actionIdentifier === "refuser" ? { refuser: "1" } : {}) } });
  } else if (d.genre === "alerte" || d.genre === "signalement") {
    router.push({ pathname: "/alerte/[id]", params: { id: d.id } });
  }
}

export function ecouter(): () => void {
  const abo = Notifications.addNotificationResponseReceivedListener(ouvrirDepuis);
  const derniere = Notifications.getLastNotificationResponse();
  if (derniere) setTimeout(() => ouvrirDepuis(derniere), 0);
  return () => abo.remove();
}
