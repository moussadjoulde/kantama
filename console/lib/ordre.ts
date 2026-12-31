// L'ordre tel qu'il sera signé : on l'AFFICHE à partir des octets exacts (jamais d'un résumé du
// central), on recalcule le défi soi-même et on le compare à celui proposé.

import type { BilanConnecteur, BilanSauvegarde } from "./api";
import { deB64, versB64 } from "./b64.ts";

export type ContenuOrdre = {
  v: number; id: string; agent: string; project: string; env: string; action: string;
  params: Record<string, string | number | boolean>; issued_at: number; expires_at: number; nonce: string;
  /** Écrans fidèles : paramètres gardés vérifiés par l'humain (heure), dans les octets signés. */
  verified?: Record<string, number>;
  /** Lot G : ordre « en différé » (jusqu'à 72 h), dans les octets signés ; l'agent applique cette validité. */
  deferred?: true;
  /** Lot J : étapes EXACTES d'une procédure (core.procedure.run), dans l'ordre ; l'agent refuse toute autre liste. */
  steps?: { action: string; params: Record<string, string | number | boolean> }[];
  /** Lot J : heure signée d'un ordre planifié (secondes Unix) ; l'agent ne l'exécute pas avant. */
  not_before?: number;
  /** Lot L : ordre d'urgence : justification et fin du délai de carence, signées par chaque gestionnaire. */
  emergency?: { reason: string; not_before: number };
};

export const DOMAINE_ORDRE = "kantama/ordre/v1";

export function decoderOrdre(octetsB64: string): ContenuOrdre {
  const texte = new TextDecoder("utf-8", { fatal: true }).decode(deB64(octetsB64));
  const o = JSON.parse(texte) as ContenuOrdre;
  if (o.v !== 1 || typeof o.id !== "string" || typeof o.action !== "string") throw new Error("Ordre illisible : refusez-le.");
  return o;
}

/** SHA-256("kantama/ordre/v1" ‖ 0x00 ‖ octets) — le défi que l'agent recalculera. */
export async function defiOrdre(octetsB64: string): Promise<Uint8Array<ArrayBuffer>> {
  const octets = deB64(octetsB64);
  const dom = new TextEncoder().encode(DOMAINE_ORDRE);
  const tout = new Uint8Array(dom.length + 1 + octets.length);
  tout.set(dom, 0);
  tout.set(octets, dom.length + 1);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", tout));
}

/** Lot G : validité signée de l'ordre (secondes) et s'il est « en différé ». Un ordre ordinaire vit 5 minutes. */
export function validiteOrdre(c: ContenuOrdre): { differe: boolean; duree: number } {
  return { differe: c.deferred === true, duree: c.expires_at - c.issued_at };
}

/** Lot G : une action peut-elle être signée en différé ? Mêmes règles que l'agent (qui décide). */
export function differable(action: string, irreversible?: boolean): boolean {
  return !/^core\.(trust|member|space|rp|project|freeze|policy|emergency)\./.test(action) && action !== "core.secrets.apply" && action !== "core.schedule.cancel" && !irreversible;
}

/** Durée lisible d'une validité : « 5 min », « 1 h », « 72 h ». */
export function dureeValidite(s: number): string {
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 3600)} h`;
}

/** Compte à rebours : « 4:12 » sous une heure, « 23 h 05 » au-delà (ordre en différé). */
export function rebours(secondes: number): string {
  const s = Math.max(0, Math.floor(secondes));
  if (s < 3600) return compteARebours(s);
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
}

/** Vérifie que le défi proposé par le central est bien celui des octets affichés. */
export async function defiConforme(octetsB64: string, defiPropose: string | null): Promise<Uint8Array<ArrayBuffer> | null> {
  const d = await defiOrdre(octetsB64);
  return defiPropose && versB64(d) === defiPropose ? d : null;
}

/** 16 bits du sceau : les 4 premiers chiffres hexadécimaux de SHA-256(id), comme la planche. */
export async function bitsSceau(id: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)));
  return ((h[0] << 8) | h[1]).toString(2).padStart(16, "0");
}

/** Résultat signé par l'agent (kantama/resultat/v1), relu dans ses octets exacts. */
export type ContenuResultat = {
  v: number; order_id: string; order_sha256: string; agent: string; action: string; status: "succeeded" | "failed" | "cancelled"; reason?: string;
  /** Lot J : procédure, résultat de chaque étape, heure signée d'un ordre planifié. */
  procedure?: string; steps?: import("./procedure").ResultatEtape[]; not_before?: number;
  commit?: string; image?: string; image_id?: string;
  target?: string; command?: string[]; exit_code?: number; duration_ms?: number; lines?: number; tail?: string[];
  service?: string; revision?: number; set?: string[]; unset?: string[]; file?: string; effect?: string;
  backup?: BilanSauvegarde;
  connector?: BilanConnecteur;
  started_at: number; finished_at: number;
};

export function decoderResultat(octetsB64: string): ContenuResultat | null {
  try {
    const r = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(deB64(octetsB64))) as ContenuResultat;
    return r.v === 1 && typeof r.order_id === "string" ? r : null;
  } catch {
    return null;
  }
}

/** Argv lisible, comme l'agent l'affiche : un élément avec espaces ou caractères spéciaux est entre guillemets simples. */
export function argvAffiche(argv: string[]): string {
  return argv.map((a) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
}

export function dureeMs(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

/** Actions exécutées par l'agent avec un déroulé : déploiement (lot 3), action métier et redémarrage (lot 4). */
export function executeeParAgent(action: string): boolean {
  return !action.startsWith("core.") || ["core.deploy", "core.rollback", "core.compose.deploy", "core.compose.rollback", "core.preview.deploy", "core.preview.remove", "core.service.restart", "core.secrets.apply", "core.backup.run", "core.backup.test", "core.trust.add", "core.trust.remove", "core.rp.add", "core.rp.remove", "core.procedure.run", "core.probe.check", "core.schedule.cancel"].includes(action) || gesteConnecteur(action) || politiqueAgent(action);
}

/** Lot I : ordre qui change la politique de l'agent (gel, plages, règles) ; préparé depuis l'écran Politiques. */
export function politiqueAgent(action: string): boolean {
  return /^core\.(freeze|policy)\./.test(action);
}

/** Lot 6 : geste sur une plateforme (liste fermée, exécuté par l'agent avec son jeton). */
export function gesteConnecteur(action: string): boolean {
  return /^core\.(vercel|cloudflare|supabase|eas|github)\.[a-z]+$/.test(action);
}

/** Taille lisible, comme l'agent : « 14,2 Mo ». */
export function taille(n: number | null | undefined): string {
  if (n == null) return "—";
  const unites: [number, string][] = [[2 ** 30, "Go"], [2 ** 20, "Mo"], [2 ** 10, "Kio"]];
  for (const [d, nom] of unites) if (n >= d) return `${(n / d).toFixed(1).replace(".", ",")} ${nom}`;
  return `${n} o`;
}

/** Période déclarée (secondes) : « 24 h », « 15 min », « 7 j ». */
export function periode(s: number | null | undefined): string {
  if (!s) return "—";
  if (s % 86400 === 0) return `${s / 86400} j`;
  if (s % 3600 === 0) return `${s / 3600} h`;
  if (s % 60 === 0) return `${s / 60} min`;
  return `${s} s`;
}

/** Commande déclarée, paramètres substitués (affichage seulement : l'agent fait sa propre substitution). */
export function commandeAffichee(commande: string[] | undefined, params: ContenuOrdre["params"]): string[] {
  return (commande ?? []).map((m) => m.replace(/\{(\w+)\}/g, (_, n: string) => (n in params ? String(params[n]) : `{${n}}`)));
}

export function idCourt(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

export function compteARebours(secondes: number): string {
  const s = Math.max(0, Math.floor(secondes));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const HEURE = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const JOUR = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function heure(t: number | null | undefined): string {
  return t ? HEURE.format(new Date(t * 1000)) : "—";
}

export function date(t: number | null | undefined): string {
  return t ? JOUR.format(new Date(t * 1000)) : "—";
}

export function ilYA(t: number | null | undefined, maintenant = Date.now() / 1000): string {
  if (!t) return "jamais";
  const d = Math.max(0, maintenant - t);
  if (d < 45) return "à l'instant";
  if (d < 3600) return `il y a ${Math.round(d / 60)} min`;
  if (d < 86400) return `il y a ${Math.round(d / 3600)} h`;
  return `il y a ${Math.round(d / 86400)} j`;
}

export const LIBELLES_STATUT: Record<string, string> = {
  draft: "À signer", waiting: "En attente de l'agent", sent: "Transmis à l'agent", accepted: "Accepté par l'agent",
  refused: "Refusé par l'agent", expired: "Expiré", abandoned: "Abandonné", succeeded: "Exécuté", failed: "Échec de l'exécution",
  scheduled: "Planifié · gardé par l'agent", cancelled: "Annulé avant son heure", retenu: "Retenu (résiliation ou carence d'urgence)",
};

/** Lot 5 : effet annoncé par l'agent après l'écriture du fichier de variables. */
export const EFFETS_VARIABLES: Record<string, string> = {
  redeployed: "service remis en ligne avec ses nouvelles variables (même version, sans reconstruire)",
  recreated: "service compose recréé : il lit ses nouvelles variables",
  no_version_online: "aucune version en ligne : la prochaine mise en ligne lira ces variables",
  restart_required: "fichier écrit ; le service ne le lit pas encore (voir la page Variables)",
  connector_reloaded: "jeton en place : l'agent a relu la plateforme avec lui",
};

/** Empreinte lisible, par groupes de 4 (« c41e 9a07 5d2f 7be0 »). */
export function groupee(e: string): string {
  return e.replace(/(.{4})(?=.)/g, "$1 ");
}

/** Environnement protégé (cadenas) : son nom COMMENCE par « prod » (production, prod-eu…).
 * « preproduction » ou « staging » ne le sont pas. */
export function estProduction(env: string): boolean {
  return /^prod/i.test(env);
}
