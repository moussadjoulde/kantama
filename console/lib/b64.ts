// base64url sans remplissage (RFC 4648 §5), comme le central et l'agent.

export function versB64(octets: ArrayBuffer | Uint8Array): string {
  const u = octets instanceof Uint8Array ? octets : new Uint8Array(octets);
  let s = "";
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function deB64(texte: string): Uint8Array<ArrayBuffer> {
  if (/[+/]/.test(texte)) throw new Error("base64url attendu");
  const s = atob(texte.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (texte.length % 4)) % 4));
  const u = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}

export function hex(octets: ArrayBuffer | Uint8Array): string {
  const u = octets instanceof Uint8Array ? octets : new Uint8Array(octets);
  return Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
}
