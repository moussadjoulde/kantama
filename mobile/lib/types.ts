// Ce que renvoie le serveur central (serveur/kantama_central), tel que l'app le lit. Rien n'est affiché
// « comme ce que vous signez » à partir de ces champs : l'ordre se relit dans ses octets (lib/ordre.ts).

export type Signataire = { passkey: string; libelle: string | null; at: number | null; moi: boolean };

export type ParamDec = {
  name: string;
  label?: string;
  type: "string" | "int" | "bool" | "choice";
  required: boolean;
  unusual?: { above?: number; times_average?: number; unit?: string };
};

export type Declaration = {
  id: string;
  label: string;
  description?: string;
  level: "single" | "double";
  environments: string[];
  params: ParamDec[];
  service?: string;
  command?: string[];
  levels?: Record<string, "single" | "double">;
  irreversible?: boolean;
};

export type Garde = { param: string; libelle: string; valeur: number; unite: string; seuil?: number | null; fois?: number | null; moyenne?: number | null; raison: string; verifie_le?: number };

export type RecuGarde = { octets: string; signature: string; status: "accepted" | "refused"; reason: string | null; at: number | null };
export type ResultatGarde = {
  octets: string;
  signature: string;
  status: "succeeded" | "failed";
  reason: string | null;
  target?: string | null;
  command?: string[] | null;
  exit_code?: number | null;
  duration_ms?: number | null;
  started_at?: number | null;
  finished_at?: number | null;
};

export type OrdreVue = {
  id: string;
  projet: string;
  env: string;
  action: string;
  /** Lot J : « scheduled » (planifié, gardé par l'agent), « cancelled » (annulé par un ordre signé) ; lot L : « retenu »
   *  (ordre d'urgence signé, gardé par le central jusqu'à la fin de sa carence). */
  statut: "draft" | "waiting" | "sent" | "accepted" | "refused" | "expired" | "abandoned" | "succeeded" | "failed" | "scheduled" | "cancelled" | "retenu";
  niveau: "single" | "double" | null;
  requises: number;
  signees: number;
  signee_par_moi: boolean;
  signataires: Signataire[];
  octets: string;
  defi: string | null;
  cree_le: number;
  expire_le: number;
  transmis_le: number | null;
  recu: RecuGarde | null;
  resultat: ResultatGarde | null;
  agent_id: string;
  assistant: { jeton: string; nom: string } | null;
  refus: { par: string; passkey: string; at: number; signale: boolean } | null;
  libelle?: string;
  prepare_par?: string | null;
  declaration?: Declaration | null;
  rp_id?: string;
  gardes?: Garde[];
  /** Équipe (lot B) : l'ordre attend la signature de ce membre ; membres distincts exigés et réunis. */
  attend_ma_signature?: boolean;
  membres_requis?: number;
  membres_signes?: number;
  en_attente_de?: { id: string; nom: string; moi: boolean }[];
};

export type Utilisateur = { id: string; nom: string; email?: string; espace: { id: string; slug: string; nom: string } };

export type PasskeyVue = {
  id: string;
  libelle: string;
  alg: number;
  cree_le: number;
  utilise_le: number | null;
  cet_appareil: boolean;
  suspendue_le?: number | null;
};

export type EtatAlerte = "ouverte" | "prise" | "sommeil" | "resolue";
export type AlerteVue = {
  id: string;
  projet: string | null;
  regle: string;
  titre: string;
  detail: string;
  gravite: "panne" | "alerte";
  etat: EtatAlerte;
  ouverte_le: number;
  maj_le: number;
  resolue_le: number | null;
  cause: string | null;
  prise_par: string | null;
  sommeil_jusqua: number | null;
  donnees: Record<string, unknown>;
};
export type ListeAlertes = { alertes: AlerteVue[]; compte: { ouvertes: number; prises: number; sommeil: number } };

export type ProjetVueEnsemble = {
  nom: string;
  plateforme: { sorte: string; nom: string } | null;
  dispo: number | null;
  p95_ms: number | null;
  sondes: number;
  erreurs_24h: number;
  deploye_le: number | null;
};
export type VueEnsemble = { a: number; projets: ProjetVueEnsemble[]; plateformes: number };

export type ProjetResume = {
  nom: string;
  libelle: string;
  environnements: string[];
  agent: { id: string; hote: string; statut: string; dernier_signe: number | null } | null;
  sondes?: { total: number; ok: number };
  alertes?: number;
  en_pause?: boolean;
};

export type ConfianceAgent = { agent: string; hote: string; projet: string | null; muet: boolean; passkeys: string[]; a_jour: boolean };

export type CodesSecours = { total: number; restants: number; cree_le: number | null };

export type HistoriqueSonde = { pas: number; debut: number; fin: number; points: [number, number, number, number][] };

/** Liaison, côté téléphone. */
export type Scan = { liaison: string; secret: string; code: string; expire_le: number; espace: string | null; nom: string | null };
export type OptionsInscription = {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  timeout?: number;
  excludeCredentials?: { id: string; type: "public-key"; transports?: string[] }[];
  authenticatorSelection?: { residentKey?: "discouraged" | "preferred" | "required"; userVerification?: "discouraged" | "preferred" | "required"; requireResidentKey?: boolean };
  attestation?: "none" | "indirect" | "direct" | "enterprise";
};
export type EtatLiaison = {
  etat: "attente" | "scannee" | "approuvee" | "terminee" | "refusee" | "expiree";
  code: string | null;
  expire_le: number;
  approuvee_par: string | null;
  inscription?: { defi_id: string; options: OptionsInscription };
};
export type FinLiaison = { jeton: string; passkey: { id: string; libelle: string }; utilisateur: Utilisateur; rp_id: string };

export type RefusVue = OrdreVue & { suspendues: { passkey: string; libelle: string }[]; alerte: string | null; proprietaire: string; bloc?: number | null };
