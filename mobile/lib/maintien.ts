// « Maintenir pour signer » (planche M:ordre-maintenir) : pour un ordre sensible, le doigt reste appuyé
// 1,5 s ; relâcher avant annule sans rien signer. Logique pure, l'écran ne fait qu'afficher la progression.

export const DUREE_MAINTIEN_MS = 1500;

export type EtatMaintien = { debut: number | null; fait: boolean };

export function nouveauMaintien(): EtatMaintien {
  return { debut: null, fait: false };
}

export function appuyer(e: EtatMaintien, t: number): EtatMaintien {
  return e.fait ? e : { debut: t, fait: false };
}

/** Progression de 0 à 1 (la barre bleue de la planche). */
export function progression(e: EtatMaintien, t: number, duree = DUREE_MAINTIEN_MS): number {
  if (e.fait) return 1;
  if (e.debut === null) return 0;
  return Math.min(1, Math.max(0, (t - e.debut) / duree));
}

/** Le temps est-il écoulé ? (à appeler à chaque image tant que le doigt est posé) */
export function atteint(e: EtatMaintien, t: number, duree = DUREE_MAINTIEN_MS): EtatMaintien {
  return e.debut !== null && !e.fait && t - e.debut >= duree ? { debut: e.debut, fait: true } : e;
}

/** Doigt relevé : signé seulement si la durée a été atteinte ; sinon tout repart de zéro. */
export function relacher(e: EtatMaintien, t: number, duree = DUREE_MAINTIEN_MS): { etat: EtatMaintien; signer: boolean } {
  const fin = atteint(e, t, duree);
  return fin.fait ? { etat: fin, signer: true } : { etat: nouveauMaintien(), signer: false };
}
