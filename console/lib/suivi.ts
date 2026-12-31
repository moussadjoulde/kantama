// Lot N2 : branchements à la pile de suivi. Types de GET /v1/projets/{nom}/suivi et mises en forme de la page Suivi.

import { nombre } from "./observation.ts";

export type RequeteProm = {
  id: string; label: string; unit: string; warn: number | null; critical: number | null; below: boolean;
  value: number | null; series: { labels: string; value: number | null }[]; error: string | null;
};
export type Moniteur = { id: number; name: string; status: "up" | "down" | "pending" | "maintenance" | "inconnu"; ping: number | null; uptime_24h: number | null; msg: string; time: string };
export type Probleme = { id: string; short_id: string; title: string; culprit: string; count: number; users: number; level: string; first_seen: string; last_seen: string; project: string };
export type SourceSuivi = {
  name: string; label: string; kind: "prometheus" | "loki" | "glitchtip" | "uptime_kuma" | "umami"; url: string; env: string; token: string | null;
  every: number; at: number; ok: boolean; error: string | null; latency_ms: number | null; echecs?: number;
  queries?: RequeteProm[]; monitors?: Moniteur[]; issues?: Probleme[]; streams?: string[];
  umami?: { pageviews: number | null; visitors: number | null; visits: number | null; bounces: number | null; totaltime: number | null; active: number | null };
};
export type SerieSuivi = { cle: "prom" | "kuma"; etiquette: string; moy: (number | null)[]; min: (number | null)[]; max: (number | null)[] };
export type VueSuivi = {
  agent: { id: string; hote: string; version: string; en_ligne: boolean } | null;
  sources: SourceSuivi[]; lu_le: number | null;
  debut: number; fin: number; pas: number; cases: number; series: SerieSuivi[];
  alertes: { id: string; titre: string; detail: string; gravite: "alerte" | "panne" }[];
  droit: boolean;
};
export type LigneLoki = { at: number; labels: string; text: string };
export type ReponseLoki = { lines: LigneLoki[]; total: number; truncated: boolean; query: string; since: number; until: number };

export const GENRES: Record<SourceSuivi["kind"], string> = {
  prometheus: "Prometheus", loki: "Loki", glitchtip: "GlitchTip", uptime_kuma: "Uptime Kuma", umami: "Umami",
};

/** Seuils franchis STRICTEMENT (au-dessus ; `below` : au-dessous), comme le central. */
export function etatRequete(q: Pick<RequeteProm, "value" | "warn" | "critical" | "below">): "ok" | "alerte" | "panne" {
  if (q.value === null) return "ok";
  const v = q.value;
  const franchi = (s: number) => (q.below ? v < s : v > s);
  if (q.critical !== null && franchi(q.critical)) return "panne";
  if (q.warn !== null && franchi(q.warn)) return "alerte";
  return "ok";
}

/** Valeur d'une requête avec son unité : « 0,42 r/s », « 1 234 », « — ». */
export function valeur(v: number | null, unite = ""): string {
  if (v === null) return "—";
  const a = Math.abs(v);
  const d = a >= 100 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : 3;
  return `${nombre(v, d)}${unite ? ` ${unite}` : ""}`;
}

/** « au-delà de 0,5 · critique 2 » ou « sous 1 · critique 0,5 » ; vide sans seuil. */
export function phraseSeuils(q: Pick<RequeteProm, "warn" | "critical" | "below" | "unit">): string {
  const sens = q.below ? "sous" : "au-delà de";
  const p: string[] = [];
  if (q.warn !== null) p.push(`alerte ${sens} ${valeur(q.warn, q.unit)}`);
  if (q.critical !== null) p.push(`panne ${sens} ${valeur(q.critical, q.unit)}`);
  return p.join(" · ");
}

export const LIBELLES_MONITEUR: Record<Moniteur["status"], string> = { up: "en ligne", down: "en panne", pending: "en attente", maintenance: "maintenance", inconnu: "inconnu" };

/** Disponibilité sur 24 h : 0,99583 → « 99,58 % ». */
export function dispo(u: number | null): string {
  return u === null ? "—" : `${nombre(u * 100, 2)} %`;
}

/** Âge d'une lecture : « il y a 12 s », « il y a 3 min », « il y a 2 h ». */
export function age(at: number, maintenant = Date.now() / 1000): string {
  const s = Math.max(0, Math.round(maintenant - at));
  if (s < 120) return `il y a ${s} s`;
  if (s < 7200) return `il y a ${Math.round(s / 60)} min`;
  return `il y a ${Math.round(s / 3600)} h`;
}
