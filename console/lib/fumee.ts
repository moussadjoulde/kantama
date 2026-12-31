// Tests de fumée (source.smoke) : les rapports portés par le résultat d'un ordre — celui du déploiement lui-même
// (core.compose.deploy / rollback), ou ceux des étapes d'une procédure (« Mettre en production »), dans l'ordre.

import type { RapportFumee } from "./api";

type AvecFumee = { compose?: { smoke?: RapportFumee | null } | null };

export function rapportsFumee(resultat: (AvecFumee & { steps?: AvecFumee[] | null }) | null | undefined): RapportFumee[] {
  if (!resultat) return [];
  return [resultat.compose?.smoke, ...(resultat.steps ?? []).map((e) => e.compose?.smoke)].filter((x): x is RapportFumee => !!x);
}

/** Les vérifications en échec d'un rapport, pour un résumé d'une ligne. */
export function resumeFumee(r: RapportFumee): string {
  const ko = r.checks.filter((v) => !v.ok);
  if (!ko.length) return `${r.checks.length} vérification${r.checks.length > 1 ? "s" : ""} réussie${r.checks.length > 1 ? "s" : ""}`;
  return ko.map((v) => `${v.name} : ${v.reason ?? "en échec"}`).join(" · ");
}
