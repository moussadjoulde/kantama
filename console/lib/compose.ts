// Déploiement compose : les paramètres signés d'un ordre core.compose.deploy / core.compose.rollback, construits
// UNIQUEMENT à partir de ce que l'agent annonce (commits, services build, gestes après déploiement). L'agent revérifie.

import type { SourceCompose } from "./api.ts";

/** Paramètres signés : commit complet, services dans l'ordre du manifeste, gestes tels que déclarés (absents s'il n'y en a pas). */
export function paramsCompose(src: Pick<SourceCompose, "services" | "after_deploy">, commit: string, services: string[]): Record<string, string> {
  const p: Record<string, string> = { commit, services: src.services.filter((s) => services.includes(s)).join(",") };
  if (src.after_deploy.length) p.after_deploy = src.after_deploy.join(",");
  return p;
}

/** Services à reconstruire pour revenir à `cible` : ceux des déploiements faits depuis (tous, à défaut). */
export function servicesDuRetour(src: Pick<SourceCompose, "services" | "history">, cible: string): string[] {
  const depuis: string[] = [];
  for (const e of src.history) {
    if (e.commit === cible && e.status === "succeeded") break;
    for (const s of e.services) if (!depuis.includes(s)) depuis.push(s);
    if (e.previous === cible) break;
  }
  const l = src.services.filter((s) => depuis.includes(s));
  return l.length ? l : [...src.services];
}
