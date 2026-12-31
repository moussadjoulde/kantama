// Lot N8 : fichiers de configuration. Le contenu joint à core.config.apply est revérifié ICI avant de signer (son SHA-256
// doit être celui que l'ordre signe), et les lignes changées sont montrées avant de préparer.

export const MASQUE = "••••";

function deB64(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

export async function empreinte(octets: Uint8Array): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", octets as BufferSource));
  return Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("");
}

export const empreinteTexte = (t: string) => empreinte(new TextEncoder().encode(t));

/** Le contenu joint, si son empreinte est celle que l'ordre signe ; sinon une erreur à afficher (ne pas signer). */
export async function verifierContenu(octetsB64: string | undefined | null, signee: unknown): Promise<{ texte: string | null; erreur: string | null }> {
  if (octetsB64 === undefined || octetsB64 === null) return { texte: null, erreur: "Le contenu joint à cet ordre est introuvable : ne le signez pas." };
  const o = deB64(octetsB64);
  if ((await empreinte(o)) !== signee) return { texte: null, erreur: "Le contenu joint n'est pas celui que l'ordre signe (empreinte différente) : ne le signez pas." };
  try {
    return { texte: new TextDecoder("utf-8", { fatal: true }).decode(o), erreur: null };
  } catch {
    return { texte: null, erreur: "Le contenu joint n'est pas du texte UTF-8 : ne le signez pas." };
  }
}

export type Ligne = { genre: "=" | "-" | "+"; texte: string; avant: number | null; apres: number | null };

/** Différences ligne à ligne (plus longue sous-suite commune). Au-delà de 2 000 lignes de chaque côté : tout est remplacé. */
export function differences(avant: string, apres: string): Ligne[] {
  const a = avant.split("\n");
  const b = apres.split("\n");
  if (a.length > 2000 || b.length > 2000) {
    return [...a.map((t, i) => ({ genre: "-" as const, texte: t, avant: i + 1, apres: null })), ...b.map((t, i) => ({ genre: "+" as const, texte: t, avant: null, apres: i + 1 }))];
  }
  const n = a.length;
  const m = b.length;
  const l = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) l[i][j] = a[i] === b[j] ? l[i + 1][j + 1] + 1 : Math.max(l[i + 1][j], l[i][j + 1]);
  const sortie: Ligne[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      sortie.push({ genre: "=", texte: a[i], avant: i + 1, apres: j + 1 });
      i++;
      j++;
    } else if (i < n && (j === m || l[i + 1][j] >= l[i][j + 1])) {
      sortie.push({ genre: "-", texte: a[i], avant: i + 1, apres: null });
      i++;
    } else {
      sortie.push({ genre: "+", texte: b[j], avant: null, apres: j + 1 });
      j++;
    }
  }
  return sortie;
}

/** Les lignes changées et quelques lignes autour (contexte), « … » entre deux blocs. */
export function resume(lignes: Ligne[], contexte = 2): (Ligne | null)[] {
  const garder = new Set<number>();
  lignes.forEach((l, k) => {
    if (l.genre !== "=") for (let x = k - contexte; x <= k + contexte; x++) garder.add(x);
  });
  const sortie: (Ligne | null)[] = [];
  let dernier = -2;
  lignes.forEach((l, k) => {
    if (!garder.has(k)) return;
    if (k !== dernier + 1 && sortie.length) sortie.push(null);
    sortie.push(l);
    dernier = k;
  });
  return sortie;
}

export function taille(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return n < 1024 ? `${n} o` : `${(n / 1024).toFixed(1).replace(".", ",")} Kio`;
}
