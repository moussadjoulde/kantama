"use client";
// La console au téléphone (planche v8, « T: » à 390 px) : même application, mise en page téléphone.

import { useSyncExternalStore } from "react";

export const LARGEUR_TEL = 600;
const REQUETE = `(max-width: ${LARGEUR_TEL}px)`;

function abonner(f: () => void): () => void {
  const m = window.matchMedia(REQUETE);
  m.addEventListener("change", f);
  return () => m.removeEventListener("change", f);
}
const lire = () => window.matchMedia(REQUETE).matches;
const lireServeur = () => false;

/** Vrai sous 600 px de large : la navigation passe dans un tiroir, les panneaux prennent tout l'écran.
 *  Lu dès le premier rendu côté navigateur (le cadre n'est jamais rendu par le serveur : il attend la session).
 *  Auparavant `false` puis `true` après un effet : au téléphone, le cadre de l'ordinateur était peint une image,
 *  puis remplacé par celui du téléphone, et la page montée deux fois (deux séries de requêtes, un saut). */
export function useTel(): boolean {
  return useSyncExternalStore(abonner, lire, lireServeur);
}
