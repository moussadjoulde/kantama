// Back-office opérateur (serveur : operateur.py). La plateforme vue par son exploitant : métadonnées seulement, jamais
// un secret ni un ordre signé au nom d'un espace. Chaque geste sensible se confirme par une passkey de l'opérateur
// (défi lié au geste et à sa cible, comme les gestes de confiance de l'espace).

import { api, ErreurApi } from "./api";
import { obtenirPasskey, PasskeyAnnulee } from "./webauthn";

export type Geste =
  | "suspendre" | "reactiver" | "formule" | "essai" | "sessions" | "verrou" | "reglages"
  | "forfait" | "contrat" | "derogation" | "prix" | "facture" | "promo" | "creation" | "agent" | "operateurs"
  // V3 : comptes, espaces, ordres, sessions, intégrations, sécurité.
  | "session" | "passkey" | "secours" | "reenrolement" | "email" | "retrait" | "anonymiser" | "rgpd" | "note" | "etiquette"
  | "resilier" | "rouvrir" | "adresse" | "ordre" | "sessions_masse" | "jeton" | "integration" | "blocage"
  // Documentation publique : traitement d'un signalement.
  | "signalement_doc";

/** Rôle au back-office : « support » lit, « finance » agit sur l'argent, « administrateur » agit sur tout. */
export type RoleOperateur = "support" | "finance" | "administrateur";
export const peutFinance = (r: RoleOperateur | null) => r === "finance" || r === "administrateur";
export const peutAdmin = (r: RoleOperateur | null) => r === "administrateur";

export async function confirmerOperateur(geste: Geste, cible: string): Promise<{ defi_id: string; credential: Record<string, unknown> }> {
  const o = await api.post<{ defi_id: string; options: Record<string, unknown> }>("/v1/operateur/confirmations/options", { geste, cible });
  return { defi_id: o.defi_id, credential: await obtenirPasskey(o.options) };
}

/** Lit une route du back-office ; `null` si elle n'existe pas pour ce compte (404 : pas opérateur). */
export async function lireOperateur<T>(chemin: string): Promise<T | null> {
  try {
    return await api.get<T>(chemin);
  } catch (e) {
    if (e instanceof ErreurApi && e.statut === 404) return null;
    throw e;
  }
}

export type EtatEspace = "actif" | "suspendu" | "resilie" | "supprime";
export type EtatCompte = "actif" | "en_attente" | "verrouille" | "suspendu_scim" | "retire";

export type VueOperateur = {
  espaces: { total: number; actifs: number; suspendus: number; resilies: number };
  utilisateurs: number;
  agents: { approuves: number; en_ligne: number };
  ordres: { h24: Record<string, number>; j7: Record<string, number> };
  alertes_ouvertes: number;
  revenus_mois: { devise: string; total: number }[];
  central: { version: string | null; alembic: string | null; base_octets: number; demarre_le: number; maintenant: number };
};

export type EspaceLigne = { id: string; slug: string; nom: string; formule: string; formule_libelle: string; etat: EtatEspace; cree_le: number; membres: number; agents: number };

export type EspaceDetail = {
  id: string; slug: string; nom: string; etat: EtatEspace; cree_le: number; suspendu_le: number | null; suspendu_motif: string | null; resilie_le: number | null;
  formule: { nom: string; libelle: string; origine: string; depuis: number | null; en_essai: boolean; essai_fin_le: number | null; periode_payee_jusqua: number | null; suivante: string | null; suivante_le: number | null };
  formules: { nom: string; libelle: string }[];
  usage: Record<"membres" | "projets" | "agents", { utilise: number; limite: number | null }>;
  membres: { id: string; nom: string; email: string; role: string; etat: EtatCompte; passkeys: number }[];
  projets: { nom: string; libelle: string; environnements: string[]; en_pause: boolean }[];
  agents: { id: string; hote: string; version: string; systeme: string; statut: string; dernier_signe: number | null }[];
  factures: { id: string; numero: string | null; etat: string; total: number; devise: string; cree_le: number; payee_le: number | null }[];
  journal: { seq: number; type: string; at: number; par: string | null }[];
};

export type CompteLigne = { id: string; nom: string; email: string; espace: { id: string; slug: string }; role: string; etat: EtatCompte; cree_le: number };

export type CompteDetail = {
  id: string; nom: string; email: string; role: string; etat: EtatCompte; cree_le: number; verrouille_le: number | null; vous: boolean;
  espace: { id: string; slug: string; nom: string; etat: EtatEspace };
  passkeys: { libelle: string; cree_le: number; utilise_le: number | null; suspendue: boolean }[];
  sessions: { cree_le: number; expire_le: number; mode: "passkey" | "secours" | "sso"; hote: string | null }[];
};

export type AgentLigne = { id: string; espace: { id: string; slug: string }; hote: string; version: string; systeme: string; statut: string; dernier_signe: number | null; en_ligne: boolean };

export type FacturationOperateur = {
  mois: {
    payees: { devise: string; total: number; factures: number }[];
    a_regler: { devise: string; total: number; factures: number }[];
    avoirs?: { devise: string; total: number; factures: number }[];
  };
  factures: {
    id: string; espace: string; espace_id: string; genre: string; numero: string | null; etat: string; formule: string; total: number; devise: string; cree_le: number; payee_le: number | null;
  }[];
  paiements: { id: string; espace: string; prestataire: string; moyen: string; etat: string; montant: number; devise: string; cree_le: number }[];
};

export type EvenementOperateur = { espace: string; seq: number; type: string; at: number; par: string | null; operateur: string | null; motif: string | null };

export type ReglagesPlateforme = {
  reglages: { inscriptions_ouvertes: boolean; annonce: string; maintenance: boolean; maintenance_message: string; agent_version_min: string };
  operateurs: number;
};

// ── V2 : forfaits, contrats, dérogations, prix, codes promo, équipe ─────────
export type ValeurDroit = number | boolean | string | null;
export type ChampDroit = { nom: string; genre: "nombre" | "entier" | "oui_non" | "choix"; groupe: string; libelle: string; choix: string[] };
export type Catalogue = {
  champs: ChampDroit[];
  modeles: { nom: string; libelle: string; droits: Record<string, ValeurDroit> }[];
  devises: string[]; periodes: string[]; modes: string[]; roles: RoleOperateur[];
};
export type Forfait = {
  id: string; nom: string; libelle: string; base: string; version: number; droits: Record<string, ValeurDroit>;
  prix: number; devise: string; periode: "mois" | "an"; mode: "par_membre" | "forfaitaire";
  cree_le: number; maj_le: number; archive_le: number | null; contrats_actifs: number;
};
export type Contrat = {
  id: string; espace: string | null; espace_id: string; forfait_id: string; forfait?: string | null; version: number; debut: number; fin: number | null;
  renouvellement: boolean; retour: string; reference: string | null; notes: string | null; cree_le: number; termine_le: number | null;
  etat: "actif" | "a_venir" | "echu" | "termine";
};
export type ForfaitDetail = Forfait & {
  versions: { version: number; libelle: string; base: string; droits: Record<string, ValeurDroit>; prix: number; devise: string; periode: string; mode: string; cree_le: number }[];
  contrats: Contrat[];
};
export type Derogation = { id: string; droits: Record<string, ValeurDroit>; fin: number | null; motif: string; par: string; le: number; active: boolean };
export type CommerceEspace = { contrats: Contrat[]; derogations: Derogation[]; droits: Record<string, ValeurDroit>; contrat_actif: boolean };
export type PrixPlateforme = { prix: Record<string, { pose: number | null; configuration: number; effectif: number }> };
export type CodePromo = {
  code: string; genre: "pourcentage" | "montant"; valeur: number; devise: string | null; debut: number | null; fin: number | null;
  usages_max: number | null; usages: number; formules: string[]; cree_le: number; archive_le: number | null;
};
export type EquipeOperateurs = { racine: string[]; equipe: { id: string; nom: string; email: string; role: RoleOperateur; ajoute_le: number }[]; roles: RoleOperateur[] };

export const LIBELLE_ROLE: Record<RoleOperateur, string> = { support: "support (lecture)", finance: "finance", administrateur: "administrateur" };
export const LIBELLE_ETAT_CONTRAT: Record<Contrat["etat"], string> = { actif: "actif", a_venir: "à venir", echu: "échu", termine: "terminé" };

/** Date saisie (AAAA-MM-JJ, heure locale à minuit) → secondes ; vide → null. */
export function versSecondes(jour: string): number | null {
  if (!jour) return null;
  const t = new Date(`${jour}T00:00:00`).getTime();
  return Number.isNaN(t) ? null : Math.round(t / 1000);
}

/** Montant saisi en unités majeures (« 19,90 ») → unités mineures selon la devise (GNF : sans décimales). */
export function versMineures(texte: string, devise: string): number | null {
  const n = Number(texte.replace(/\s/g, "").replace(",", "."));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(devise === "GNF" ? n : n * 100);
}

export const LIBELLE_ETAT_ESPACE: Record<EtatEspace, string> = { actif: "actif", suspendu: "suspendu", resilie: "résilié", supprime: "supprimé" };
export const LIBELLE_ETAT_COMPTE: Record<EtatCompte, string> = {
  actif: "actif", en_attente: "en attente d'approbation", verrouille: "verrouillé", suspendu_scim: "désactivé par le SCIM", retire: "retiré",
};
export const TON_ETAT: Record<string, "ok" | "alerte" | "panne" | ""> = {
  actif: "ok", suspendu: "panne", resilie: "alerte", supprime: "", en_attente: "alerte", verrouille: "panne", suspendu_scim: "alerte", retire: "",
};

export const date = (t: number | null | undefined) =>
  t ? new Date(t * 1000).toLocaleString("fr-FR", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";

/** Montant en unités mineures (centimes d'euro, francs guinéens). */
export function somme(n: number, devise: string): string {
  const mineures = devise === "GNF" ? 1 : 100;
  return new Intl.NumberFormat("fr-FR", { style: "currency", currency: devise, maximumFractionDigits: devise === "GNF" ? 0 : 2 }).format(n / mineures);
}

export function depuis(t: number | null | undefined, maintenant = Date.now() / 1000): string {
  if (!t) return "jamais";
  const s = Math.max(0, Math.round(maintenant - t));
  if (s < 60) return `il y a ${s} s`;
  if (s < 3600) return `il y a ${Math.round(s / 60)} min`;
  if (s < 86400) return `il y a ${Math.round(s / 3600)} h`;
  return `il y a ${Math.round(s / 86400)} j`;
}

export function octets(n: number): string {
  return n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(1)} Gio` : n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} Mio` : `${Math.round(n / 1024)} Kio`;
}

/** Exécute un geste du back-office après confirmation par passkey ; message d'erreur prêt à afficher, ou null. */
export async function gesteConfirme(geste: Geste, cible: string, appel: (confirmation: { defi_id: string; credential: Record<string, unknown> }) => Promise<unknown>): Promise<string | null> {
  try {
    await appel(await confirmerOperateur(geste, cible));
    return null;
  } catch (e) {
    if (e instanceof PasskeyAnnulee) return "Confirmation annulée : rien n'a changé.";
    return e instanceof Error ? e.message : String(e);
  }
}

// ── V3 : fiche complète d'un compte, compléments d'un espace, ordres, sessions, intégrations, sécurité ─────
export type NotesCible = { notes: { id: string; texte: string; cree_le: number; par: string }[]; etiquettes: string[] };
export type SessionOp = {
  id: string; mode: "passkey" | "secours" | "sso"; cree_le: number; expire_le: number; vu_le: number | null; ip: string | null; navigateur: string | null;
  hote: string | null; courante: boolean;
};
export type FicheCompte = NotesCible & {
  id: string; nom: string; email: string; etat: EtatCompte; cree_le: number; verrouille_le: number | null; retire_le: number | null; reenrolement_le: number | null;
  vous: boolean; dernier_proprietaire: boolean; operateur: RoleOperateur | null; telephone: string | null; suivi_depuis: number | null;
  espaces: { id: string; slug: string; nom: string; etat: EtatEspace; role: string; membre: string }[];
  passkeys: { rang: number; libelle: string; cree_le: number; utilise_le: number | null; suspendue: boolean; desactivee_le: number | null; desactivee_motif: string | null; en_attente: boolean; domaine: string | null }[];
  codes_secours: { total: number; restants: number; cree_le: number | null };
  sessions: SessionOp[];
  connexions: { at: number; ip: string | null; navigateur: string | null; methode: string; succes: boolean; raison: string | null }[];
  jetons_mcp: { id: string; nom: string; portee: string; cree_le: number; expire_le: number; revoque_le: number | null; utilise_le: number | null; appels: number }[];
  appareils: { passkey: string; plateforme: string; cree_le: number; maj_le: number }[];
};
export type OrdreOp = {
  id: string; espace: string | null; espace_id: string; projet: string; env: string; action: string; statut: string; niveau: string | null; cree_le: number;
  transmis_le: number | null; expire_le: number; signatures: number; prepare_par: string | null; bloquable: boolean;
};
export type AlerteOp = {
  id: string; espace: string | null; espace_id: string; projet: string | null; regle: string; titre: string; gravite: string; etat: string;
  ouverte_le: number; maj_le: number; resolue_le: number | null; prise_par: string | null;
};
export type ComplementsEspace = NotesCible & {
  ordres: OrdreOp[]; alertes: AlerteOp[];
  canaux: { id: string; type: string; libelle: string; actif: boolean; dernier_envoi: number | null; dernier_ok: boolean | null; derniere_erreur: string | null }[];
  webhook: { cree_le: number; desactive_le: number | null } | null;
  domaine: { nom: string; verifie_le: number | null; actif_le: number | null } | null;
  sso: { nom: string; actif: boolean; obligatoire: boolean; provisionnement: boolean } | null;
  scim: { cree_le: number; utilise_le: number | null } | null;
  journal: { seq: number; type: string; at: number; par: string | null; resume: string }[];
  resilie_le: number | null; lecture_jusqua: number | null;
};
export type SessionPlateforme = SessionOp & { compte: { id: string; nom: string; email: string }; espace: string };
/** Documentation publique (docs.<principal>) : avis « utile ? » par page et signalements d'erreur. */
export type PeriodeAvis = { oui: number; non: number; utile_pct: number | null };
/** Retours envoyés depuis le cadre de la console (journal de chaque espace). */
export type RetoursOp = {
  sept_jours: number;
  retours: { espace: string; espace_nom: string; seq: number; at: number; par: string | null; nom: string | null; texte: string }[];
};

export type DocumentationOp = {
  pages: { page: string; url: string; j7: PeriodeAvis; j30: PeriodeAvis }[];
  signalements: { id: string; page: string; url: string; message: string; contact: string | null; cree_le: number; traite_le: number | null; etat: "a_traiter" | "traite" }[];
  a_traiter: number;
};

export type IntegrationsOp = {
  jetons_mcp: { id: string; espace: string; compte: string; nom: string; portee: string; cree_le: number; expire_le: number; revoque_le: number | null; utilise_le: number | null; appels: number; actif: boolean }[];
  webhooks: { espace_id: string; espace: string; cree_le: number; desactive_le: number | null; derniere: { at: number; ok: boolean; statut_http: number | null } | null }[];
  canaux: { id: string; espace: string; espace_id: string; type: string; libelle: string; actif: boolean; dernier_envoi: number | null; dernier_ok: boolean | null; derniere_erreur: string | null; en_erreur: boolean }[];
  domaines: { espace_id: string; espace: string; nom: string; verifie_le: number | null; actif_le: number | null }[];
  sso: { espace_id: string; espace: string; nom: string; actif: boolean; obligatoire: boolean; provisionnement: boolean }[];
  scim: { espace_id: string; espace: string; cree_le: number; utilise_le: number | null }[];
};
export type SecuriteOp = {
  suivi_depuis: number | null;
  echecs: { at: number; ip: string | null; navigateur: string | null; methode: string; raison: string | null; compte: string | null; espace: string | null }[];
  ip_24h: { ip: string; echecs: number; dernier: number }[];
  ip_7j: { ip: string; echecs: number; dernier: number }[];
  verrouilles: { id: string; nom: string; email: string; espace: string; verrouille_le: number }[];
  passkeys_desactivees: { compte: string; libelle: string; desactivee_le: number; motif: string | null }[];
  blocages: { id: string; plage: string; motif: string; agents: boolean; cree_le: number; fin_le: number | null; retire_le: number | null; refus: number; actif: boolean }[];
};
export type EvenementRecherche = { espace: string; seq: number; type: string; at: number; par: string | null; operateur: string | null; resume: string };

export const LIBELLE_STATUT_ORDRE: Record<string, string> = {
  draft: "à signer", waiting: "en attente de l'agent", retenu: "retenu", sent: "transmis", scheduled: "planifié", accepted: "accepté",
  succeeded: "réussi", failed: "en échec", refused: "refusé", expired: "expiré", abandoned: "abandonné",
};
export const LIBELLE_MODE: Record<SessionOp["mode"], string> = { passkey: "passkey", secours: "code de secours", sso: "SSO" };

/** « enregistré depuis le … » : connexions et adresses ne sont connues qu'à partir du déploiement de la V3. */
export const depuisSuivi = (t: number | null) => (t ? `enregistré depuis le ${date(t)}` : "enregistré depuis la mise en service du suivi");
