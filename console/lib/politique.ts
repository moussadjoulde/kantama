// Lot I : politiques signées (gel, plages horaires, règles par environnement), appliquées par l'AGENT.
// Ce module sert la console : relire une politique jointe à un ordre core.policy.set (empreinte recalculée ici),
// la résumer, et prévoir dans le navigateur « ce qui se passerait maintenant » avec une politique en cours
// d'écriture (fuseau lu par Intl, comme l'agent le lit dans sa base IANA). L'agent seul décide.

import { deB64 } from "./b64.ts";

export type Jour = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
export const JOURS: Jour[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
export const JOURS_FR: Record<Jour, string> = { mon: "lun", tue: "mar", wed: "mer", thu: "jeu", fri: "ven", sat: "sam", sun: "dim" };
export type Plage = { env: string; days: Jour[]; from: string; to: string };
export type Regle = { env: string; action: string; min_signers?: number; deny?: boolean };
/** Pièce jointe de core.policy.set (sans les gels, qui ont leurs propres ordres). */
export type DocumentPolitique = { version: 1; timezone: string; windows: Plage[]; rules: Regle[]; emergency?: import("./urgence").SectionUrgence };
export type Gel = { env: string; until: number; reason: string; until_local?: string; set_at?: number; set_by_order?: string };
/** Ce que l'agent annonce (inventaire « policy »), tel que le central le relaie. */
export type PolitiqueAgent = {
  sha256: string; timezone?: string; freezes?: Gel[]; windows?: Plage[]; rules?: Regle[]; set_at?: number | null; set_by_order?: string | null;
  unreadable?: boolean; open?: Record<string, [number, number][]>; open_horizon?: [number, number] | null; summary?: Record<string, string>; clock?: number | null;
  /** Lot L : section d'urgence appliquée par l'agent ; emergency_v : l'agent connaît l'urgence. */
  emergency?: import("./urgence").SectionUrgence; emergency_v?: number;
};
export type Verdict = { etat: "permis" | "refuse" | "inconnu" | "non_protege"; raison: string | null; regle?: "gel" | "plage" | "deny"; jusqua?: number | null; min_signers: number; applique?: boolean };

/** Gestes que ni le gel ni les plages n'empêchent (les mêmes que l'agent). */
export const SECOURS = ["core.rollback", "core.compose.rollback", "core.service.restart", "core.preview.remove", "core.backup.run", "core.backup.test"];
export const LIBELLES_SECOURS: Record<string, string> = {
  "core.rollback": "revenir à la version précédente",
  "core.compose.rollback": "revenir à un commit déjà déployé",
  "core.service.restart": "redémarrer un service",
  "core.preview.remove": "retirer une prévisualisation",
  "core.backup.run": "sauvegarder",
  "core.backup.test": "essayer une restauration",
};

const minutes = (h: string) => Number(h.slice(0, 2)) * 60 + Number(h.slice(3, 5));

/** « lun–ven 09:00–17:00 ; sam 10:00–12:00 » (le même résumé que les refus de l'agent). */
export function resumePlages(plages: Plage[]): string {
  return plages
    .map((w) => {
      const i = w.days.map((d) => JOURS.indexOf(d)).sort((a, b) => a - b);
      const contigu = i.length > 2 && i.every((x, k) => k === 0 || x === i[k - 1] + 1);
      const jours = contigu ? `${JOURS_FR[JOURS[i[0]]]}–${JOURS_FR[JOURS[i[i.length - 1]]]}` : i.map((x) => JOURS_FR[JOURS[x]]).join(", ");
      return `${jours} ${w.from}–${w.to}`;
    })
    .join(" ; ");
}

/** Jour et minute de `t` (secondes Unix) dans le fuseau `tz`, lus par Intl. */
export function local(t: number, tz: string): { jour: Jour; minute: number } {
  const p = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(t * 1000));
  const v = (k: string) => p.find((x) => x.type === k)?.value ?? "";
  return { jour: v("weekday").toLowerCase().slice(0, 3) as Jour, minute: Number(v("hour")) * 60 + Number(v("minute")) };
}

/** `t` tombe-t-il dans l'une des plages (fuseau de la politique) ? */
export function dansPlages(plages: Plage[], t: number, tz: string): boolean {
  const { jour, minute } = local(t, tz);
  return plages.some((w) => w.days.includes(jour) && minute >= minutes(w.from) && minute < minutes(w.to));
}

/** Aperçu, pour un ordre ordinaire de `env` à l'instant `t`, d'une politique ÉCRITE dans la console. */
export function apercu(doc: DocumentPolitique, gels: Gel[], env: string, t: number): { permis: boolean; raison: string } {
  const g = gels.find((x) => x.env === env && t < x.until);
  if (g) return { permis: false, raison: `gelé jusqu'au ${dateLocale(g.until, doc.timezone)}${g.reason ? ` (${g.reason})` : ""}` };
  const plages = doc.windows.filter((w) => w.env === env);
  if (plages.length && !dansPlages(plages, t, doc.timezone)) return { permis: false, raison: `hors des heures autorisées (${resumePlages(plages)})` };
  return { permis: true, raison: plages.length ? `dans les heures autorisées (${resumePlages(plages)})` : "aucune plage : à toute heure" };
}

export function dateLocale(t: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat("fr-FR", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(t * 1000));
  } catch {
    return new Date(t * 1000).toISOString();
  }
}

/** Fuseau valable pour Intl (le navigateur) ; l'agent revérifie dans sa propre base. */
export function fuseauValable(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return tz !== "" && tz.toLowerCase() !== "local";
  } catch {
    return false;
  }
}

/** SHA-256 hexadécimal des octets exacts d'une pièce jointe (base64url). */
export async function empreintePiece(octetsB64: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", deB64(octetsB64));
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Relecture d'un core.policy.set : la pièce jointe est celle que l'ordre signe, et elle se lit. */
export async function verifierPiece(octetsB64: string, empreinteSignee: unknown): Promise<{ doc: DocumentPolitique | null; erreur: string | null }> {
  if ((await empreintePiece(octetsB64)) !== empreinteSignee) return { doc: null, erreur: "La politique jointe n'est pas celle que l'ordre signe (empreinte différente) : ne le signez pas." };
  try {
    const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(deB64(octetsB64))) as DocumentPolitique;
    if (doc.version !== 1 || !Array.isArray(doc.windows) || !Array.isArray(doc.rules)) throw new Error("forme");
    return { doc, erreur: null };
  } catch {
    return { doc: null, erreur: "La politique jointe est illisible : ne la signez pas." };
  }
}

/** Phrase d'une règle : « interdite » ou « 2 membres distincts ». */
export function phraseRegle(r: Regle): string {
  return r.deny ? "interdite" : `${r.min_signers} membres distincts`;
}
