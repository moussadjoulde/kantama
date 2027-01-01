// Client du serveur central (même origine : /v1 est relayé par next.config.ts).

export class ErreurApi extends Error {
  constructor(public statut: number, message: string, public champ?: string, public detail?: Record<string, unknown>) {
    super(message);
  }
}

async function appel<T>(methode: string, chemin: string, corps?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(chemin, {
      method: methode,
      credentials: "same-origin",
      cache: "no-store",
      headers: corps === undefined ? undefined : { "Content-Type": "application/json" },
      body: corps === undefined ? undefined : JSON.stringify(corps),
    });
  } catch {
    throw new ErreurApi(0, "Serveur central injoignable. Vérifiez votre connexion.");
  }
  if (r.status === 204) return undefined as T;
  const texte = await r.text();
  let donnees: unknown = null;
  try {
    donnees = texte ? JSON.parse(texte) : null;
  } catch {
    donnees = null;
  }
  if (!r.ok) {
    const d = (donnees as { detail?: unknown } | null)?.detail;
    if (d && typeof d === "object" && "message" in d) {
      const o = d as { message: string; champ?: string; code?: string };
      // Back-office V3 : le support a exigé un nouvel enrôlement ; seule la page Appareils sert jusqu'à l'ajout d'une passkey.
      if (o.code === "reenrolement_requis" && typeof window !== "undefined" && !window.location.pathname.startsWith("/appareils")) {
        window.location.assign("/appareils?reenrolement=1");
      }
      throw new ErreurApi(r.status, o.message, o.champ, d as Record<string, unknown>);
    }
    if (Array.isArray(d)) throw new ErreurApi(r.status, "Requête refusée : champ manquant ou invalide.");
    throw new ErreurApi(r.status, typeof d === "string" ? d : r.status >= 500 ? "Le serveur central a rencontré une erreur." : `Erreur ${r.status}.`);
  }
  return donnees as T;
}

export const api = {
  get: <T>(chemin: string) => appel<T>("GET", chemin),
  post: <T>(chemin: string, corps: unknown = {}) => appel<T>("POST", chemin, corps),
  put: <T>(chemin: string, corps: unknown = {}) => appel<T>("PUT", chemin, corps),
  delete: <T>(chemin: string, corps?: unknown) => appel<T>("DELETE", chemin, corps),
};

// ── Types renvoyés par le central ───────────────────────────────────────────
export type Utilisateur = {
  id: string; nom: string; email: string; espace: { id: string; slug: string; nom: string };
  /** Équipe (lot B) : propriétaire de l'espace ou membre ; « en_attente » tant qu'un gestionnaire n'a pas approuvé. */
  role_espace?: "proprietaire" | "membre"; etat?: "actif" | "en_attente"; code?: string | null; gestionnaire?: boolean;
  /** Lot D : espace résilié, en lecture seule jusqu'à `lecture_jusqua` (bandeau sur toutes les pages). */
  resiliation?: { le: number; lecture_jusqua: number } | null;
  /** Lot F (SSO) : comment la session s'est ouverte (seule « passkey » est une passkey), passkeys approuvées et en
   *  attente d'approbation, et le SSO de l'espace (désactivé par la formule : prévenir les membres sans passkey). */
  connexion?: "passkey" | "secours" | "sso";
  passkeys?: { approuvees: number; en_attente: number };
  sso?: { nom: string; obligatoire: boolean; desactive_formule: boolean } | null;
};
export type PasskeyVue = {
  id: string; libelle: string; alg: number; cree_le: number; utilise_le: number | null; cet_appareil: boolean;
  /** Lot F : créée depuis une session SSO, elle attend une approbation (code à lire au gestionnaire). */
  en_attente?: boolean; code?: string | null;
  /** Domaine où la passkey a été créée (domaine personnalisé, ou ancien domaine principal) ; absent : le principal. */
  domaine?: string | null;
};

export type ParamDec = {
  name: string; label?: string; type: "string" | "int" | "bool" | "choice"; required: boolean;
  pattern?: string; min?: number; max?: number; max_length?: number; choices?: string[];
  /** Écrans fidèles : garde « montant inhabituel » déclarée dans kantama.yaml. */
  unusual?: { above?: number; times_average?: number; unit?: string };
};
export type Declaration = {
  id: string; label: string; description?: string; level: "single" | "double"; environments: string[];
  params: ParamDec[]; service?: string; command?: string[];
  /** Lot 5 : niveau propre à certains environnements (core.secrets.apply : deux appareils en production). */
  levels?: Record<string, "single" | "double">;
  /** Écrans fidèles : effet qui ne se défait pas (déclaré dans kantama.yaml). */
  irreversible?: boolean;
};

export type AgentResume = { id: string; hote: string; statut: string; dernier_signe: number | null };
export type AgentVue = {
  id: string; empreinte: string; empreinte_groupee: string; hote: string; version: string | null; systeme: string | null;
  /** Projet déclaré dans le manifeste de l'agent (dernier inventaire) ; null avant le premier inventaire. */
  projet?: string | null;
  statut: "pending" | "approved" | "refused" | "revoked"; cree_le: number; decide_le: number | null;
  connecte: boolean; muet: boolean; dernier_signe: number | null; inventaire_le: number | null;
  /** Lot H : file d'envoi de l'agent au dernier battement ; absente avant le premier battement d'un agent du lot H. */
  file?: FileEnvoi | null;
};
/** Lot H : file d'envoi de l'agent (éléments en attente, signés, plus ancien). `persistent` faux : agent d'avant le lot H. */
export type FileEnvoi = { persistent: boolean; pending: number; signed: number; bytes: number; oldest: number | null; dropped: number; error: string | null; at: number };
/** Lot H : SCIM 2.0 de l'espace (jeton montré une seule fois à la création). */
export type ScimVue = {
  droit: boolean; formule: string; fige: boolean; gestionnaire: boolean; adresse: string;
  jeton: { debut: string; cree_le: number; cree_par: string | null; utilise_le: number | null } | null;
  appels: { id: number; at: number; methode: string; chemin: string; statut: number; resume: string }[];
  membres: { tenus: number; suspendus: number; en_attente: number };
  jeton_clair?: string;
};
/** Lot H : préférences d'alerte du membre, numéro vérifié, derniers SMS. */
export type PreferencesAlertes = {
  push: boolean; sms: boolean; telephone: { numero: string; verifie_le: number | null } | null;
  sms_disponible: boolean; droit: boolean; formule: string; telephones_push: number; environnements: string[];
  limites: { membre_heure: number; membre_jour: number; espace_jour: number };
  envois: { at: number; genre: "code" | "alerte"; statut: "envoye" | "limite" | "erreur"; numero: string; detail: string | null }[];
};
export type ProjetResume = {
  nom: string; libelle: string; environnements: string[]; actions: number; agent: AgentResume | null; maj_le: number;
  /** Lot 5 : sondes fraîches du projet, alertes non résolues, présence sur la page de statut publique. */
  sondes?: { total: number; ok: number }; alertes?: number; statut_public?: boolean;
};
export type Service = { name: string; image: string; state: string; health: string };
/** Lot 3 : un service « app » dans un environnement, tel que l'agent l'annonce. */
export type VersionEnLigne = { commit: string; image: string; image_id: string; conteneur: string; at: number; order_id?: string };
export type CommitGit = { sha: string; author: string; at: number; subject: string };
export type Deploiement = {
  env: string; service: string; branch: string; hosts: string[]; port: number;
  current: VersionEnLigne | null; previous: VersionEnLigne | null; commits: CommitGit[]; error?: string;
};
/** Lot 3b : une branche du dépôt et son dernier commit, telle que l'agent la voit. */
export type BrancheGit = CommitGit & { name: string };
/** Lot 3b : une prévisualisation en ligne (échéance en secondes Unix). */
export type PrevisuEnLigne = VersionEnLigne & { env: string; service: string; branch: string; slug: string; host: string; expires_at: number };
/** Lot 3b : prévisualisations d'un service « app » (deploy.previews), telles que l'agent les annonce. */
export type Previsualisations = {
  env: string; service: string; production_branch: string; host: string; max: number; ttl: number; tls: boolean;
  branches: BrancheGit[]; online: PrevisuEnLigne[]; error?: string;
};
/** Lot 5 : une sonde de l'agent (état courant + fenêtre glissante [at, ok 0/1, latence ms]). */
export type SondeVue = {
  id: string; projet: string; cle: string; service: string; env: string; kind: string; cible: string;
  ok: boolean | null; perimee: boolean; code: number | null; latence_ms: number | null; erreur: string | null;
  echecs: number; depuis: number; derniere: number; intervalle: number; recentes: [number, number, number | null][];
};
/** Lot 5 : dernier relevé du certificat servi pour un domaine déclaré. */
export type CertificatVue = {
  hote: string; projet: string; service: string; env: string; tls: boolean; expire_le: number | null; emis_le: number | null;
  emetteur: string | null; valide: boolean; erreur: string | null; releve_le: number; gravite: "alerte" | "panne" | null;
};
export type EtatAlerte = "ouverte" | "prise" | "sommeil" | "resolue";
export type AlerteVue = {
  id: string; projet: string | null; regle: "sonde" | "agent" | "certificat" | "execution" | "sauvegarde" | "tache" | "erreur" | "gel" | "derive" | "budget" | "anomalie_cout" | "securite" | "dns" | "faille" | "ci" | "fumee" | "sonde_externe"; titre: string; detail: string;
  gravite: "panne" | "alerte"; etat: EtatAlerte; ouverte_le: number; maj_le: number; resolue_le: number | null; cause: string | null;
  prise_par: string | null; sommeil_jusqua: number | null; donnees: Record<string, unknown>;
  /** Lot N12 : procédure proposée par un lien règle → procédure (alerte active) ; rien n'est lancé. */
  procedure_proposee?: { runbook: string; projet: string; procedure: string; label: string } | null;
};
export type CompteAlertes = { ouvertes: number; prises: number; sommeil: number };
export type Regles = { sonde_echecs: number; muet_s: number; cert_alerte_j: number; cert_panne_j: number };
export type Surveillance = { sondes: SondeVue[]; certificats: CertificatVue[]; regles: Regles };
export type LivraisonWebhook = { id: string; evenement: string; alerte: string | null; at: number; ok: boolean; statut_http: number | null; duree_ms: number | null; tentatives: number; erreur: string | null };
export type ProjetVue = {
  sondes?: SondeVue[]; certificats?: CertificatVue[]; statut_public?: boolean;
  nom: string; libelle: string; environnements: string[]; manifeste_sha256: string | null; actions: Declaration[]; services: Service[];
  deploiements: Deploiement[]; previsualisations?: Previsualisations[]; inventaire_le: number | null;
  /** Lot 6 : plateformes lues par l'agent avec un jeton qu'il est seul à connaître. */
  connecteurs?: ConnecteurVue[];
  agent: (AgentResume & { empreinte: string; version: string | null }) | null;
  /** Écrans fidèles (partie B) : identifiant permanent, carte relevée par l'agent, fichiers de variables, pause. */
  id?: string; topologie?: import("./observation").Topologie | null; variables?: FichierVariables[]; en_pause?: boolean;
  /** Déploiement compose : clone de travail annoncé par l'agent (absent : pas de bloc source, ou agent ancien). */
  source?: SourceCompose | null;
};

/** Déploiement compose : un commit annoncé par l'agent (jamais fabriqué par le central). */
export type CommitSource = { sha: string; subject: string; author: string; at: number | null };
/** Un déploiement compose enregistré par l'agent (du plus récent au plus ancien). */
export type EntreeCompose = {
  order_id: string; commit: string; subject: string; previous: string | null; services: string[]; rollback: boolean;
  status: "succeeded" | "failed"; reason: string | null; phase: string | null; at: number | null; duration_ms: number | null;
};
/** Déploiement compose : ce que l'agent annonce de son clone de travail. */
export type SourceCompose = {
  env: string; path: string; remote: string; branch: string; services: string[]; after_deploy: string[];
  head: CommitSource | null; on_branch: boolean; modified: number; commits: CommitSource[];
  fetched_at: number | null; fetch_every: number | null; error: string | null;
  history: EntreeCompose[]; rollback_targets: string[]; busy: boolean;
};
/** Déploiement compose : ce que le résultat signé dit du déploiement. */
export type BilanCompose = {
  path: string; branch: string; commit: string | null; previous: string | null; services: string[]; rollback: boolean;
  phase: string | null; tree_moved: boolean; health: { service: string; state: string; healthy: boolean }[];
  after_deploy: { action: string; status: string; reason: string | null }[]; duration_ms: number | null;
  /** Tests de fumée (source.smoke) lancés après un déploiement réussi. */
  smoke?: RapportFumee | null;
};

export type StatutOrdre = "draft" | "retenu" | "waiting" | "sent" | "accepted" | "refused" | "expired" | "abandoned" | "succeeded" | "failed" | "scheduled" | "cancelled";
/** Fin d'exécution signée par l'agent (kantama/resultat/v1), vérifiée par le central. */
export type ResultatExecution = {
  octets: string; signature: string; status: "succeeded" | "failed" | "cancelled"; reason: string | null; commit: string | null;
  /** Lot J : procédure exécutée, résultat de chaque étape (dans l'ordre signé) ; heure signée d'un ordre planifié. */
  procedure?: string | null; steps?: import("./procedure").ResultatEtape[] | null; not_before?: number | null;
  image: string | null; image_id: string | null; started_at: number; finished_at: number; sha256: string;
  /** Prévisualisations (lot 3b). */
  branch?: string | null; host?: string | null; expires_at?: number | null;
  /** Lot 4 (action métier, redémarrage) : absents d'un déploiement. */
  target?: string | null; command?: string[] | null; exit_code?: number | null; duration_ms?: number | null; lines?: number | null;
  /** Lot 5 (core.secrets.apply) : des noms, jamais une valeur. */
  service?: string | null; revision?: number | null; set?: string[] | null; unset?: string[] | null; file?: string | null; effect?: EffetVariables | null;
  /** Lot 5 (core.backup.*) : métadonnées de la sauvegarde ou de l'essai, jamais son contenu. */
  backup?: BilanSauvegarde | null;
  /** Lot 6 (core.<fournisseur>.*) : connecteur, cible, réponse du fournisseur ; jamais de jeton. */
  connector?: BilanConnecteur | null;
  /** Déploiement compose (core.compose.deploy, core.compose.rollback). */
  compose?: BilanCompose | null;
};
/** Lot 6 : ce qu'un geste sur une plateforme a fait (relu dans le résultat signé). */
export type BilanConnecteur = { connector: string; provider: Fournisseur; target: string; http?: number | null; ref?: string; url?: string };
export type BilanSauvegarde = { name: string; kind: string; trigger: string; copy?: CopieSauvegarde; kept?: number; removed?: string[]; test?: EssaiSauvegarde };
/** Ce que l'agent a fait après avoir écrit le fichier de variables (résultat signé). */
export type EffetVariables = "redeployed" | "recreated" | "no_version_online" | "restart_required" | "connector_reloaded";
/** Lot 5 : lot chiffré joint à un ordre core.secrets.apply (octets exacts, relus dans le navigateur). */
export type LotJoint = { octets: string; sha256: string; service: string; changements: { name: string; op: "set" | "unset" }[]; base: number; key_id: string };
/** Lot 5 : fichier de variables d'un service, tel que l'agent l'annonce (aucune valeur). */
export type FichierVariables = {
  env: string; service: string; kind: "app" | "compose" | "connector" | "observability" | "assistant" | "offsite"; file: string; revision: number; referenced?: boolean;
  /** Lot 6 : cible « connector » : fournisseur et NOM de la variable qui porte son jeton. Lot N2 : cible « observability »
   *  (source de suivi) : `provider` est alors son genre (glitchtip, umami…), jamais une plateforme. */
  provider?: Fournisseur; token?: string;
  variables: { name: string; version: number; at: number; order_id: string }[];
  /** Kind « compose » : NOMS des variables que le service reçoit déjà hors Kantama (environment:, env_file:, .env.prod),
   *  lus par l'agent dans `docker compose config` ; aucune valeur ne quitte le serveur. */
  external?: string[]; external_error?: string; external_at?: number;
  /** Kind « compose » : surcouche compose des variables Kantama (dernier `-f` des commandes de l'agent ; annoncée même
   *  absente, par un agent qui l'applique) et noms Kantama qui remplacent une variable du compose. */
  overlay?: string; overridden?: string[];
};
/** Lot 5 : une variable mémorisée par le central (métadonnées ; la valeur reste chiffrée pour l'agent). */
export type VariableVue = { env: string; service: string; nom: string; version: number; maj_le: number; maj_par: string | null; ordre: string; key_id: string };
export type AnnonceCleVue = { octets: string; signature: string; key_id: string; alg: string; at: number };
export type VariablesVue = {
  projet: string; environnements: string[]; gere: boolean; niveaux: Record<string, "single" | "double">;
  agent: { id: string; empreinte: string; cle_identite: string; statut: string; hote: string } | null;
  cle: AnnonceCleVue | null; fichiers: FichierVariables[]; variables: VariableVue[];
  en_cours: { ordre: string; env: string; service: string; statut: StatutOrdre; changements: { name: string; op: "set" | "unset" }[]; expire_le: number }[];
};
export type LigneExecution = { id: number; seq: number; at: number; etape: string; texte: string };
export type Recu = { octets: string; signature: string; status: "accepted" | "refused"; reason: string | null; at: number; sha256: string;
  /** Lot G : appliqué hors ligne, remis par fichier (« via: file » dans le reçu signé par l'agent). */
  via?: "fichier";
  /** Lot L : ordre d'urgence accepté ; règles de la politique franchies, dites par le reçu signé de l'agent. */
  urgence?: { bypassed: string[] } };
/** `nom` et `membre` (lot B) : le membre qui a signé, gardés hors des octets signés pour l'affichage. */
export type Signataire = { passkey: string; libelle: string | null; at: number | null; moi: boolean; membre?: string | null; nom?: string | null };
export type OrdreVue = {
  id: string; projet: string; env: string; action: string; statut: StatutOrdre; niveau: "single" | "double" | null;
  requises: number; signees: number; signee_par_moi: boolean; signataires: Signataire[];
  octets: string; defi: string | null; cree_le: number; expire_le: number; transmis_le: number | null; recu: Recu | null; agent_id: string;
  resultat?: ResultatExecution | null;
  declaration?: Declaration | null; rp_id?: string;
  /** Lot 5 : lot chiffré d'un ordre core.secrets.apply (détail et préparation seulement). */
  lot?: LotJoint | null;
  /** Libellé de la déclaration (liste seulement). */
  libelle?: string;
  /** Lot 6 : préparé par un assistant (serveur MCP) ; nom du jeton. Ne fait pas partie des octets signés. */
  assistant?: { jeton: string; nom: string } | null;
  /** Nom du membre qui a préparé l'ordre (liste seulement ; hors octets signés). */
  prepare_par?: string | null;
  /** Écrans fidèles : vérifications « montant inhabituel » portées par l'ordre signé (champ verified), expliquées. */
  gardes?: import("./observation").Garde[];
  /** Équipe (lot B) : membres distincts exigés (kantama.yaml, signers) et déjà réunis. */
  membres_requis?: number; membres_signes?: number;
  /** Équipe (lot B) : l'ordre attend MA signature (page À signer) ; qui peut encore signer ; mon rôle le permet-il. */
  attend_ma_signature?: boolean; en_attente_de?: { id: string; nom: string; moi: boolean }[]; je_peux_signer?: boolean;
  /** Lot G : validité signée d'un ordre « en différé » (lue par le central dans les octets) ; null pour 5 minutes. */
  differe?: { duree_s: number; expire_le: number } | null;
  /** Lot G : toutes les signatures réunies, encore valable, sans reçu : se télécharge en fichier .kantama-ordre. */
  telechargeable?: boolean;
  /** Lot G : appliqué (ou tenté) par fichier, hors ligne ; rapport signé remonté par l'agent. */
  hors_ligne?: { applique_le: number | null; remonte_le: number | null; accepte: boolean; refus: (string | null)[] } | null;
  /** Lot I : ce que la politique de l'agent fera de cet ordre (gel, plage, règle), d'après ce qu'il annonce. */
  politique?: import("./politique").Verdict | null;
  /** Lot I : pièce jointe d'un core.policy.set (octets exacts) et ce qu'elle desserre par rapport à la politique en place. */
  politique_jointe?: { octets: string; desserre: string[]; actuelle: import("./politique").DocumentPolitique | null } | null;
  /** Lot N8 : contenu joint d'un core.config.apply (octets exacts, empreinte revérifiée ici avant de signer). */
  fichier_joint?: { octets: string } | null;
  /** Lot J : heure signée d'un ordre planifié (lue par le central dans les octets) ; null sinon. */
  planifie?: { a: number; fin: number; fenetre_s: number } | null;
  /** Lot J : procédure et étapes, relues par le central dans les octets (la console les relit elle-même). */
  procedure?: { id: string; sha256: string; etapes: import("./procedure").EtapeSignee[] } | null;
  /** Lot J : ordre core.schedule.cancel préparé depuis l'ordre planifié `annule`. */
  annule?: string;
  /** Lot L : ordre d'urgence (lu par le central dans les octets ; la console les relit elle-même) ; null sinon. */
  urgence?: UrgenceOrdre | null;
  /** Lot L : la politique bloque ce brouillon ; l'accès d'urgence est-il possible, et à quel prix (détail seulement). */
  urgence_offre?: OffreUrgence | null;
  /** Lot L : opposition préparée depuis l'ordre d'urgence `vise`. */
  vise?: string;
  /** Lot M : un budget dépassé couvre cette action qui coûte ; avertissement seulement, rien n'est bloqué ni signé. */
  budget?: import("./budgets").AvertissementBudget | null;
};
/** Lot L : revue après coup d'un ordre d'urgence. */
export type RevueEcrite = { par: string; nom: string; at: number; commentaire: string; signataire: boolean };
/** D269 (révisée le 2026-11-17) : reçu arrivé après la revue ; un « accepted » la rend à compléter. */
export type RecuTardif = { statut: string; at: number; raison: string | null; franchi: string[] };
export type RevueUrgence = RevueEcrite & { a_completer?: boolean; recus_tardifs?: RecuTardif[]; complements?: RevueEcrite[] };
export type UrgenceOrdre = { justification: string; a: number; fin: number; carence_s: number; fenetre_s: number; franchi: string[] | null; revue: RevueUrgence | null; a_revoir: boolean };
export type OffreUrgence = {
  possible: boolean; raison: string | null; droit: boolean; agent_a_jour: boolean;
  signataires?: number; membres?: string[] | null; carence_s?: number; fenetre_s?: number; franchit?: string[];
};
/** Lot L : ordres d'urgence de l'espace (bandeau, revue). */
export type UrgenceListe = {
  id: string; projet: string; env: string; action: string; statut: StatutOrdre; justification: string; a: number; fin: number; carence_s: number; fenetre_s: number;
  demandee_par: string | null; signataires: string[]; franchi: string[] | null; revue: RevueUrgence | null; a_revoir: boolean; en_cours: boolean;
  opposition: { id: string; statut: StatutOrdre } | null; alerte: { id: string; etat: string } | null;
};
export type UrgencesVue = { droit: boolean; gestionnaire: boolean; maintenant: number; en_cours: UrgenceListe[]; a_revoir: UrgenceListe[]; ordres: UrgenceListe[] };
/** Lot L : revue des accès. */
export type ElementRevue = {
  id: string; membre: string | null; nom: string; genre: "role" | "passkey" | "jeton_mcp" | "jeton_scim" | "depart"; cible: string; libelle: string;
  detail: Record<string, unknown>; signalements: string[]; decision: "confirme" | "retire" | null; decide_par: string | null; decide_le: number | null; non_revu_le: number | null;
  suite: { ordres?: { id: string; projet: string; hote: string }[]; sans_ordre?: { projet: string; hote: string; raison: string }[]; suspendue?: boolean; revoque?: boolean; role?: string; note?: string } | null;
};
export type ResumeRevue = { elements: number; confirmes: number; retires: number; a_revoir: number; non_revus_a_echeance: number; signales: number };
export type CampagneRevue = {
  id: string; ouverte_le: number; echeance: number; ouverte_par: string; statut: "en_cours" | "close"; en_retard: boolean; en_retard_le: number | null;
  close_le: number | null; close_par: string | null; rapport_sha256: string | null; resume: ResumeRevue; elements?: ElementRevue[];
};
export type ReglagesRevue = { periodicite_j: number; duree_j: number; inutilise_j: number; sans_connexion_j: number };
export type RevueAccesVue = {
  droit: boolean; formule: string; gestionnaire: boolean; moi: string; reglages: ReglagesRevue; bornes: Record<keyof ReglagesRevue, [number, number]>;
  en_cours: CampagneRevue | null; historique: CampagneRevue[]; prochaine: number | null;
  signalements: { genre: string; membre: string | null; nom: string; libelle: string; signalements: string[]; detail: Record<string, unknown> }[];
  libelles_signalements: Record<string, string>; maintenant: number;
};
/** Lot J : page Procédures d'un projet. */
export type ProcedureVue = {
  id: string; label: string; description: string | null; sha256: string; environnements: string[];
  etapes: { action: string; label: string; description: string | null; fixes: Record<string, string | number | boolean>; a_choisir: ParamDec[]; connue: boolean; irreversible: boolean }[];
  niveaux: Record<string, "single" | "double">; membres: Record<string, number>; planifiable: boolean;
};
export type ProceduresVue = {
  droit: boolean; formule: NomFormule; agent_a_jour: boolean; environnements: string[];
  agent: { id: string; hote: string; statut: string } | null;
  planifies: { droit: boolean; agent_a_jour: boolean; fenetres_s: number[]; fenetre_defaut_s: number };
  procedures: ProcedureVue[];
  recents: { id: string; procedure: string | null; env: string; statut: StatutOrdre; cree_le: number; planifie: OrdreVue["planifie"];
    resultat: { status: string; reason: string | null; steps: import("./procedure").ResultatEtape[] | null } | null }[];
};
/** Déploiement préparé à partir de Git : un commit de la branche suivie, proposé par l'agent (source.watch). */
export type EtatCI = "success" | "failure" | "pending" | "absent" | "blocked";
export type PropositionGit = {
  id: string; branche: string; commit: string; precedent: string; titre: string; auteur: string; url: string | null;
  ci: { etat: EtatCI; url: string | null; details: string; verifiee: boolean };
  services: string[]; raison: string; procedure: string; env: string; after_deploy: string;
  statut: "en_attente" | "ci_en_echec" | "ci_en_cours" | "depassee" | "deployee"; recu_le: number; maj_le: number;
};
export type PropositionsGitVue = { agent: string | null; prochaine: PropositionGit | null; historique: PropositionGit[] };

/** Tests de fumée (source.smoke) : rapport signé par l'agent (bilan du déploiement), sans corps ni en-têtes. */
export type VerificationFumee = {
  name: string; url: string; expect: number | null; status: number | null; ok: boolean; attempts: number | null; duration_ms: number | null; reason: string | null;
};
export type RapportFumee = { status: "passed" | "failed"; checks: VerificationFumee[]; at: number | null; duration_ms: number | null };
export type FumeeVue = {
  agent: string | null;
  declares: string[];
  echec: {
    alerte: string; titre: string; detail: string; commit: string | null; env: string | null; ordre: string | null; ouverte_le: number;
    retour: { commit: string; services: string; after_deploy: string } | null; rapport: RapportFumee | null;
  } | null;
};
/** Lot J : calendrier des ordres planifiés de l'espace. */
export type PlanifieVue = {
  id: string; projet: string; env: string; action: string; libelle: string; procedure: string | null; etapes: number;
  planifie_a: number; fin: number; statut: StatutOrdre; a_venir: boolean; annulation: { id: string; statut: StatutOrdre } | null;
  resultat: { status: string; reason: string | null } | null;
};
export type PlanifiesVue = { droit: boolean; formule: NomFormule; maintenant: number; fenetres_s: number[]; fenetre_defaut_s: number; ordres: PlanifieVue[] };
/** Lot I : écran Politiques. */
export type PolitiqueAgentVue = {
  agent: { id: string; hote: string; version: string | null; connecte: boolean };
  projet: string; libelle: string; environnements: string[]; applique: boolean;
  /** Lot L : l'agent connaît l'accès d'urgence (section emergency, opposition). */
  urgence_connue?: boolean;
  politique: import("./politique").PolitiqueAgent | null; document: import("./politique").DocumentPolitique | null;
  heure_agent: number; decalage_s: number | null; inventaire_le: number | null;
  maintenant: Record<string, import("./politique").Verdict>;
  actions: { id: string; label: string; environments: string[] }[];
  en_cours: { id: string; action: string; env: string; statut: StatutOrdre; cree_le: number; expire_le: number }[];
};
export type PolitiquesVue = {
  droit: "gel" | "plages" | "completes"; formule: NomFormule; libelle_formule: string; gestionnaire: boolean;
  agents: PolitiqueAgentVue[];
  calendrier: { env: string; until: number; until_local: string | null; reason: string; set_at: number | null; set_by_order: string | null; agent: string; projet: string; actif: boolean }[];
  secours: string[]; gel_max_s: number; maintenant: number;
  /** Lot L : droit à l'accès d'urgence (section emergency de la politique, Entreprise). */
  droit_urgence?: boolean;
};
export type PolitiquesPreparees = { ordres: OrdreVue[]; ignores: { agent: string; projet: string; hote: string; raison: string }[]; comparaison?: ComparaisonPolitique };
export type ComparaisonPolitique = { desserre: string[]; niveau: "single" | "double"; requis: "gel" | "plages" | "completes"; au_dela: boolean; fige: boolean;
  /** Lot L : ouvrir ou élargir l'urgence au-delà de la formule ; l'agent connaît-il l'urgence. */
  urgence_au_dela?: boolean; agent_urgence?: boolean };
/** Lot G : ordres en différé de l'espace (Entreprise). */
export type HorsLigneVue = { droit: boolean; plafond_s: number; max_s: number; choix_s: number[]; min_s: number };

// ── Équipe (lot B) ──────────────────────────────────────────────────────────
export type RoleMembre = "lecteur" | "preparateur" | "signataire";
export type MembreAgent = { agent: string; hote: string; projet: string; gere: boolean; a_jour: boolean; signe: string[]; passkeys: number };
export type MembreVue = {
  id: string; nom: string; email: string | null; role_espace: "proprietaire" | "membre"; etat: "actif" | "en_attente" | "suspendu";
  moi: boolean; cree_le: number; approuve_le: number | null; code: string | null; gestionnaire: boolean;
  roles: Record<string, RoleMembre>; agents: MembreAgent[];
  /** Lot F : un appareil créé depuis une session SSO attend une approbation (passkey et code : pour qui approuve). */
  appareils: { id: string; libelle: string; suspendue: boolean; en_attente?: boolean; passkey?: string | null; code?: string | null }[];
  /** Lot F : identité rattachée chez le fournisseur SSO de l'espace. */
  sso?: boolean;
  /** Lot H : tenu par le fournisseur d'identité (SCIM) ; désactivé par lui (plus aucun accès). */
  scim?: boolean; suspendu_le?: number | null;
  /** D197 (révisée le 2026-11-17) : désactivé, et SCIM ne tient plus les membres : un gestionnaire le réactive ici. */
  reactivable?: boolean;
};
export type InvitationVue = { id: string; nom: string | null; roles: Record<string, RoleMembre>; cree_le: number; expire_le: number; etat: "attente" | "expiree" | "utilisee" | "revoquee"; code?: string; lien?: string };
export type MembresVue = {
  envs: string[]; moi: { id: string; gestionnaire: boolean; proprietaire: boolean };
  formule: { nom: NomFormule; libelle: string; membres: number | null; usage: number; roles_par_environnement: boolean; signataires_multiples: boolean; invitation_possible: boolean; depasse: boolean };
  membres: MembreVue[]; invitations: InvitationVue[]; invitation_duree_s: number;
};
export type OrdresPrepares = { ordres: { id: string; action: string; projet: string; agent: string; hote: string }[]; sans_ordre: { projet: string; hote: string; raison: string }[] };

/** Lot 6 : jeton d'accès d'un assistant (serveur MCP). La valeur n'est renvoyée qu'à la création. */
export type JetonAssistant = {
  id: string; nom: string; portee: "lecture" | "preparation"; debut: string; cree_le: number; expire_le: number;
  revoque_le: number | null; utilise_le: number | null; appels: number; etat: "actif" | "expire" | "revoque";
  createur: string | null; ordres_prepares: number; jeton?: string; url?: string;
};
export type ReglagesAssistants = { jetons: JetonAssistant[]; url: string; console: string; durees_j: number[] };

/** Événement du journal chaîné. Types émis par le central : espace.cree, passkey.ajoutee, agent.code_cree,
 * agent.enrole, agent.approuve, agent.refuse, agent.revoque, agent.connecte, agent.confiance_remise,
 * agent.empreinte_differente, ordre.prepare, ordre.signe, ordre.recu (prêt à transmettre), ordre.transmis,
 * ordre.recu_agent (reçu signé de l'agent), ordre.abandonne, recu.incoherent, recu.signature_invalide. */
export type Evenement = { seq: number; type: string; at: number; data: Record<string, unknown> };
/** GET /v1/journal?apres=&limite= (max 500, ordre croissant) ajoute les maillons de la chaîne. */
export type EvenementJournal = Evenement & { precedente: string; empreinte: string };
// ── Lot 5 : sauvegardes, tâches planifiées, erreurs ─────────────────────────
/** Une sauvegarde gardée sur le serveur (métadonnées annoncées par l'agent ; le contenu reste chiffré là-bas). */
export type CopieSauvegarde = {
  id: string; at: number; size: number; sha256: string; duration_ms: number; trigger: "order" | "schedule"; order_id?: string;
  pg_version?: string; image?: string; tables?: number; files?: number; bytes?: number; offsite?: EnvoiHorsSite;
};
/** Copie hors site d'une sauvegarde : rechiffrée pour la clé de secours et déposée dans un stockage S3. */
export type EnvoiHorsSite = {
  target: string; key?: string; at: number; size?: number; sha256?: string; duration_ms: number; status: "succeeded" | "failed"; error?: string; backup_id: string;
};
/** Destination hors site déclarée (bloc offsite du kantama.yaml) ; aucune valeur secrète. */
export type DestinationHorsSite = {
  target: string; kind: string; endpoint: string; bucket: string; prefix?: string; keep: number; kept: number; secret_set: boolean; secret: string; env: string; recovery_key: string;
};
/** Une restauration d'essai (conteneur jetable). */
export type EssaiSauvegarde = {
  at: number; status: "succeeded" | "failed"; reason?: string; backup_id?: string; backup_sha256?: string; image?: string;
  tables?: number; expected_tables?: number; rows?: number; files?: number; bytes?: number; check?: string; check_value?: string;
  duration_ms: number; trigger: "order" | "schedule"; order_id?: string;
};
/** Une sauvegarde déclarée dans kantama.yaml, telle que l'agent l'annonce (inventaire « backups »). */
export type SauvegardeDeclaree = {
  name: string; kind: "postgres" | "files"; service?: string; database?: string; path?: string; volume?: string; env: string;
  every: number; at?: string; keep: number; test_every?: number; check?: string; dir: string; next_at: number; next_test_at?: number;
  running: boolean; copies: CopieSauvegarde[]; last_test?: EssaiSauvegarde | null; last_error?: { at: number; reason: string; trigger: string } | null;
  offsite?: DestinationHorsSite;
};
/** Ligne d'historique gardée par le central (résultats et avis signés). */
export type LigneSauvegarde = {
  id: string; projet: string; nom: string; env: string; sorte: "sauvegarde" | "essai"; statut: "succeeded" | "failed"; raison: string | null;
  declenchement: "order" | "schedule"; ordre: string | null; copie: string | null; taille: number | null; sha256: string | null;
  duree_ms: number | null; at: number; essai: EssaiSauvegarde | null; tables: number | null; hors_site?: EnvoiHorsSite | null;
};
export type AgentSauvegardes = { id: string; hote: string; statut: string; empreinte: string; dernier_signe: number | null; muet: boolean };
export type SauvegardesProjet = {
  projet: string; libelle: string; environnements: string[]; agent: AgentSauvegardes | null; inventaire_le: number | null;
  sauvegardes: SauvegardeDeclaree[]; historique: LigneSauvegarde[];
};
export type LigneSauvegardesEspace = {
  projet: string; agent: AgentSauvegardes | null; nom: string; kind: "postgres" | "files"; service?: string; database?: string; path?: string; volume?: string;
  env: string; every: number; keep: number; next_at: number; next_test_at?: number; running: boolean; copies: number;
  derniere: CopieSauvegarde | null; stockage: number; dernier_essai: EssaiSauvegarde | null; derniere_erreur: { at: number; reason: string } | null;
};
export type SauvegardesEspace = {
  sauvegardes: LigneSauvegardesEspace[];
  tailles: { projet: string; jour: number; octets: number }[];
  dernier_essai: LigneSauvegarde | null; faites_24h: number; echecs_24h: number;
};
export type EtatTache = "sans_url" | "nouvelle" | "ok" | "en_cours" | "en_retard" | "echec";
export type TacheVue = {
  id: string; projet: string; nom: string; libelle: string | null; env: string; every_s: number | null; cron: string | null; grace_s: number;
  active: boolean; etat: EtatTache; url: boolean; jeton_debut: string | null; jeton_cree_le: number | null; debut_le: number | null;
  succes_le: number | null; echec_le: number | null; fin_le: number | null; signal_le: number | null; duree_ms: number | null;
  attendue_le: number | null; limite_le: number | null;
  signaux: { at: number; type: "start" | "success" | "fail"; code: number | null; duree_ms: number | null }[];
};
export type TachesProjet = { projet: string; agent: AgentSauvegardes | null; url_base: string; taches: TacheVue[] };
export type EtatErreur = "non_resolue" | "resolue" | "ignoree";
export type ErreurVue = {
  id: string; projet: string; titre: string; lieu: string | null; type: string | null; niveau: string; plateforme: string | null; etat: EtatErreur;
  compte: number; premiere: number; derniere: number; environnements: string[]; version: string | null; resolue_le: number | null;
};
export type ErreursProjet = {
  projet: string; dsn: { dsn: string; numero: number; cree_le: number } | null; erreurs: (ErreurVue & { heures: number[] })[];
  comptes: Record<EtatErreur, number>; occurrences_24h: number; debut_24h: number;
  regles: { recrudescence: number; debit_min: number; corps_max: number; evenement_max: number; retention_j: number; groupe_retention_j: number };
};
export type CadreErreur = { fichier: string | null; fonction: string | null; module: string | null; ligne: number | null; colonne: number | null; app: boolean };
export type OccurrenceErreur = {
  id: string; at: number; env: string | null; version: string | null; niveau: string;
  contenu: {
    exceptions: { type: string | null; valeur: string | null; module: string | null; geree: boolean | null; cadres: CadreErreur[] }[];
    message: string | null; transaction: string | null; requete: { methode: string | null; chemin: string | null } | null;
    execution: { nom: string; version: string | null } | null; systeme: { nom: string; version: string | null } | null;
    navigateur: { nom: string; version: string | null } | null; sdk: { nom: string; version: string | null } | null;
  };
};
export type DetailErreur = { erreur: ErreurVue; occurrences: OccurrenceErreur[]; heures: [number, number][]; debut: number };

/** Lot D : ce que garde l'espace (jours), selon sa formule. */
export type Retention = { activite_j: number; occurrences_erreurs_j: number; erreurs_j: number; solo_j: number };
/** Lot D : point de reprise du journal (début effacé par la rétention, chaîne vérifiée depuis ce point). */
export type PointReprise = { seq: number | null; jusqua: number; empreinte?: string; at_dernier?: number; evenements?: number; retention_j?: number };
export type Verification = {
  intact: boolean; evenements: number; tete?: string | null; rupture?: { seq: number; raison: string };
  reprise?: PointReprise | null; retention?: Retention;
};
/** Lot D : cycle de vie de l'espace (GET /v1/espace). */
export type AgentFermeture = {
  id: string; hote: string; empreinte: string; version: string; projet: string | null; env: string | null;
  sait_fermer: boolean; ferme: boolean; fermeture: { ordre: string; statut: StatutOrdre | "retenu"; expire_le: number; raison: string | null } | null;
};
export type EspaceVue = {
  id: string; slug: string; nom: string; resilie_le: number | null; lecture_jusqua: number | null; lecture_seule_j: number;
  gestionnaire: boolean; export: boolean; agents: AgentFermeture[]; retention: Retention;
};

// ── Formules de l'espace ────────────────────────────────────────────────────
export type NomFormule = "solo" | "equipe" | "entreprise" | "libre";
export type RessourceFormule = "membres" | "projets" | "agents";
/** Droits d'une formule, lus dans la table unique du central (null : illimité). */
export type DroitsFormule = {
  nom: NomFormule; libelle: string; rang: number; membres: number | null; projets: number | null; agents: number | null;
  roles_par_environnement: boolean; signataires_multiples: boolean; retention_journaux_j: number;
  restaurations: "manuelle" | "hebdomadaire" | "quotidienne"; export_activite: boolean; domaine_personnalise: boolean; sso: boolean; hors_ligne: boolean; alertes_sms: boolean;
  scim: boolean; politiques: "gel" | "plages" | "completes"; procedures: boolean; ordres_planifies: boolean; derive: boolean; conformite: boolean;
  acces_urgence: boolean; revue_acces: boolean; budgets_couts: boolean;
  ressources_hote: boolean; branchements_suivi: boolean; interrupteurs: boolean; canaux_notification: number | null; hebergeur: boolean;
  console_sql: "declarees" | "libres"; conteneurs: boolean;
  fichiers_config: boolean; securite_hote: boolean; tableaux: number | null;
};
export type FormuleVue = {
  /** Offre du central (KANTAMA_OFFRE) : « libre » (auto-hébergé, sans limite) ou « payante » (kantama.app). */
  offre?: "libre" | "payante";
  formule: NomFormule; libelle: string; origine: "defaut" | "essai" | "administration" | "paiement"; depuis: number | null;
  droits: DroitsFormule; usage: Record<RessourceFormule, number>; depassements: RessourceFormule[];
  projets_en_attente: { nom: string; depuis: number }[];
  essai: { debut: number; fin: number; actif: boolean; jours_restants: number } | null; essai_possible: boolean; essai_duree_j: number;
  periode_payee_jusqua: number | null; programme: { formule: NomFormule; le: number } | null;
  /** Lot C : « impaye » (facture à régler, grâce jusqu'à `jusqua`), « impaye_solo » (grâce échue, retour à Solo). */
  avis: {
    genre: "essai_termine" | "changement_programme" | "impaye" | "impaye_solo"; at: number; de: NomFormule; vers: NomFormule;
    facture?: string; facture_id?: string; jusqua?: number;
  } | null;
  formules: DroitsFormule[];
  /** Lot D : rétention de l'Activité en vigueur ; minimum garanti des essais de restauration (secondes, null : Solo). */
  retention?: Retention; restaurations_minimum_s?: number | null;
  hors_ligne?: HorsLigneVue;
};

// ── Facturation (lot C) ─────────────────────────────────────────────────────
export type Cycle = "mois" | "an";
export type MoyenPaiement = "carte" | "mobile_money";
export type Devise = "EUR" | "GNF";
export type LigneFacture = {
  genre: "base" | "prorata"; libelle: string; quantite: number; unitaire: number; montant: number;
  debut: number | null; fin: number | null; membre?: string; jours?: number; jours_periode?: number;
};
export type FactureVue = {
  id: string; numero: string | null; genre: "passage" | "echeance"; etat: "brouillon" | "a_regler" | "payee" | "annulee" | "abandonnee";
  formule: NomFormule; cycle: Cycle; devise: Devise; total: number; total_texte: string;
  periode_debut: number | null; periode_fin: number | null; emise_le: number | null; payee_le: number | null; annulee_le: number | null;
  motif: string | null; lignes: LigneFacture[];
};
export type PaiementVue = {
  id: string; facture: string; prestataire: "stripe" | "djomy" | "virement"; moyen: MoyenPaiement | "virement";
  etat: "en_attente" | "valide" | "echoue" | "en_double" | "a_verifier"; montant: number; devise: Devise; montant_texte: string;
  statut_prestataire: string | null; detail: string | null; cree_le: number; verifie_le: number | null;
};
type DispoMoyen = { disponible: boolean; cycles: Record<Cycle, boolean>; raison: string | null };
export type FacturationVue = {
  gestionnaire: boolean;
  moyens: Record<MoyenPaiement, DispoMoyen>;
  prix: { EUR: Record<Cycle, number>; GNF: Record<Cycle, number | null> };
  membres_actifs: number; passage_possible: boolean; grace_j: number;
  abonnement: {
    etat: "actif" | "impaye" | "termine"; cycle: Cycle; devise: Devise; moyen: MoyenPaiement | "virement";
    periode_debut: number; periode_fin: number; grace_jusqua: number | null; carte_enregistree: boolean; fin_motif: string | null;
  } | null;
  prochaine_echeance: { le: number; membres: number; total: number; devise: Devise; lignes: LigneFacture[] } | null;
  a_regler: FactureVue | null; factures: FactureVue[]; paiements: PaiementVue[];
  emetteur_configure: boolean; contact: string | null;
};
/** Montant en unités mineures (centimes d'euro, francs guinéens) → texte français. */
export function montant(n: number, devise: Devise): string {
  if (devise === "EUR") return `${(n / 100).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
  return `${n.toLocaleString("fr-FR")} GNF`;
}
/** Refus d'un ajout au-delà de la formule (HTTP 402, code « limite_formule ») : null pour toute autre erreur. */
export function limiteFormule(e: unknown): { ressource: RessourceFormule; message: string } | null {
  if (!(e instanceof ErreurApi) || e.statut !== 402 || e.detail?.code !== "limite_formule") return null;
  return { ressource: e.detail.ressource as RessourceFormule, message: e.message };
}

// ── Lot 6 : connecteurs de plateformes et coûts ─────────────────────────────
export type Fournisseur = "vercel" | "cloudflare" | "supabase" | "eas" | "github" | "hetzner";
export type GraviteConnecteur = "ok" | "alerte" | "panne" | "";
/** Un geste de la liste fermée proposé par l'agent pour une ligne, avec ses paramètres. */
export type GestePropose = { id: string; label: string; params: Record<string, string> };
export type ElementConnecteur = {
  id: string; title: string; detail: string; state: string; status: GraviteConnecteur; url: string; at: number | null;
  actions: GestePropose[]; extra?: Record<string, string>;
};
export type SectionConnecteur = { kind: string; title: string; total: number; items: ElementConnecteur[] };
export type CoutApi = { month: string; amount: number; currency: string; source: "api"; detail: string };
/** État d'une plateforme tel que l'agent l'a lu (inventaire « connectors ») : uniquement ce que l'API a rendu. */
export type ConnecteurVue = {
  name: string; label: string; provider: Fournisseur; env: string; token: string; token_set: boolean; target: string;
  status: GraviteConnecteur; summary: string; error: string; read_at: number | null;
  sections: SectionConnecteur[]; costs: CoutApi[]; costs_mode: "api" | ""; costs_error: string; costs_at: number | null;
};
export type LigneCout = {
  projet: string; plateforme: string; connecteur: string | null; libelle: string; source: "api" | "saisi"; devise: string;
  montants: Record<string, string>; details: Record<string, string>;
  releve_le?: number; saisi_par?: string | null; saisi_le?: number; saisi_id: string | null;
};
export type CoutSaisiVue = { id: string; projet: string; plateforme: string; libelle: string; montant: string; devise: string; depuis: string; jusqua: string | null; par: string | null; le: number };
export type CoutsVue = {
  mois: string[]; mois_courant: string; projets: string[]; lignes: LigneCout[]; totaux: Record<string, Record<string, string>>;
  saisis: CoutSaisiVue[];
  connecteurs: { projet: string; name: string; label: string; provider: Fournisseur; token_set: boolean; costs_mode: string; costs_error: string; costs_at: number | null }[];
  plateformes_saisissables: string[];
};

// ── Lot K : dérive et conformité ──────────────────────────────────────────────
/** Une dérive constatée et signée par l'agent (avis gardés tels quels au central). Jamais une valeur de variable. */
/** §68 : entretien planifié (alertes du projet en sommeil pendant la plage). */
export type EntretienVue = {
  id: string; projet: string; debut: number; fin: number; termine_le: number | null; motif: string;
  etat: "en_cours" | "a_venir" | "termine" | "annule"; cree_par: string; cree_le: number; alertes: number;
};
/** §67 : sonde extérieure (le central interroge une adresse publique depuis Internet). */
export type SondeExterieure = {
  id: string; url: string; hote: string; nom: string; attendu: string; mot_cle: string | null; intervalle: number; active: boolean;
  ok: boolean | null; code: number | null; latence_ms: number | null; erreur: string | null; echecs: number; depuis: number; derniere: number;
  cert_expire_le: number | null; recentes: [number, boolean, number | null][]; cree_le: number;
};
export type VueExterieur = {
  projet: string; sondes: SondeExterieure[]; max: number; suggestions: string[];
  agent: { hote: string; connecte: boolean; dernier_signe: number | null } | null;
};
export type DeriveVue = {
  id: string; cle: string; projet: string; sujet: string; controle: string; libelle: string; gravite: "alert" | "outage";
  attendu: Record<string, unknown>; observe: Record<string, unknown>; empreinte_observee: string; detail: string;
  depuis: number; ouverte_le: number; maj_le: number; etat: "ouverte" | "close"; close_le: number | null;
  resolution: "observed" | "order" | "accepted" | null; ordre_id: string | null; avis: number;
  /** « Reprendre l'état signé » : l'ordre que le central préparerait (jamais transmis sans signature). */
  reprise: { action: string; env: string; params: Record<string, string> } | null;
  /** §66 : origine signée par l'agent (git : commit reconnu ; compose : sans commit vérifiable) et son déploiement. */
  origine?: OrigineDeploiement | null;
  deploiement?: string | null;
};
export type OrigineDeploiement = {
  kind: "git" | "compose"; project: string; dir: string; commit?: string; branch?: string; title?: string; committed_at?: number; reason?: string;
  /** Commit d'un déploiement précédent, retrouvé dans l'historique (reflog) de la copie : service non reconstruit depuis. */
  earlier?: boolean;
};
/** §66 : dérives ouvertes regroupées par déploiement (reconnus d'abord). */
export type DeploiementDerive = { groupe: string; reconnu: boolean; origine: OrigineDeploiement; derives: string[]; services: string[]; depuis: number; pannes: number };
export type AnalyseImage = { tool: string; version?: string; db_updated_at?: string; at: number; counts?: Record<string, number>; total: number; error?: string };
export type ImageVue = {
  subject: string; service?: string; env?: string; container: string; image: string; image_id: string; digests: string[];
  created?: string; platform?: string; os: { id?: string; version_id?: string; pretty_name?: string } | null; scan?: AnalyseImage | null;
};
export type DeriveProjetVue = {
  projet: string; libelle: string; droit: boolean;
  deploiements?: DeploiementDerive[];
  agent: { id: string; hote: string; empreinte: string; version: string; dernier_signe: number | null } | null;
  surveille: boolean; agent_a_jour: boolean; intervalle: number | null; derniere_verification: number | null;
  saute: string | null; erreur: string | null; manifeste_en_service: string | null;
  reference: { sha256: string; origin: string; created_at: number; set_at: number; set_by_order?: string } | null;
  sujets: { subject: string; kind: string; set_at: number; set_by_order?: string; commit?: string; image_id?: string; file?: string; sha256?: string; vars?: number; absent?: boolean }[];
  scanner: { tool: string; every: number; offline: boolean; version?: string; db_updated_at?: string; error?: string } | null;
  acceptation_max: number;
  attestation: { octets: string; signature: string; verifiee: boolean; contenu: { at: number; subjects: number; open: unknown[] } | null } | null;
  images: ImageVue[]; ouvertes: DeriveVue[]; closes: DeriveVue[]; inventaire_le: number | null;
};
export type DeriveResume = { droit: boolean; ouvertes: number; projets: { projet: string; libelle: string; surveille: boolean; derniere_verification: number | null; ouvertes: number; pannes: number }[] };
export type RapportConformiteVue = {
  id: string; debut: number; fin: number; cree_le: number; cree_par: string; sha256: string; taille: number;
  resume: Record<string, Record<string, unknown> | null>;
};
export type ConformiteVue = { droit: boolean; formule: NomFormule; periode_max_s: number; retention_j: number; rapports: RapportConformiteVue[] };
