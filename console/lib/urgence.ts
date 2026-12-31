// Lot L : accès d'urgence (bris de glace) et revue des accès. La console RELIT l'urgence dans les octets exacts de
// l'ordre (justification, fin de la carence, fenêtre), jamais dans un résumé du central ; elle recalcule le défi d'un
// rapport de revue avant de le faire confirmer par passkey. L'agent seul décide de l'urgence.

import { deB64, versB64 } from "./b64.ts";
import type { ContenuOrdre } from "./ordre.ts";

/** Bornes de l'agent (ordre.JustificationMin / Max, politique.CarenceMax, FenetreUrgenceMax). */
export const JUSTIFICATION_MIN = 10;
export const JUSTIFICATION_MAX = 300;
export const CARENCE_MAX = 24 * 3600;
export const FENETRE_MAX = 3600;

export type UrgenceSignee = { justification: string; a: number; fin: number; carence: number; fenetre: number };

/** L'urgence telle qu'elle est signée (null : ordre ordinaire). */
export function urgenceDe(c: ContenuOrdre | null | undefined): UrgenceSignee | null {
  const u = c?.emergency;
  if (!c || !u || typeof u.not_before !== "number") return null;
  return { justification: String(u.reason ?? ""), a: u.not_before, fin: c.expires_at, carence: u.not_before - c.issued_at, fenetre: c.expires_at - u.not_before };
}

/** Forme d'une urgence signée : mêmes règles que l'agent (qui revérifie tout, politique comprise). */
export function urgenceValide(c: ContenuOrdre): boolean {
  const u = urgenceDe(c);
  if (!u) return false;
  const n = u.justification.trim().length;
  return (
    n >= JUSTIFICATION_MIN && u.justification.length <= JUSTIFICATION_MAX && !/[\u0000-\u001f\u007f]/.test(u.justification) &&
    c.deferred === undefined && c.not_before === undefined && c.steps === undefined &&
    u.carence >= 0 && u.carence <= CARENCE_MAX && u.fenetre > 0 && u.fenetre <= FENETRE_MAX
  );
}

/** Message d'erreur d'une justification saisie (null : elle convient). */
export function erreurJustification(texte: string): string | null {
  const j = texte.split(/\s+/).filter(Boolean).join(" ");
  if (j.length < JUSTIFICATION_MIN) return `Au moins ${JUSTIFICATION_MIN} caractères : ce que vous faites, et pourquoi maintenant.`;
  if (j.length > JUSTIFICATION_MAX) return `${JUSTIFICATION_MAX} caractères au plus.`;
  return null;
}

export const LIBELLES_REGLES: Record<string, string> = { freeze: "gel", windows: "plages horaires", deny: "action interdite" };

/** Section emergency de la politique de l'agent (telle qu'il l'annonce, telle qu'on la lui signe). */
export type SectionUrgence = { envs: string[]; members?: string[]; signers: number; delay: number; duration: number; bypass: string[]; actions?: string[] };

/** « 15 min », « 2 h », « 1 h 30 », « aucune » pour 0. */
export function duree(s: number): string {
  if (s <= 0) return "aucune";
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? `${h} h ${String(m).padStart(2, "0")}` : `${h} h`;
}

/** « 2 gestionnaires distincts · carence aucune · fenêtre 15 min · franchit : gel ». */
export function resumeSection(u: SectionUrgence): string {
  return [
    `${u.signers} gestionnaires distincts`,
    `carence ${duree(u.delay)}`,
    `fenêtre ${duree(u.duration)}`,
    `franchit : ${u.bypass.map((b) => LIBELLES_REGLES[b] ?? b).join(", ")}`,
  ].join(" · ");
}

/** Contrôle d'une section saisie dans l'écran Politiques (l'agent refait le sien). */
export function erreurSection(u: SectionUrgence, envs: string[]): string | null {
  if (!u.envs.length || u.envs.some((e) => !envs.includes(e))) return "Choisissez au moins un environnement de l'agent.";
  if (u.signers < 2 || u.signers > 5) return "De 2 à 5 gestionnaires distincts.";
  if (u.delay < 0 || u.delay > CARENCE_MAX) return "Carence de 0 à 24 h.";
  if (u.duration < 300 || u.duration > FENETRE_MAX) return "Fenêtre de 5 min à 1 h.";
  if (!u.bypass.length) return "Au moins une règle à franchir.";
  return null;
}

// ── Revue des accès ───────────────────────────────────────────────────────────
export const DOMAINE_REVUE = "kantama/revue-acces/v1";

/** SHA-256("kantama/revue-acces/v1" ‖ 0x00 ‖ octets du rapport), en base64url : le défi que la passkey signe. */
export async function defiRevue(octetsB64: string): Promise<string> {
  const octets = deB64(octetsB64);
  const dom = new TextEncoder().encode(DOMAINE_REVUE);
  const tout = new Uint8Array(dom.length + 1 + octets.length);
  tout.set(dom, 0);
  tout.set(octets, dom.length + 1);
  return versB64(new Uint8Array(await crypto.subtle.digest("SHA-256", tout)));
}

export type ElementRapport = { id: string; nom: string; genre: string; libelle: string; decision: "confirme" | "retire" | null; decide_par: string | null; non_revu_le: number | null; signalements: string[] };
export type RapportRevue = {
  format: string; id: string; ouverte_le: number; echeance: number; close_le: number; close_par: { id: string; nom: string };
  elements: ElementRapport[]; resume: { elements: number; confirmes: number; retires: number; a_revoir: number; non_revus_a_echeance: number; signales: number };
};

/** Le rapport de revue relu dans ses octets exacts (null : illisible ou d'un autre format). */
export function decoderRapport(octetsB64: string): RapportRevue | null {
  try {
    const r = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(deB64(octetsB64))) as RapportRevue;
    return r.format === DOMAINE_REVUE && Array.isArray(r.elements) ? r : null;
  } catch {
    return null;
  }
}

export const LIBELLES_GENRES: Record<string, string> = {
  role: "Rôle", passkey: "Passkey", jeton_mcp: "Jeton d'assistant", jeton_scim: "Jeton SCIM", depart: "Départ",
};
