// GET /v1/vue-ensemble (serveur/kantama_central/routes_vue.py) : le coup d'œil de la planche v8 (C:accueil).
import { decoderOrdre } from "./ordre";

export type JourDispo = { debut: number; dispo: number | null };
export type ProjetVueEnsemble = {
  nom: string;
  plateforme: { sorte: string; nom: string } | null;
  jours: JourDispo[];
  dispo: number | null;
  p95_ms: number | null;
  sondes: number;
  erreurs_24h: number;
  deploye_le: number | null;
  dernier_ordre: { id: string; action: string; statut: string; cree_le: number; signees: number; requises: number } | null;
  /** Lot K : dérives ouvertes, signées par l'agent (absent : central plus ancien). */
  derive?: { surveille: boolean; ouvertes: number; pannes: number; verifie_le: number | null };
  /** Lot M : budget du projet entier (absent : aucun budget, ou central plus ancien). */
  budget?: import("./budgets").JaugeBudget | null;
};
export type VueEnsemble = {
  a: number;
  projets: ProjetVueEnsemble[];
  plateformes: number;
  agents_en_ligne: number;
  erreurs_24h: number;
  ordres_signes_24h: number;
  sauvegardes: { declarees: number; testees: number };
  derives_ouvertes?: number;
};

/** 99,98 % */
export function pourcent(x: number | null | undefined): string {
  if (x === null || x === undefined) return "—";
  return `${(x * 100).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %`;
}

/** 1 240 ms */
export function ms(x: number | null | undefined): string {
  if (x === null || x === undefined) return "—";
  return `${x.toLocaleString("fr-FR").replace(/ /g, " ")} ms`;
}

/** Couleur d'un jour de disponibilité (bâtonnets « dp » de la planche). */
export function classeJour(d: number | null): string {
  if (d === null) return "k-vide";
  if (d >= 0.999) return "";
  return d >= 0.98 ? "a" : "r";
}

/** Durée écoulée courte : « 7 min », « 2 h », « 3 j » (alertes, dernier signe). */
export function duree(depuis: number | null | undefined, t = Date.now() / 1000): string {
  if (!depuis) return "—";
  const d = Math.max(0, t - depuis);
  if (d < 60) return `${Math.max(1, Math.round(d))} s`;
  if (d < 3600) return `${Math.round(d / 60)} min`;
  if (d < 86400) return `${Math.round(d / 3600)} h`;
  return `${Math.round(d / 86400)} j`;
}

const HM = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit" });
const JS = new Intl.DateTimeFormat("fr-FR", { weekday: "short" });
const JM = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short" });

/** Heure à la manière de la planche : « 07:12 », « hier 18:02 », « lun. 22:04 », « 3 nov. ». */
export function quand(at: number | null | undefined, t = Date.now() / 1000): string {
  if (!at) return "—";
  const d = new Date(at * 1000);
  const auj = new Date(t * 1000);
  auj.setHours(0, 0, 0, 0);
  const jours = Math.floor((auj.getTime() - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  if (jours <= 0) return HM.format(d);
  if (jours === 1) return `hier ${HM.format(d)}`;
  if (jours < 7) return `${JS.format(d)} ${HM.format(d)}`;
  return JM.format(d);
}

/** Titre d'un ordre : libellé de l'action, suivi des valeurs de ses paramètres (lues dans l'ordre signé). */
export function titreOrdre(libelle: string, params: Record<string, string | number | boolean> | null | undefined): string {
  const v = Object.entries(params ?? {})
    .filter(([k]) => !["batch", "credential_id", "public_key", "alg", "reason", "motif", "drifts", "observed"].includes(k))
    .map(([, x]) => String(x))
    .filter((x) => x.length <= 24)
    .slice(0, 2);
  return v.length ? `${libelle} · ${v.join(" · ")}` : libelle;
}

/** Titre d'un ordre de la liste : libellé + paramètres décodés dans ses octets exacts. */
export function titreDe(o: { libelle?: string; action: string; octets?: string }): string {
  let params: Record<string, string | number | boolean> | null = null;
  try {
    if (o.octets) params = decoderOrdre(o.octets).params;
  } catch {
    params = null;
  }
  return titreOrdre(o.libelle || o.action, params);
}
