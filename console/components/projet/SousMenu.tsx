"use client";
// Sous-liste du menu d'un projet (planche v8 : le menu de section devient une sous-liste sous l'entrée
// active, à la manière des sous-pages Neon). Chaque page publie la sienne (services, sources, sections…) ;
// le cadre l'affiche sous l'entrée active. Un simple magasin, sans dépendance.

import { useLayoutEffect, useSyncExternalStore } from "react";

export type ItemSous = { nom: string; href: string; etat?: "ok" | "alerte" | "panne" | ""; actif?: boolean };
/** `attente` : nombre d'entrées dont le menu garde la place tant que la page n'a pas lu ses données. */
export type GroupeSous = { groupe: string; items: ItemSous[]; attente?: number };

let courant: { cle: string; groupes: GroupeSous[]; pret: boolean } | null = null;
const abonnes = new Set<() => void>();

function publier(v: typeof courant) {
  courant = v;
  abonnes.forEach((f) => f());
}

/** Publie la sous-liste de l'entrée `cle` (architecture, observer…) tant que la page est montée.
 *  `pret` : la page a lu ses données. Avant, un groupe encore vide garde dans le menu la place de `attente`
 *  entrées (1 par défaut) : la sous-liste ne pousse plus les entrées situées en dessous à l'arrivée des données.
 *  Publiée avant la première peinture (useLayoutEffect) : le menu ne s'affiche jamais sans elle. */
export function useSousMenu(cle: string, groupes: GroupeSous[], pret = true) {
  const signature = JSON.stringify(groupes);
  useLayoutEffect(() => {
    publier({ cle, groupes: JSON.parse(signature), pret });
    return () => {
      if (courant?.cle === cle) publier(null);
    };
  }, [cle, signature, pret]);
}

export function useSousMenuCourant(): typeof courant {
  return useSyncExternalStore(
    (f) => (abonnes.add(f), () => abonnes.delete(f)),
    () => courant,
    () => null,
  );
}
