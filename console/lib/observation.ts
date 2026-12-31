// Écrans fidèles, partie B : types des séries « Observer », des journaux relayés et des réglages du projet,
// et mise en forme des nombres comme dans la planche (virgule décimale, « 1,5 k »).

export type Serie = {
  cle: "cpu" | "mem" | "req" | "err" | "p50" | "p95" | "p99" | "route" | "sonde" | "sonde_ok";
  service: string;
  etiquette: string;
  moy: (number | null)[];
  somme: (number | null)[];
  max: (number | null)[];
  n: (number | null)[];
  p50: (number | null)[];
  p95: (number | null)[];
  p99: (number | null)[];
};

export type OrdreGrave = {
  id: string; action: string; libelle: string; at: number; statut: string; resultat: string | null; service: string; signees: number; requises: number;
};

export type Mesures = {
  debut: number; fin: number; pas: number; cases: number; service: string | null;
  series: Serie[];
  disponibilite_30j: { mesures: number; echecs: number };
  ordres: OrdreGrave[];
  erreurs_24h: { total: number; groupes: { titre: string; n: number }[] };
};

export type LigneJournal = {
  at: number; service: string; env: string; container: string; stream: string; level: "debug" | "info" | "warn" | "error"; text: string; masked: number; duration_ms?: number;
};

export type Journaux = {
  lines: LigneJournal[]; total: number; read: number; truncated: boolean; since: number; until: number;
  histogram: { start: number; step: number; counts: number[]; errors: number[] };
  agent: { id: string; empreinte: string };
};

export type ConteneurTopo = {
  name: string; service: string; env: string; image: string; state: string;
  /** Lot N7 (docker inspect, par l'agent) : ports publiés, volumes, NOMS des variables (jamais les valeurs). */
  ports?: string[]; mounts?: string[]; env_names?: string[];
};
export type Topologie = {
  machine: { cpus: number; memory: number; os: string; docker: string } | null;
  compose: { service: string; image: string; depends_on: string[]; declared: boolean; file: string; files?: string[] }[];
  containers: ConteneurTopo[];
  proxy?: string;
};

export type ReglagesProjet = {
  id: string; nom: string; libelle: string; manifeste_sha256: string | null;
  depots: { service: string; env: string; branche: string }[];
  /** Bloc `source` de kantama.yaml (déploiement compose depuis Git), tel que l'agent l'annonce ; null sans lui. */
  source?: { chemin: string; branche: string; env: string; commit: string | null; sujet: string | null; le: number | null; erreur: string | null } | null;
  environnements: { nom: string; protege: boolean; actions: number; signatures_max: number; signatures_min: number }[];
  signatures: { expiration_s: number; appareils_production: number | null; gardes: { action: string; libelle: string; param: string; above?: number | null; times_average?: number | null; unit?: string | null }[] };
  membres: { nom: string; email: string; role: string; passkeys: number; vous: boolean }[];
  integrations: {
    sondes: { service: string; env: string; ok: boolean }[]; webhook: boolean; github: string[]; domaines: string[];
    /** Canaux de notification de l'espace qui couvrent ce projet (adresse jamais rendue). */
    canaux?: { libelle: string; type: string; actif: boolean; dernier_ok: boolean | null }[];
    dns?: { enregistrements: number; conformes: number; noms: string[] };
  };
  /** Interrupteurs annoncés par l'agent ; `envs` vide : tous les environnements. */
  interrupteurs?: { id: string; libelle: string; etat: string; envs: string[]; erreur: string | null }[];
  /** Étape 3 : ce que l'agent voit dans Docker et que kantama.yaml ne déclare pas, et le manifeste qu'il propose. */
  decouverte?: Decouverte | null;
  en_pause: boolean;
  agent: { id: string; empreinte: string; hote: string; version: string; statut?: string } | null;
  /** Agent révoqué ou absent : aucun ordre ne s'exécute plus, le projet se retire directement de la console. */
  retrait_direct?: boolean;
};

/** Inventaire « decouverte » de l'agent (aucune valeur de variable : noms de base et d'utilisateur PostgreSQL au plus). */
export type Decouverte = {
  at: number | null; error: string | null; projects: number | null; other_projects: string[];
  untracked: { projet: string; service: string; image: string; etat: string; construit: boolean; postgres: boolean }[];
  proposal: { compose_projet: string; services: string[]; backups: string[]; source: boolean; yaml: string } | null;
};

export type Garde = {
  param: string; libelle: string; valeur: number; unite: string; seuil?: number | null; fois?: number | null;
  moyenne?: number | null; n?: number; raison: "seuil" | "moyenne" | "verifie"; facteur?: number; verifie_le?: number;
};

/** Fenêtres de la barre de temps (Grafana). */
export const FENETRES: { s: number; court: string; long: string }[] = [
  { s: 900, court: "15 min", long: "15 dernières minutes" },
  { s: 3600, court: "1 h", long: "Dernière heure" },
  { s: 6 * 3600, court: "6 h", long: "Dernières 6 heures" },
  { s: 24 * 3600, court: "24 h", long: "Dernières 24 heures" },
  { s: 7 * 86400, court: "7 j", long: "7 derniers jours" },
];
export const libelleFenetre = (s: number) => FENETRES.find((f) => f.s === s)?.long ?? `${Math.round(s / 60)} min`;

/** 1234,5 → « 1 234,5 » (au plus `d` décimales). */
export function nombre(v: number, d = 1): string {
  return v.toLocaleString("fr-FR", { maximumFractionDigits: d, minimumFractionDigits: 0 });
}

/** Graduation : 1500 → « 1,5 k », 500 → « 500 ». */
export function graduation(v: number): string {
  if (Math.abs(v) >= 1000) return `${nombre(v / 1000, 1)} k`;
  return nombre(v, v % 1 === 0 ? 0 : Math.abs(v) < 1 ? 2 : 1);
}

/** Pas « rond » pour 3 à 5 graduations. */
export function pasRond(m: number): number {
  if (!(m > 0)) return 1;
  const brut = m / 3;
  const mag = 10 ** Math.floor(Math.log10(brut));
  for (const f of [1, 2, 2.5, 5, 10]) if (f * mag >= brut) return f * mag;
  return 10 * mag;
}

export function octets(v: number): string {
  if (v >= 1 << 30) return `${nombre(v / (1 << 30), 1)} Go`;
  if (v >= 1 << 20) return `${nombre(v / (1 << 20), v >= 100 << 20 ? 0 : 1)} Mo`;
  if (v >= 1 << 10) return `${nombre(v / (1 << 10), 0)} Ko`;
  return `${v} o`;
}

export const hhmm = (t: number) => new Date(t * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });

/** Libellés de l'axe des temps : 7 repères régulièrement espacés. */
export function reperes(debut: number, fin: number, n = 7): string[] {
  const long = fin - debut > 2 * 86400;
  return Array.from({ length: n }, (_, i) => {
    const t = debut + ((fin - debut) * i) / (n - 1);
    return long ? new Date(t * 1000).toLocaleDateString("fr-FR", { weekday: "short", day: "numeric" }) : hhmm(t);
  });
}

/** Moyenne des valeurs non nulles. */
export function moyenne(v: (number | null)[]): number | null {
  const x = v.filter((y): y is number => y !== null);
  return x.length ? x.reduce((a, b) => a + b, 0) / x.length : null;
}
export function total(v: (number | null)[]): number {
  return v.reduce<number>((a, b) => a + (b ?? 0), 0);
}
export function derniere(v: (number | null)[]): number | null {
  for (let i = v.length - 1; i >= 0; i--) if (v[i] !== null) return v[i];
  return null;
}

/** Phrase de la garde « montant inhabituel » (formulaire et relecture). */
export function explicationGarde(g: Garde, action: string, projet: string): string {
  const v = `${nombre(g.valeur, 0)}${g.unite ? ` ${g.unite}` : ""}`;
  if (g.raison === "moyenne" && g.facteur) return `${v}, soit ${nombre(g.facteur, 1)} fois la moyenne des exécutions de « ${action} » de ${projet} ces 30 derniers jours.`;
  if (g.seuil !== undefined && g.seuil !== null && g.valeur > g.seuil) return `${v}, au-delà du seuil de ${nombre(g.seuil, 0)}${g.unite ? ` ${g.unite}` : ""} déclaré dans kantama.yaml.`;
  return `${v} : montant vérifié avant la signature.`;
}

/** Dans le formulaire : la case cochée entre dans l'ordre signé. */
export function consigneGarde(g: Garde, action: string, projet: string): string {
  return `${explicationGarde(g, action, projet).replace(/\.$/, "")} : il faudra cocher « J'ai vérifié ce montant » à la relecture.`;
}
