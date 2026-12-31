// Lot N1 : ressources de l'hôte. Types de GET /v1/projets/{nom}/hote et mises en forme de la page Serveur.

import { nombre, octets } from "./observation.ts";

export type DisqueHote = {
  mount: string; fs: string; total: number | null; free: number | null; avail: number | null; used: number | null;
  used_pct: number | null; inodes: number | null; inodes_free: number | null; inodes_pct: number | null;
};
export type ReleveHote = {
  cpu: number | null; cores: number | null; mem_total: number | null; mem_available: number | null; mem_pct: number | null;
  swap_total: number | null; swap_free: number | null; swap_pct: number | null; load1: number | null; load5: number | null; load15: number | null;
  uptime: number | null; disks: DisqueHote[]; net: { iface: string; rx: number | null; tx: number | null }[]; errors: string[]; unavailable: string | null;
};
export type Prevision = {
  methode: string; heures: number; couverture_h: number; etat: "insuffisant" | "stable" | "croissance";
  pente_octets_j?: number; r2?: number; jours?: number; plein_le?: number;
};
export type SeuilsHote = {
  disque: number; disque_panne: number; inodes: number; memoire: number; processeur: number; charge: number;
  soutien_s: number; prevision_j: number; prevision_panne_j: number;
};
export type SerieHote = { cle: string; etiquette: string; moy: (number | null)[]; max: (number | null)[] };
export type VueHote = {
  agent: { id: string; hote: string; version: string; systeme: string } | null;
  releve: ReleveHote | null; releve_le: number | null;
  debut: number; fin: number; pas: number; cases: number;
  series: SerieHote[];
  previsions: Record<string, Prevision>;
  seuils: SeuilsHote; defauts: SeuilsHote; bornes: Record<keyof SeuilsHote, [number, number]>;
  droit: boolean; gestionnaire: boolean;
  alertes: { id: string; titre: string; detail: string; gravite: "alerte" | "panne"; etat: string; ouverte_le: number }[];
};

export type Etat = "ok" | "alerte" | "panne";

/** État d'un disque d'après les seuils du projet (le central juge les alertes ; ceci colore la ligne). */
export function etatDisque(d: Pick<DisqueHote, "used_pct" | "inodes_pct" | "inodes">, s: SeuilsHote): Etat {
  if (d.used_pct !== null && d.used_pct >= s.disque_panne) return "panne";
  if ((d.used_pct !== null && d.used_pct >= s.disque) || (d.inodes && d.inodes_pct !== null && d.inodes_pct >= s.inodes)) return "alerte";
  return "ok";
}

/** État d'une prévision : panne, alerte ou rien, selon les seuils en jours. */
export function etatPrevision(p: Prevision | undefined, s: SeuilsHote): Etat {
  if (!p || p.etat !== "croissance" || p.jours === undefined) return "ok";
  if (p.jours <= s.prevision_panne_j) return "panne";
  return p.jours <= s.prevision_j ? "alerte" : "ok";
}

/** « plein dans 12 jours (30 nov.) », « stable ou en baisse sur 48 h relevées », « pas assez de mesures (…) ». */
export function phrasePrevision(p: Prevision | undefined): string {
  if (!p) return "—";
  if (p.etat === "insuffisant") return `pas assez de mesures (${nombre(p.couverture_h, 0)} h sur 24)`;
  if (p.etat === "stable") return `stable ou en baisse sur ${p.heures} h relevées`;
  const j = p.jours ?? 0;
  const quand = p.plein_le && j <= 730 ? new Date(p.plein_le * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "short", timeZone: "UTC" }) : "";
  const duree = j > 730 ? `plus de ${nombre(Math.floor(j / 365), 0)} ans` : j < 1 ? "moins d'un jour" : `${nombre(j, j < 10 ? 1 : 0)} jours`;
  return `plein dans ${duree}${quand ? ` (${quand})` : ""}`;
}

/** « +2 Go par jour · R² 0,98 ». */
export function detailPrevision(p: Prevision | undefined): string {
  if (!p || p.etat !== "croissance") return "";
  return `+${octets(p.pente_octets_j ?? 0)} par jour · R² ${nombre(p.r2 ?? 0, 2)}`;
}

/** Débit réseau en octets par seconde. */
export function debit(v: number | null): string {
  if (v === null) return "—";
  return `${octets(Math.round(v))}/s`;
}

/** Durée depuis le démarrage : « 12 j 4 h », « 3 h 20 min ». */
export function dureeDepuis(s: number | null): string {
  if (s === null) return "—";
  const j = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (j) return `${j} j ${h} h`;
  return h ? `${h} h ${m} min` : `${m} min`;
}

/** Une série (clé, étiquette) ou des cases vides. */
export function serieHote(v: VueHote | null, cle: string, etiquette = ""): (number | null)[] {
  return v?.series.find((s) => s.cle === cle && s.etiquette === etiquette)?.moy ?? [];
}

/** Charge rapportée au nombre de cœurs (le seuil est « par cœur »). */
export function chargeParCoeur(r: Pick<ReleveHote, "load1" | "cores"> | null): number | null {
  if (!r || r.load1 === null) return null;
  return r.load1 / Math.max(1, r.cores ?? 1);
}
