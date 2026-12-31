// L'ordre tel qu'il sera signé, relu SUR LE TÉLÉPHONE à partir des octets exacts (jamais d'un résumé du
// central) : décodage strict, défi recalculé ici et comparé à celui proposé, sceau et nombre de l'ordre.
// Mêmes règles que la console (console/lib/ordre.ts) et que l'agent (docs/protocole-ordres-signes.md).

import { deB64, deUtf8, egaux, joindre, sha256, utf8, versB64 } from "./octets.ts";

export type Valeur = string | number | boolean;

export type ContenuOrdre = {
  v: number;
  id: string;
  agent: string;
  project: string;
  env: string;
  action: string;
  params: Record<string, Valeur>;
  issued_at: number;
  expires_at: number;
  nonce: string;
  /** Écrans fidèles (D83) : paramètres gardés vérifiés par l'humain (heure), dans les octets signés. */
  verified?: Record<string, number>;
  /** Lot G : ordre « en différé » (jusqu'à 72 h), dans les octets signés ; l'agent applique cette validité. */
  deferred?: true;
  /** Lot J : étapes EXACTES d'une procédure (core.procedure.run seulement), dans l'ordre ; l'agent refuse toute autre liste. */
  steps?: EtapeSignee[];
  /** Lot J : heure signée d'un ordre planifié (secondes Unix) ; exige deferred ; fenêtre d'exécution ≤ 1 h. */
  not_before?: number;
  /** Lot L : ordre d'urgence : justification et fin du délai de carence, signées par chaque gestionnaire. */
  emergency?: { reason: string; not_before: number };
};

/** Lot J : une étape d'une procédure, telle qu'elle est signée. */
export type EtapeSignee = { action: string; params?: Record<string, Valeur> };

export const DOMAINE_ORDRE = "kantama/ordre/v1";
const CHAMPS = new Set(["v", "id", "agent", "project", "env", "action", "params", "issued_at", "expires_at", "nonce", "verified", "deferred", "steps", "not_before", "emergency"]);
/** Lot G : plafond d'un ordre en différé (l'agent n'accepte jamais plus). */
export const DUREE_DIFFERE_MAX = 72 * 3600;
/** Lot J : fenêtre d'exécution d'un ordre planifié, au plus 1 h après son heure signée. */
export const FENETRE_PLANIFIE_MAX = 3600;
/** Lot L : délai de carence (24 h au plus) et fenêtre (1 h au plus) d'un ordre d'urgence. */
export const CARENCE_MAX = 24 * 3600;
export const FENETRE_URGENCE_MAX = 3600;
export const ACTION_PROCEDURE = "core.procedure.run";
/** Étapes d'une procédure : 10 au plus (D223). */
export const ETAPES_MAX = 10;
/** Ordres dont le contenu signé tient dans une pièce jointe que le téléphone ne relit pas (politique jointe,
 *  lot de variables chiffré) : ils se relisent et se signent dans la console, qui recalcule leur empreinte. */
export const PIECE_JOINTE = new Set(["core.policy.set", "core.secrets.apply"]);

export class OrdreIllisible extends Error {}

const valeurSimple = (v: unknown) => ["string", "number", "boolean"].includes(typeof v);
const objet = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const caracteres = (t: string) => Array.from(t).length;

/** Lot J : étapes signées bien formées (1 à 10, {action, params} et rien d'autre), seulement pour une procédure. */
function etapesValides(x: Record<string, unknown>): boolean {
  if (x.steps === undefined) return x.action !== ACTION_PROCEDURE;
  if (x.action !== ACTION_PROCEDURE || !Array.isArray(x.steps) || x.steps.length < 1 || x.steps.length > ETAPES_MAX) return false;
  return x.steps.every(
    (e) =>
      objet(e) &&
      Object.keys(e).every((k) => k === "action" || k === "params") &&
      typeof e.action === "string" &&
      e.action.length > 0 &&
      (e.params === undefined || (objet(e.params) && Object.values(e.params).every(valeurSimple))),
  );
}

/** Lot J : heure signée d'un ordre planifié : exige deferred ; not_before ≥ issued_at ; not_before < expires_at ≤ not_before + 1 h. */
function planificationValide(x: Record<string, unknown>): boolean {
  if (x.not_before === undefined) return true;
  const nb = x.not_before as number;
  return Number.isInteger(nb) && x.deferred === true && nb >= (x.issued_at as number) && nb < (x.expires_at as number) && (x.expires_at as number) - nb <= FENETRE_PLANIFIE_MAX;
}

/** Lot L : urgence signée : justification de 10 à 300 caractères sans caractère de contrôle ; ni en différé, ni planifiée,
 *  ni procédure, ni fermeture ; carence ≤ 24 h ; fenêtre ≤ 1 h après la carence. Mêmes règles que l'agent. */
function urgenceValide(x: Record<string, unknown>): boolean {
  if (x.emergency === undefined) return true;
  const u = x.emergency;
  if (!objet(u) || !Object.keys(u).every((k) => k === "reason" || k === "not_before") || typeof u.reason !== "string" || !Number.isInteger(u.not_before)) return false;
  const nb = u.not_before as number;
  return (
    caracteres(u.reason.trim()) >= 10 &&
    caracteres(u.reason) <= 300 &&
    !/\p{Cc}/u.test(u.reason) &&
    x.deferred === undefined &&
    x.not_before === undefined &&
    x.steps === undefined &&
    x.action !== ACTION_PROCEDURE &&
    x.action !== "core.space.close" &&
    nb >= (x.issued_at as number) &&
    nb - (x.issued_at as number) <= CARENCE_MAX &&
    (x.expires_at as number) > nb &&
    (x.expires_at as number) - nb <= FENETRE_URGENCE_MAX
  );
}

/** Validité signée permise : 5 minutes ; en différé 72 h ; urgence : carence + fenêtre. */
function dureeValide(x: Record<string, unknown>): boolean {
  const d = (x.expires_at as number) - (x.issued_at as number);
  if (x.emergency !== undefined) return d <= CARENCE_MAX + FENETRE_URGENCE_MAX;
  if (x.deferred === undefined) return d <= 300;
  return x.deferred === true && d <= DUREE_DIFFERE_MAX;
}

/** Décode les octets de l'ordre. Tout écart au protocole (UTF-8 invalide, champ inconnu ou mal typé,
 *  durée > 5 min) rend l'ordre illisible : on ne le signe pas. L'agent revérifie tout de toute façon. */
export function decoderOrdre(octetsB64: string): ContenuOrdre {
  let o: unknown;
  try {
    o = JSON.parse(deUtf8(deB64(octetsB64)));
  } catch {
    throw new OrdreIllisible("Ordre illisible : refusez-le.");
  }
  const x = o as Record<string, unknown>;
  const ok =
    typeof x === "object" &&
    x !== null &&
    !Array.isArray(x) &&
    Object.keys(x).every((k) => CHAMPS.has(k)) &&
    x.v === 1 &&
    typeof x.id === "string" &&
    /^[A-Za-z0-9_-]{16,64}$/.test(x.id) &&
    typeof x.agent === "string" &&
    typeof x.project === "string" &&
    typeof x.env === "string" &&
    typeof x.action === "string" &&
    typeof x.nonce === "string" &&
    Number.isInteger(x.issued_at) &&
    Number.isInteger(x.expires_at) &&
    (x.expires_at as number) > (x.issued_at as number) &&
    // 5 minutes ; lot G : jusqu'à 72 h si l'ordre porte « deferred: true » (jamais false) ; lot L : carence + fenêtre.
    dureeValide(x) &&
    objet(x.params) &&
    Object.values(x.params).every(valeurSimple) &&
    (x.verified === undefined || (objet(x.verified) && Object.values(x.verified).every((v) => Number.isInteger(v)))) &&
    etapesValides(x) &&
    planificationValide(x) &&
    urgenceValide(x);
  if (!ok) throw new OrdreIllisible("Ordre illisible : refusez-le.");
  if (PIECE_JOINTE.has(x.action as string)) {
    throw new OrdreIllisible("Cet ordre signe une pièce jointe (politique ou lot de variables) que le téléphone ne relit pas : relisez-le et signez-le dans la console.");
  }
  return x as unknown as ContenuOrdre;
}

/** Lot J : étapes signées d'une procédure (vide pour un autre ordre). */
export function etapesDe(c: ContenuOrdre | null | undefined): EtapeSignee[] {
  return c?.action === ACTION_PROCEDURE && Array.isArray(c.steps) ? c.steps : [];
}

/** Lot J : fenêtre d'exécution signée d'un ordre planifié : de not_before à expires_at ; null sinon. */
export function planification(c: ContenuOrdre | null | undefined): { a: number; jusqua: number } | null {
  return c && c.not_before !== undefined ? { a: c.not_before, jusqua: c.expires_at } : null;
}

/** Lot L : urgence signée : justification, fin de la carence et fin de la fenêtre ; null sinon. */
export function urgence(c: ContenuOrdre | null | undefined): { raison: string; a: number; jusqua: number; carence: number } | null {
  return c?.emergency ? { raison: c.emergency.reason, a: c.emergency.not_before, jusqua: c.expires_at, carence: c.emergency.not_before - c.issued_at } : null;
}

/** SHA-256("kantama/ordre/v1" ‖ 0x00 ‖ octets) — le défi que l'agent recalculera. */
export function defiOrdre(octetsB64: string): Uint8Array {
  return sha256(joindre(utf8(DOMAINE_ORDRE), new Uint8Array([0]), deB64(octetsB64)));
}

/** Le défi proposé par le central est-il celui des octets affichés ? Sinon, on ne signe pas. */
export function defiConforme(octetsB64: string, defiPropose: string | null | undefined): Uint8Array | null {
  if (!defiPropose) return null;
  const d = defiOrdre(octetsB64);
  try {
    return egaux(d, deB64(defiPropose)) ? d : null;
  } catch {
    return null;
  }
}

/** 16 bits du sceau : les 2 premiers octets de SHA-256(id), comme la planche et la console. */
export function bitsSceau(id: string): string {
  const h = sha256(utf8(id));
  return ((h[0] << 8) | h[1]).toString(2).padStart(16, "0");
}

/** Nombre de l'ordre (D79) : 10 à 99, tiré de SHA-256("kantama/nombre/v1:" + id), le même sur chaque appareil. */
export function nombreOrdre(id: string): number {
  return 10 + (sha256(utf8(`kantama/nombre/v1:${id}`))[0] % 90);
}

/** Les trois nombres proposés (planche M:ordre-nombre) : le bon et deux leurres tirés des octets suivants
 *  du même condensé (écart d'au moins 3), triés. Aucun n'est présélectionné. */
export function choixNombre(id: string): number[] {
  const h = sha256(utf8(`kantama/nombre/v1:${id}`));
  const choix = [10 + (h[0] % 90)];
  for (let i = 1; i < h.length && choix.length < 3; i++) {
    const c = 10 + (h[i] % 90);
    if (choix.every((x) => Math.abs(c - x) >= 3)) choix.push(c);
  }
  for (let c = 10; choix.length < 3; c += 7) if (choix.every((x) => Math.abs(c - x) >= 3)) choix.push(c); // jamais atteint en pratique
  return choix.sort((a, b) => a - b);
}

/** Titre d'un ordre : libellé de l'action, suivi des valeurs de ses paramètres (lues dans l'ordre signé). */
export function titreOrdre(libelle: string, params: Record<string, Valeur> | null | undefined): string {
  const v = Object.entries(params ?? {})
    .filter(([k]) => !["batch", "credential_id", "public_key", "alg", "reason", "motif"].includes(k))
    .map(([, x]) => String(x))
    .filter((x) => x.length <= 24)
    .slice(0, 2);
  return v.length ? `${libelle} · ${v.join(" · ")}` : libelle;
}

/** Environnement protégé (cadenas) : son nom COMMENCE par « prod ». */
export function estProduction(env: string): boolean {
  return /^prod/i.test(env);
}

/** Commande déclarée, paramètres substitués (affichage seulement : l'agent fait sa propre substitution). */
export function commandeAffichee(commande: string[] | undefined, params: Record<string, Valeur>): string[] {
  return (commande ?? []).map((m) => m.replace(/\{(\w+)\}/g, (_, n: string) => (n in params ? String(params[n]) : `{${n}}`)));
}

/** Commande en lignes, comme la planche (gd-cmd) : le programme jusqu'à la première option longue, puis une
 *  ligne par option « --clé valeur ». */
export function lignesCommande(argv: string[]): { tete: string; options: { cle: string; valeur: string }[] } {
  const i = argv.findIndex((a) => a.startsWith("--"));
  const tete = (i < 0 ? argv : argv.slice(0, i)).map(citer).join(" ");
  const options: { cle: string; valeur: string }[] = [];
  for (let k = i < 0 ? argv.length : i; k < argv.length; k++) {
    const a = argv[k];
    if (a.startsWith("--") && k + 1 < argv.length && !argv[k + 1].startsWith("--")) {
      options.push({ cle: a, valeur: citer(argv[++k]) });
    } else options.push({ cle: citer(a), valeur: "" });
  }
  return { tete, options };
}

function citer(a: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`;
}

export function idCourt(id: string): string {
  return id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

export function compteARebours(secondes: number): string {
  const s = Math.max(0, Math.floor(secondes));
  // Lot G : un ordre en différé vit jusqu'à 72 h : « 23 h 05 » au-delà d'une heure.
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Lot G : validité signée de l'ordre (secondes) : 300, ou celle choisie en différé. */
export function validite(c: ContenuOrdre | null): number {
  return c ? c.expires_at - c.issued_at : 300;
}

/** Résultat signé par l'agent (kantama/resultat/v1), relu dans ses octets exacts. */
export type ContenuResultat = {
  v: number;
  order_id: string;
  agent: string;
  action: string;
  status: "succeeded" | "failed";
  reason?: string;
  target?: string;
  command?: string[];
  exit_code?: number;
  duration_ms?: number;
  tail?: string[];
  effect?: string;
  started_at: number;
  finished_at: number;
};

export function decoderResultat(octetsB64: string): ContenuResultat | null {
  try {
    const r = JSON.parse(deUtf8(deB64(octetsB64))) as ContenuResultat;
    return r.v === 1 && typeof r.order_id === "string" ? r : null;
  } catch {
    return null;
  }
}

/** Reçu signé par l'agent (kantama/recu/v1). */
export type ContenuRecu = { v: number; order_id: string; order_sha256: string; agent: string; status: "accepted" | "refused"; reason?: string | null; at: number };

export function decoderRecu(octetsB64: string): ContenuRecu | null {
  try {
    const r = JSON.parse(deUtf8(deB64(octetsB64))) as ContenuRecu;
    return r.v === 1 && typeof r.order_id === "string" ? r : null;
  } catch {
    return null;
  }
}

export function dureeMs(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toLocaleString("fr-FR", { maximumFractionDigits: 1 })} s` : `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, "0")} s`;
}

export { versB64 };
