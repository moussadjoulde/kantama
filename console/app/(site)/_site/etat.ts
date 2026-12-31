// État RÉEL du service pour le site public (pastille du pied, page /statut). Seule source aujourd'hui :
// la réponse du serveur central à /v1/sante, vue depuis la console. Rien d'autre n'est mesuré (relais
// des agents, notifications, SMS) : le site le dit au lieu d'afficher « Tous les systèmes fonctionnent ».

const CENTRAL = (process.env.KANTAMA_CENTRAL ?? "http://127.0.0.1:8180").replace(/\/$/, "");
const FRAIS_MS = 30_000;

export type EtatCentral = "ok" | "panne";
export type EtatService = { central: EtatCentral; verifie_le: number };

let memoire: EtatService | null = null;

/** Le central répond-il ? Vérifié au plus toutes les 30 s (une page du site ne l'interroge pas à chaque fois). */
export async function etatService(): Promise<EtatService> {
  const maintenant = Date.now();
  if (memoire && maintenant - memoire.verifie_le * 1000 < FRAIS_MS) return memoire;
  let central: EtatCentral = "panne";
  try {
    const r = await fetch(`${CENTRAL}/v1/sante`, { cache: "no-store", signal: AbortSignal.timeout(2000) });
    if (r.ok && (await r.json())?.ok === true) central = "ok";
  } catch {
    /* injoignable : « panne » */
  }
  memoire = { central, verifie_le: Math.floor(maintenant / 1000) };
  return memoire;
}

export const LIBELLE_ETAT: Record<EtatCentral, string> = {
  ok: "Console et serveur central opérationnels",
  panne: "Serveur central injoignable",
};

/** La pastille du pied, à la place de celle de la maquette (lien vers /statut, point vert ou rouge). */
export function pastilleEtat(e: EtatService): string {
  return `<a class="lp-st2${e.central === "ok" ? "" : " lp-st2-panne"}" href="/statut"><i></i>${LIBELLE_ETAT[e.central]}</a>`;
}
