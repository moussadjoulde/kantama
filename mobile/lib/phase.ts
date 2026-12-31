// Quel écran de la planche montrer pour un ordre, d'après son état au central et la relecture faite ici.
//   relecture   → M:ordre-debut / M:ordre-nombre / M:ordre-faux / M:ordre-maintenir / M:ordre-simple
//   attente     → M:execution (signé ici, il manque un autre appareil)
//   execution   → M:execution (transmis, vérifié, en cours)
//   execute     → M:execute (reçu signé de l'agent arrivé, réussite)
//   echec       → résultat signé « failed », ou reçu « refused » de l'agent
//   expire      → M:expire
//   refuse      → M:refuse (refusé par un appareil avant signature)
//   planifie    → ordre planifié (lot J) gardé par l'agent jusqu'à son heure signée
//   retenu      → ordre d'urgence (lot L) gardé par le central jusqu'à la fin de sa carence signée
//   annule      → ordre planifié annulé par un ordre signé (core.schedule.cancel)

import { decoderOrdre, estProduction } from "./ordre.ts";
import type { OrdreVue } from "./types.ts";

export type Phase = "relecture" | "attente" | "execution" | "execute" | "echec" | "expire" | "refuse" | "abandonne" | "planifie" | "retenu" | "annule";

export function phase(o: OrdreVue, maintenant = Date.now() / 1000): Phase {
  switch (o.statut) {
    case "draft":
      if (o.expire_le <= maintenant) return "expire";
      return o.signee_par_moi ? "attente" : "relecture";
    case "expired":
      return "expire";
    case "abandoned":
      return o.refus ? "refuse" : "abandonne";
    case "succeeded":
      return "execute";
    case "failed":
    case "refused":
      return "echec";
    case "scheduled":
      return "planifie";
    case "retenu":
      return "retenu";
    case "cancelled":
      return "annule";
    default: // waiting, sent, accepted
      return "execution";
  }
}

/** Ordre « sensible » : il se signe en maintenant le doigt 1,5 s (planche M:ordre-maintenir). */
export function sensible(o: OrdreVue): boolean {
  return !!o.declaration?.irreversible || o.niveau === "double" || (o.gardes ?? []).length > 0 || urgenceSignee(o);
}

/** Lot L : l'ordre porte-t-il une urgence dans ses octets signés ? (Elle franchit un gel : elle se signe en maintenant.) */
function urgenceSignee(o: OrdreVue): boolean {
  try {
    return decoderOrdre(o.octets).emergency !== undefined;
  } catch {
    return false;
  }
}

/** Le nombre de l'ordre est-il demandé ? Toujours en production (planche M:ordre-simple : « toujours le
 *  nombre en production »), et dès qu'un autre appareil a déjà signé (la console affiche alors le nombre). */
export function nombreDemande(o: OrdreVue): boolean {
  return estProduction(o.env) || o.signataires.some((s) => !s.moi);
}

/** Gardes « montant inhabituel » pas encore vérifiées : la case doit être cochée avant toute signature
 *  (possible seulement tant qu'aucun appareil n'a signé : le central refait alors les octets, D83). */
export function verificationsEnAttente(o: OrdreVue): string[] {
  return (o.gardes ?? []).filter((g) => !g.verifie_le).map((g) => g.param);
}
