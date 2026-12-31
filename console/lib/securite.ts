// Lot N9 : sécurité de l'hôte, lue par l'agent sans commande. Les phrases disent « inconnu » quand l'agent n'a pas pu lire :
// jamais de valeur supposée.

export type Connexion = { user: string; method: string; from: string; at: number };
export type RegleUfw = { action: string; proto: string; port: string; from: "partout" | "restreint"; ipv6: boolean; direction: string };
export type ReleveSecurite = {
  at: number;
  updates: { known: boolean; reason: string | null; pending: number; security: number; computed_at: number | null; lists_updated_at: number | null };
  reboot: { known: boolean; reason: string | null; required: boolean; since: number | null; packages: string[] };
  ssh: {
    log_known: boolean; log_reason: string | null; log: string | null; window_from: number | null; accepted: Connexion[]; accepted_count: number; failed: number;
    failed_sources: number; config_known: boolean; config_reason: string | null; permit_root_login: string | null; password_authentication: string | null;
    kbd_interactive_authentication: string | null; defaults: string[];
  };
  firewall: { kind: "ufw"; known: boolean; reason: string | null; enabled: boolean; rules: RegleUfw[] };
};
export type VueSecurite = { releve: ReleveSecurite | null; recu_le: number | null; droit: boolean; seuil_redemarrage_j: number };

export type Etat = "ok" | "alerte" | "inconnu";

export function etatMisesAJour(r: ReleveSecurite): { etat: Etat; texte: string } {
  const u = r.updates;
  if (!u.known) return { etat: "inconnu", texte: u.reason ?? "non lu" };
  if (u.security > 0) return { etat: "alerte", texte: `${u.pending} en attente, dont ${u.security} de sécurité` };
  return { etat: u.pending > 0 ? "alerte" : "ok", texte: u.pending > 0 ? `${u.pending} en attente, aucune de sécurité` : "aucune en attente" };
}

export function etatRedemarrage(r: ReleveSecurite, maintenant: number, seuilJ: number): { etat: Etat; texte: string } {
  const b = r.reboot;
  if (!b.known) return { etat: "inconnu", texte: b.reason ?? "non lu" };
  if (!b.required) return { etat: "ok", texte: "non requis" };
  const j = b.since ? Math.floor((maintenant - b.since) / 86400) : null;
  return { etat: j !== null && j >= seuilJ ? "alerte" : "ok", texte: `requis${j !== null ? ` depuis ${j} j` : ""}${b.packages.length ? ` (${b.packages.slice(0, 3).join(", ")})` : ""}` };
}

const ROOT: Record<string, string> = {
  yes: "permise", no: "refusée", "prohibit-password": "par clé seulement", "without-password": "par clé seulement", "forced-commands-only": "commandes imposées seulement",
};

export function etatSSH(r: ReleveSecurite): { etat: Etat; texte: string } {
  const s = r.ssh;
  if (!s.config_known) return { etat: "inconnu", texte: s.config_reason ?? "non lu" };
  const root = ROOT[s.permit_root_login ?? ""] ?? "inconnue";
  const mdp = s.password_authentication === "no" ? "mots de passe refusés" : "mots de passe permis";
  const defaut = (k: string) => (s.defaults.includes(k) ? " (défaut)" : "");
  return {
    etat: s.permit_root_login === "yes" && s.password_authentication === "yes" ? "alerte" : "ok",
    texte: `root : ${root}${defaut("permitrootlogin")} · ${mdp}${defaut("passwordauthentication")}`,
  };
}

export function etatParFeu(r: ReleveSecurite): { etat: Etat; texte: string } {
  const f = r.firewall;
  if (!f.known) return { etat: "inconnu", texte: f.reason ?? "non lu" };
  if (!f.enabled) return { etat: "alerte", texte: "ufw installé mais inactif" };
  const ouverts = f.rules.filter((x) => x.from === "partout" && x.action !== "deny" && x.action !== "reject");
  return { etat: "ok", texte: `ufw actif · ${f.rules.length} règle${f.rules.length > 1 ? "s" : ""}, dont ${ouverts.length} ouverte${ouverts.length > 1 ? "s" : ""} à tous` };
}
