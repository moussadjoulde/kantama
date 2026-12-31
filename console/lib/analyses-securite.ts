// SecureCode (lot 1) : analyse de sécurité des images et du code, faite PAR L'AGENT (Trivy en conteneur, lecture seule).
// Ce que la console reçoit ne contient jamais la valeur d'un secret : fichier, ligne et règle seulement.

export type Gravite = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN";
export const GRAVITES: Gravite[] = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];
export const LIBELLES: Record<Gravite, string> = { CRITICAL: "Critique", HIGH: "Élevée", MEDIUM: "Moyenne", LOW: "Faible", UNKNOWN: "Inconnue" };

export type Faille = { id: string; package: string; installed: string; fixed: string; severity: Gravite; title: string; url: string | null; in: string };
export type SecretTrouve = { file: string; line: number; rule: string; category: string; severity: Gravite; title: string };
export type ConfigFautive = { file: string; id: string; severity: Gravite; title: string; url: string | null };
export type CibleAnalyse = {
  kind: "image" | "code";
  name: string;
  ref: string;
  error: string | null;
  counts: Record<Gravite, number>;
  secrets_count: number;
  misconfigs_count: number;
  vulnerabilities: Faille[];
  secrets: SecretTrouve[];
  misconfigurations: ConfigFautive[];
};
export type Resume = Record<Gravite, number> & { secrets: number; misconfigs: number };
export type RapportAnalyse = {
  at: number;
  duration_ms: number;
  version: string;
  db_updated_at: string;
  scanner_image: string;
  trigger: "schedule" | "request";
  summary: Resume;
  truncated: number;
  error: string | null;
  targets: CibleAnalyse[];
};
export type LigneAnalyse = {
  id: string;
  recu_le: number;
  analyse_le: number;
  duree_ms: number;
  declencheur: "schedule" | "request";
  version: string;
  base_le: string;
  resume: Resume;
  erreur: string | null;
  tronques: number;
};
export type EtatAnalyse = {
  agent: string | null;
  hote: string | null;
  version_agent: string | null;
  connecte: boolean;
  annonce: boolean;
  active: boolean;
  planning: "daily" | "weekly" | null;
  en_cours: boolean;
  demandee_le: number | null;
  trivy: string | null;
};
export type VueAnalyses = { etat: EtatAnalyse; derniere: (LigneAnalyse & { rapport: RapportAnalyse }) | null; historique: LigneAnalyse[] };

/** Failles de toutes les cibles, avec leur cible, filtrées par gravité (null : toutes), les plus graves d'abord. */
export function failles(r: RapportAnalyse, gravite: Gravite | null): (Faille & { cible: string })[] {
  const l = r.targets.flatMap((c) => c.vulnerabilities.map((v) => ({ ...v, cible: `${c.kind === "image" ? "image" : "code"} ${c.name}` })));
  return l
    .filter((v) => gravite === null || v.severity === gravite)
    .sort((a, b) => GRAVITES.indexOf(a.severity) - GRAVITES.indexOf(b.severity) || a.id.localeCompare(b.id));
}

/** Constats listés par l'agent et constats comptés. Le rapport est plafonné (200 Ko) : au-delà, l'agent retire des
 *  LISTES les constats les moins graves, mais les totaux (`counts`, `secrets_count`, `misconfigs_count`) restent exacts.
 *  Une liste plus courte que son total doit donc se dire incomplète, jamais passer pour complète. */
export type Couverture = { listees: number; total: number };

/** Failles d'une cible (toutes gravités, ou une seule). */
export function couvertureFailles(c: CibleAnalyse, gravite: Gravite | null = null): Couverture {
  const total = gravite === null ? GRAVITES.reduce((a, g) => a + (c.counts?.[g] ?? 0), 0) : (c.counts?.[gravite] ?? 0);
  const listees = c.vulnerabilities.filter((v) => gravite === null || v.severity === gravite).length;
  return { listees, total: Math.max(total, listees) };
}

/** Failles de tout le rapport (pour l'onglet, avec son filtre de gravité). */
export function couvertureRapport(r: RapportAnalyse, gravite: Gravite | null): Couverture {
  return r.targets.reduce<Couverture>(
    (a, c) => {
      const x = couvertureFailles(c, gravite);
      return { listees: a.listees + x.listees, total: a.total + x.total };
    },
    { listees: 0, total: 0 },
  );
}

/** Secrets et configurations de tout le rapport. */
export function couvertureSecrets(r: RapportAnalyse): Couverture {
  const listees = r.targets.reduce((a, c) => a + c.secrets.length, 0);
  return { listees, total: Math.max(listees, r.targets.reduce((a, c) => a + (c.secrets_count ?? 0), 0)) };
}
export function couvertureConfigurations(r: RapportAnalyse): Couverture {
  const listees = r.targets.reduce((a, c) => a + c.misconfigurations.length, 0);
  return { listees, total: Math.max(listees, r.targets.reduce((a, c) => a + (c.misconfigs_count ?? 0), 0)) };
}

/** « 12 affichées sur 158 » quand une liste est incomplète ; rien si elle est complète. */
export function incomplet(x: Couverture, mot = "affichées"): string | null {
  return x.listees < x.total ? `${x.listees} ${mot} sur ${x.total}` : null;
}

export function secrets(r: RapportAnalyse): (SecretTrouve & { cible: string })[] {
  return r.targets.flatMap((c) => c.secrets.map((s) => ({ ...s, cible: `${c.kind === "image" ? "image" : "code"} ${c.name}` })));
}

export function configurations(r: RapportAnalyse): (ConfigFautive & { cible: string })[] {
  return r.targets
    .flatMap((c) => c.misconfigurations.map((m) => ({ ...m, cible: `${c.kind === "image" ? "image" : "code"} ${c.name}` })))
    .sort((a, b) => GRAVITES.indexOf(a.severity) - GRAVITES.indexOf(b.severity));
}

/** Ton d'un résumé : rouge s'il y a du critique ou un secret, ambre pour de l'élevé, sinon ok. */
export function ton(s: Resume): "rouge" | "ambre" | "ok" {
  if (s.CRITICAL > 0 || s.secrets > 0) return "rouge";
  if (s.HIGH > 0) return "ambre";
  return "ok";
}

/** Phrase de l'état vide (aucune analyse reçue) : ce qu'il manque, honnêtement. */
export function pourquoiVide(e: EtatAnalyse): string {
  if (!e.agent) return "Aucun agent ne garde ce projet.";
  if (!e.annonce) return "L'agent n'annonce pas d'analyse : il faut l'agent 1.3.0 ou plus, et « security: {scan: true} » dans kantama.yaml.";
  if (!e.active) return "L'analyse n'est pas activée : ajoutez « security: {scan: true} » à kantama.yaml.";
  if (e.en_cours) return "Première analyse en cours chez l'agent (base de failles à télécharger, puis images et code) : quelques minutes.";
  return `Analyse activée (${e.planning === "weekly" ? "chaque semaine" : "chaque jour"}) : la première arrive dans les minutes qui suivent le démarrage de l'agent, ou lancez-la maintenant.`;
}

export function duree(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min`;
}

/** Lien vers la fiche d'une faille : celui que Trivy donne, sinon la fiche NVD d'un identifiant CVE. */
export function lienFaille(v: Faille): string | null {
  if (v.url) return v.url;
  return /^CVE-\d{4}-\d{4,}$/.test(v.id) ? `https://nvd.nist.gov/vuln/detail/${v.id}` : null;
}
