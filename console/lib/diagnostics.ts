// Assistant de diagnostic (lot 1) : types de l'API et petites aides d'affichage (sans dépendance au navigateur).
// L'agent rassemble et masque le contexte, appelle l'API Claude et filtre les actions suggérées ; le central relaie et
// range la réponse. L'assistant n'exécute rien : une action suggérée se prépare puis se signe comme tout ordre.

export type SujetDiagnostic = "order" | "alert" | "drift";
export type StatutDiagnostic = "en_cours" | "ok" | "erreur" | "perdu";
export type Confiance = "faible" | "moyenne" | "elevee";

export type ActionSuggeree = { action_id: string; label: string; params: Record<string, string>; pourquoi: string };

export type ResultatDiagnostic = {
  resume: string;
  causes: { cause: string; indices: string[] }[];
  verifications: string[];
  actions: ActionSuggeree[];
  actions_retirees: string[];
  confiance: Confiance;
};

export type Diagnostic = {
  id: string;
  sujet: SujetDiagnostic;
  ref: string;
  question: string;
  statut: StatutDiagnostic;
  resultat: ResultatDiagnostic | null;
  erreur: string | null;
  code: string | null;
  modele: string;
  usage: { input_tokens?: number; output_tokens?: number; model?: string };
  demande_le: number;
  recu_le: number | null;
};

export type EtatAssistant = {
  agent: string | null;
  connecte: boolean;
  annonce: boolean;
  active: boolean;
  cle_reglee: boolean;
  env: string | null;
  variable: string | null;
  quota_jour: number | null;
  restant: number | null;
  modele: string | null;
};

export type DiagnosticsVue = { etat: EtatAssistant; diagnostics: Diagnostic[] };

export const LIBELLES_CONFIANCE: Record<Confiance, string> = { faible: "confiance faible", moyenne: "confiance moyenne", elevee: "confiance élevée" };

/** Pourquoi « Expliquer » n'est pas possible maintenant (null : possible). */
export function empechement(e: EtatAssistant | null): string | null {
  if (!e) return "État de l'assistant inconnu.";
  if (!e.agent) return "Aucun agent ne garde ce projet.";
  if (!e.annonce)
    return "Assistant non activé : mettez l'agent à jour (1.5.0 ou plus) et ajoutez « assistant: {anthropic: ANTHROPIC_API_KEY} » à kantama.yaml.";
  if (!e.cle_reglee) return `Clé de l'API Anthropic absente : réglez ${e.variable ?? "la variable"} (cible « assistant », ${e.env ?? "environnement"}) dans la page Variables.`;
  if (e.restant === 0) return "Quota de diagnostics du jour atteint sur cet agent.";
  if (!e.connecte) return "L'agent n'est pas connecté.";
  return null;
}

/** Paramètres d'une action suggérée, lisibles (« service = api »). */
export function paramsLisibles(p: Record<string, string>): string {
  const cles = Object.keys(p).sort();
  return cles.length ? cles.map((k) => `${k} = ${p[k]}`).join(" · ") : "sans paramètre";
}

/** Le diagnostic le plus récent pour ce sujet (la liste du central est triée du plus récent au plus ancien). */
export function dernierPour(liste: Diagnostic[], sujet: SujetDiagnostic, ref: string): Diagnostic | null {
  return liste.find((d) => d.sujet === sujet && d.ref === ref) ?? null;
}

/** En attente de la réponse de l'agent. */
export function enCours(d: Diagnostic | null): boolean {
  return d?.statut === "en_cours";
}
