// Assistant « Ajouter un serveur » : l'étape courante se DÉDUIT de ce que le central sait de l'agent (statut,
// connexion, inventaire), jamais d'un clic local. Rouvrir la page (lien ?ajout=1&agent=…) reprend donc au bon endroit.

export const ETAPES_ASSISTANT: readonly [string, string][] = [
  ["Commande", "une ligne sur le serveur"],
  ["Détection", "l'agent appelle Kantama"],
  ["Empreinte", "6 mots, puis votre passkey"],
  ["Connecté", "premier signe de vie"],
  ["Services", "ce que l'agent voit"],
  ["Première action", "depuis la console"],
];

/** Ce que l'assistant lit de l'agent (vue /v1/agents + inventaire de /v1/agents/{id}). */
export type AgentAssistant = {
  statut: "pending" | "approved" | "refused" | "revoked";
  connecte: boolean;
  version: string | null;
  decide_le: number | null;
  dernier_signe: number | null;
  inventaire_le: number | null;
};

export type InventaireAssistant = {
  services?: unknown[];
  manifest?: { project?: unknown; actions?: unknown } | null;
  decouverte?: { untracked?: unknown[]; proposal?: { compose_projet?: unknown; services?: unknown[] } | null; error?: unknown } | null;
  /** Liste de confiance annoncée par l'agent (identifiants tronqués à 16 caractères). */
  trust?: { keys?: { id?: unknown }[] } | null;
} | null;

/** Passkeys connues de l'agent : l'événement de remise s'il a été vu, sinon ce que l'agent annonce dans son inventaire
 *  (reprise de l'assistant après un rechargement). null : rien de connu pour l'instant. */
export function passkeysConnues(evenement: string[] | null, inv: InventaireAssistant): string[] | null {
  if (evenement) return evenement;
  const cles = inv?.trust?.keys;
  if (!Array.isArray(cles) || !cles.length) return null;
  return cles.map((k) => (typeof k.id === "string" ? k.id : "")).filter(Boolean);
}

/**
 * 0 commande · 1 détection (code émis, agent pas encore là) · 2 empreinte (agent en attente) · 3 connecté (approuvé,
 * on attend son premier signe de vie) · 5 première action (signe de vie reçu ; l'étape 4 « Services » s'affiche avec
 * elle et se coche dès le premier inventaire). -1 : agent refusé ou révoqué (l'assistant s'arrête).
 */
export function etapeAssistant(agent: AgentAssistant | null, codeEmis: boolean): number {
  if (!agent) return codeEmis ? 1 : 0;
  if (agent.statut === "refused" || agent.statut === "revoked") return -1;
  if (agent.statut === "pending") return 2;
  const vivant = agent.connecte || (agent.dernier_signe !== null && agent.decide_le !== null && agent.dernier_signe >= agent.decide_le);
  return vivant ? 5 : 3;
}

/** Étapes cochées : toutes celles d'avant la courante, plus « Services » dès que le premier inventaire est arrivé. */
export function etapeFaite(i: number, courante: number, agent: AgentAssistant | null): boolean {
  if (i === 4) return courante >= 5 && !!agent?.inventaire_le;
  return i < courante;
}

/** Version « a.b.c » ≥ 1.1.0 : l'agent sait annoncer la découverte (0.0.0-dev ou inconnue : non). */
export function agentDecouvre(version: string | null): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a > 1 || (a === 1 && b >= 1);
}

export type EtatServices =
  | { genre: "attente" }
  | { genre: "ancien"; version: string | null }
  | { genre: "lecture" }
  | { genre: "erreur"; message: string }
  | { genre: "vu"; declares: number; nonSuivis: number; composeProjet: string | null; propose: boolean };

/** Ce que l'assistant peut dire honnêtement des services, selon l'agent et son inventaire. */
export function etatServices(agent: AgentAssistant, inv: InventaireAssistant): EtatServices {
  if (!agent.inventaire_le) return { genre: "attente" };
  const declares = Array.isArray(inv?.services) ? inv.services.length : 0;
  const d = inv?.decouverte;
  if (!d) {
    if (!agentDecouvre(agent.version)) return { genre: "ancien", version: agent.version };
    return declares ? { genre: "vu", declares, nonSuivis: 0, composeProjet: null, propose: false } : { genre: "lecture" };
  }
  if (typeof d.error === "string" && d.error) return { genre: "erreur", message: d.error };
  const p = d.proposal;
  return {
    genre: "vu",
    declares,
    nonSuivis: Array.isArray(d.untracked) ? d.untracked.length : 0,
    composeProjet: p && typeof p.compose_projet === "string" && p.compose_projet ? p.compose_projet : null,
    propose: !!p,
  };
}

export type PremiereAction =
  | { genre: "actions"; projet: string; actions: string[] }
  | { genre: "manifeste"; projet: string | null }
  | { genre: "attente" };

/** Première action proposée : une action déclarée du projet si le manifeste en a, sinon écrire kantama.yaml. */
export function premiereAction(agent: AgentAssistant, inv: InventaireAssistant): PremiereAction {
  if (!agent.inventaire_le) return { genre: "attente" };
  const m = inv?.manifest;
  const projet = m && typeof m.project === "string" && m.project ? m.project : null;
  const actions = m && Array.isArray(m.actions) ? m.actions.filter((x): x is string => typeof x === "string") : [];
  if (projet && actions.length) return { genre: "actions", projet, actions: actions.slice(0, 3) };
  return { genre: "manifeste", projet };
}
