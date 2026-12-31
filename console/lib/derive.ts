// Lot K : dérive et conformité. Ce que la console affiche des avis signés par l'agent (sujets, contrôles, traitement)
// et ce qu'elle relit dans un ordre core.drift.accept avant la signature (dérives désignées, état observé exact).

export const ACTION_ACCEPTER = "core.drift.accept";

export const LIBELLES_CONTROLE: Record<string, string> = {
  image: "image changée",
  container: "conteneur",
  restart: "redémarré à la main",
  env: "variables d'environnement",
  content: "fichier modifié",
  unknown: "conteneur inconnu",
};

export const LIBELLES_TRAITEMENT: Record<string, string> = {
  order: "close par un ordre signé",
  accepted: "acceptée comme nouvelle référence",
  observed: "revenue à l'état signé",
};

/** Un sujet de l'agent, lisible : « web · production », « fichier compose compose.yml », « liste de confiance »… */
export function sujetLisible(sujet: string): string {
  const [genre, ...reste] = sujet.split("/");
  switch (genre) {
    case "app":
      return reste.length === 2 ? `${reste[1]} · ${reste[0]}` : sujet;
    case "compose":
      return `${reste.join("/")} (compose)`;
    case "compose-file":
      return `fichier compose ${reste.join("/")}`;
    case "variables":
      return reste.length === 2 ? `variables de ${reste[1]} · ${reste[0]}` : sujet;
    case "container":
      return `conteneur ${reste.join("/")}`;
    case "trust":
      return "liste de confiance de l'agent";
    case "policy":
      return "politique de l'agent";
    case "manifest":
      return "kantama.yaml";
  }
  return sujet;
}

/** Les paires (dérive, état observé) que désigne un ordre core.drift.accept, lues dans ses octets signés. */
export function derivesDeLOrdre(params: Record<string, unknown>): { cle: string; observe: string }[] {
  const ids = typeof params.drifts === "string" ? params.drifts.split(",") : [];
  const obs = typeof params.observed === "string" ? params.observed.split(",") : [];
  if (ids.length !== obs.length || ids.some((x) => !/^[0-9a-f]{16}$/.test(x)) || obs.some((x) => !/^[0-9a-f]{16}$/.test(x))) return [];
  return ids.map((cle, i) => ({ cle, observe: obs[i] }));
}

/** Une valeur d'un état attendu ou observé, courte : identifiants d'image et empreintes tronqués, listes jointes. */
export function valeurCourte(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (Array.isArray(v)) return v.length ? v.map((x) => valeurCourte(x)).join(", ") : "aucune";
  if (typeof v === "boolean") return v ? "oui" : "non";
  if (typeof v === "string") {
    if (/^sha256:[0-9a-f]{64}$/.test(v)) return v.slice(0, 19);
    if (/^[0-9a-f]{40,64}$/.test(v)) return v.slice(0, 12);
    return v;
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

const NOMS_CHAMP: Record<string, string> = {
  image: "image",
  image_id: "identifiant d'image",
  container: "conteneur",
  container_id: "identifiant du conteneur",
  commit: "commit signé",
  started_at: "démarré le",
  restart_count: "redémarrages par Docker",
  running: "en marche",
  state: "état",
  names: "noms",
  added: "ajoutées",
  removed: "retirées",
  changed: "valeur changée",
  sha256: "empreinte",
  absent: "absent",
  file: "fichier",
  keys: "passkeys",
  added_keys: "passkeys ajoutées",
  removed_keys: "passkeys retirées",
  members_added: "membres ajoutés",
  members_removed: "membres retirés",
  running_sha: "en service",
  known: "connu de la référence",
  unreadable: "illisible",
  compose_files_added: "fichiers compose déclarés en plus",
  compose_files_removed: "fichiers compose plus déclarés",
};

/** Les lignes « champ · attendu · observé » d'une dérive (rien de secret : l'agent n'envoie que noms et empreintes). */
export function comparaison(attendu: Record<string, unknown>, observe: Record<string, unknown>): { champ: string; attendu: string; observe: string; differe: boolean }[] {
  const cles = [...new Set([...Object.keys(attendu), ...Object.keys(observe)])].filter((k) => !(k === "sha256" && "names" in observe));
  return cles.map((k) => {
    const a = k in attendu ? valeurCourte(attendu[k]) : "";
    const o = k in observe ? valeurCourte(observe[k]) : "";
    return { champ: NOMS_CHAMP[k] ?? k, attendu: a, observe: o, differe: k in attendu && k in observe && a !== o };
  });
}

/** Période d'un rapport de conformité : les N derniers jours jusqu'à maintenant (bornes en secondes). */
export function derniersJours(n: number, maintenant = Date.now() / 1000): { debut: number; fin: number } {
  const fin = Math.floor(maintenant);
  return { debut: fin - n * 86400, fin };
}

/** « 2026-11-17 » (UTC) ↔ secondes, pour les champs de date de la période. */
export function versJour(t: number): string {
  return new Date(t * 1000).toISOString().slice(0, 10);
}
export function depuisJour(j: string, finDeJournee = false): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(j)) return null;
  const t = Date.parse(`${j}T00:00:00Z`);
  return Number.isNaN(t) ? null : t / 1000 + (finDeJournee ? 86399 : 0);
}
