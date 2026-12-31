// Lot M (§51) : budgets de coûts. Types de GET /v1/budgets (serveur/kantama_central/budgets.py) et petites fonctions pures
// d'affichage. Rien ici ne calcule un coût : les montants viennent du central en chaînes décimales exactes, chacun dans
// SA devise ; la console ne convertit jamais et n'additionne jamais deux devises.

export type LigneBudget = { projet: string; plateforme: string; connecteur: string | null; libelle: string; source: "api" | "saisi"; devise: string; montant: string; releve_le: number | null };
export type ProjectionBudget =
  | { disponible: false; raison: string; methode: string }
  | {
      disponible: true; montant: string; mois_termine: boolean; fixes: string | null; methode: string; pct?: string; depasse?: boolean;
      lignes: { projet: string; libelle: string; montant: string; releve_le: number; jours_ecoules: string; jours_mois: number; projete: string }[];
    };
export type EtatBudget = {
  mois: string; montant: string; devise: string; consomme: string; reste: string; pct: string; franchis: number[];
  projection: ProjectionBudget; lignes: LigneBudget[]; hors_devise: { devise: string; montant: string; libelle: string }[];
};
export type SuggestionBudget = { genre: "previsualisation" | "pause"; projet: string; env: string; action: string; params: Record<string, string>; libelle: string };
export type BudgetVue = {
  id: string; libelle: string; projet: string | null; plateforme: string | null; montant: string; devise: string; seuils: number[];
  panne_au_depassement: boolean; cree_le: number; modifie_le: number; etat: EtatBudget;
  historique: { mois: string; consomme: string; montant: string | null; pct: string | null; franchis: number[] }[];
  suggestions: SuggestionBudget[];
};
export type BudgetsVue = {
  droit: boolean; formule: string; gestionnaire: boolean; lecture_seule: boolean; mois: string; mois_courant: string; mois_disponibles: string[];
  reglages: { anomalie_facteur: string; anomalie_jours: number }; bornes: { anomalie_facteur: [string, string]; anomalie_jours: [number, number] };
  seuils_defaut: number[]; methode: string; budgets: BudgetVue[]; anomalies: import("./api").AlerteVue[];
  projets: string[]; plateformes: string[]; devises: string[]; actions_qui_coutent: string[];
};
/** Vue d'ensemble : jauge du budget d'un projet entier, telle que la dernière évaluation l'a constatée. */
export type JaugeBudget = { id: string; libelle: string; devise: string; montant: string; consomme: string | null; pct: string | null; franchis: number[]; projection: string | null; seuils: number[] };
/** Tiroir : un budget dépassé couvre cette action qui coûte (avertissement seulement, rien n'est bloqué). */
export type AvertissementBudget = { budget: string; libelle: string; pct: string | null; consomme: string | null; montant: string | null; devise: string; message: string };
export type RapportCouts = {
  format: "kantama/couts-mois/v1"; espace: { slug: string; nom: string }; mois: string; genere_le: number; mois_termine: boolean; periode: { debut: number; fin: number };
  lignes: LigneBudget[]; totaux: Record<string, string>; methode: string; note: string;
  budgets: { id: string; libelle: string; projet: string | null; plateforme: string | null; montant: string; devise: string; consomme: string; pct: string; franchis: number[]; projection: ProjectionBudget; hors_devise: EtatBudget["hors_devise"] }[];
  anomalies: { jour: string; projet: string; connecteur: string; plateforme: string; devise: string; hausse: string; moyenne: string; facteur: string }[];
};

/** Niveau d'une jauge : le plus haut seuil franchi décide (sous le premier : « ok »), 100 % et au-delà : « depasse ». */
export function niveau(pct: string | null | undefined, seuils: number[]): "ok" | "seuil" | "depasse" {
  const p = Number(pct ?? "0");
  if (!Number.isFinite(p)) return "ok";
  if (p >= 100) return "depasse";
  return seuils.some((s) => p >= s) ? "seuil" : "ok";
}

/** Largeur de la jauge, bornée à 100 % (le texte dit le reste). */
export function largeur(pct: string | null | undefined): string {
  const p = Math.max(0, Math.min(100, Number(pct ?? "0") || 0));
  return `${p}%`;
}

/** Périmètre lisible : « Tout l'espace », « boutique », « Vercel · boutique ». */
export function portee(b: { projet: string | null; plateforme: string | null }, noms: Record<string, string> = {}): string {
  const pl = b.plateforme ? noms[b.plateforme] ?? b.plateforme : null;
  if (b.projet && pl) return `${pl} · ${b.projet}`;
  if (b.projet) return b.projet;
  if (pl) return `${pl} · tout l'espace`;
  return "Tout l'espace";
}

/** « 12,5 % » à partir d'une chaîne du central (« 12.5 »). */
export function pct(p: string | null | undefined): string {
  if (p === null || p === undefined) return "—";
  return `${p.replace(".", ",")} %`;
}

/** Seuils saisis « 50, 80, 100 » → [50, 80, 100] ; null si la saisie n'en est pas (1 à 5 entiers distincts de 1 à 200). */
export function lireSeuils(texte: string): number[] | null {
  const parts = texte.split(/[\s,;]+/).filter(Boolean);
  if (!parts.length || parts.length > 5 || parts.some((x) => !/^\d{1,3}$/.test(x))) return null;
  const n = parts.map(Number);
  if (n.some((x) => x < 1 || x > 200) || new Set(n).size !== n.length) return null;
  return [...n].sort((a, b) => a - b);
}

/** Une ligne de la méthode de projection, refaisable à la main. */
export function phraseProjection(l: { libelle: string; projet: string; montant: string; jours_ecoules: string; jours_mois: number; projete: string }, devise: string): string {
  return `${l.projet} · ${l.libelle} : ${l.montant} ${devise} relevés après ${l.jours_ecoules.replace(".", ",")} j × ${l.jours_mois} ÷ ${l.jours_ecoules.replace(".", ",")} = ${l.projete} ${devise}`;
}
