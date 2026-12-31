// Lot J : procédures (étapes signées en un seul ordre) et ordres planifiés (heure signée, attendue par l'agent).
// Tout se relit dans les OCTETS de l'ordre (jamais dans un résumé du central) : la console affiche les étapes exactes
// qu'elle fait signer, et l'heure telle qu'elle est signée.

import type { ContenuOrdre } from "./ordre.ts";

export type EtapeSignee = { action: string; params: Record<string, string | number | boolean> };
/** Résultat d'une étape, dans le résultat signé de la procédure. */
export type ResultatEtape = {
  step: number; action: string; status: "succeeded" | "failed" | "refused" | "skipped"; reason?: string;
  target?: string; command?: string[]; exit_code?: number; duration_ms?: number; started_at?: number; finished_at?: number;
  /** Déploiement compose dans une procédure : son bilan (tests de fumée compris). */
  compose?: import("./api").BilanCompose | null;
};

export const ACTION_PROCEDURE = "core.procedure.run";
export const ACTION_ANNULATION = "core.schedule.cancel";
/** Fenêtre d'exécution maximale d'un ordre planifié (ordre.FenetreMax de l'agent). */
export const FENETRE_MAX_S = 3600;

/** Les étapes signées d'un ordre (vide s'il n'est pas une procédure). */
export function etapesDe(c: ContenuOrdre | null): EtapeSignee[] {
  return c && c.action === ACTION_PROCEDURE && Array.isArray(c.steps) ? c.steps : [];
}

/** L'heure signée d'un ordre planifié et sa fenêtre, lues dans les octets ; null pour un ordre ordinaire. */
export function planificationDe(c: ContenuOrdre | null): { a: number; fin: number; fenetre: number } | null {
  if (!c || typeof c.not_before !== "number") return null;
  return { a: c.not_before, fin: c.expires_at, fenetre: c.expires_at - c.not_before };
}

/** Mêmes règles de forme que l'agent (qui décide) : deferred, not_before ≥ issued_at, fenêtre de 1 h au plus. */
export function planificationValide(c: ContenuOrdre): boolean {
  const p = planificationDe(c);
  if (!p) return true;
  return c.deferred === true && p.a >= c.issued_at && p.a < p.fin && p.fenetre <= FENETRE_MAX_S;
}

/** Les étapes signées sont-elles celles annoncées par l'agent (mêmes actions, même ordre, paramètres fixés égaux) ? */
export function conformeA(etapes: EtapeSignee[], declarees: { action: string; fixes: Record<string, string | number | boolean> }[]): boolean {
  if (etapes.length !== declarees.length) return false;
  return etapes.every((e, i) => e.action === declarees[i].action && Object.entries(declarees[i].fixes).every(([k, v]) => String(e.params[k]) === String(v)));
}

/** « dans 2 h 05 », « dans 4 min », « maintenant », « il y a 3 min ». */
export function dans(secondes: number): string {
  const s = Math.round(secondes);
  if (Math.abs(s) < 30) return "maintenant";
  const a = Math.abs(s);
  const t = a < 3600 ? `${Math.round(a / 60)} min` : a < 86400 ? `${Math.floor(a / 3600)} h ${String(Math.floor((a % 3600) / 60)).padStart(2, "0")}` : `${Math.floor(a / 86400)} j ${Math.floor((a % 86400) / 3600)} h`;
  return s > 0 ? `dans ${t}` : `il y a ${t}`;
}

/** Fenêtre lisible : « 30 min », « 1 h ». */
export function fenetre(s: number): string {
  return s % 3600 === 0 ? `${s / 3600} h` : `${Math.round(s / 60)} min`;
}

/** Valeur d'un champ <input type="datetime-local"> (heure de cet appareil) → secondes Unix ; null si illisible. */
export function depuisChampLocal(v: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** Secondes Unix → valeur d'un champ <input type="datetime-local"> (heure de cet appareil). */
export function versChampLocal(t: number): string {
  const d = new Date(t * 1000);
  const z = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`;
}

/** Fuseau de cet appareil, tel que le navigateur le donne (« Africa/Conakry »). */
export function fuseauAppareil(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export const STATUTS_ETAPE: Record<ResultatEtape["status"], string> = {
  succeeded: "réussie",
  failed: "en échec",
  refused: "refusée au départ",
  skipped: "non exécutée",
};

/** Ligne du déroulé qui ouvre ou ferme une étape (« etape », « etape_fin ») : rang lu dans le texte (« 2/3 · … »). */
export function rangEtape(etape: string, texte: string): number | null {
  if (etape !== "etape" && etape !== "etape_fin") return null;
  const m = /^(\d+)\/\d+ · /.exec(texte);
  return m ? Number(m[1]) : null;
}
