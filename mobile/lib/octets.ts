// Octets : base64url (RFC 4648 §5, sans remplissage, comme le central et l'agent), UTF-8 strict et SHA-256.
//
// Écrits ici sans dépendance ni API de la plateforme : le moteur JavaScript du téléphone (Hermes) n'offre
// ni WebCrypto ni de décodeur UTF-8 « fatal », et ces fonctions doivent donner EXACTEMENT les mêmes
// résultats sur le téléphone, sous Node (essais) et dans la console (navigateur). Vérifiées contre
// node:crypto et les vecteurs partagés (spec/vecteurs/ordre-v1.json).

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const INVERSE: Record<string, number> = Object.fromEntries([...ALPHABET].map((c, i) => [c, i]));

/** Octets → base64url sans remplissage. */
export function versB64(octets: Uint8Array): string {
  let s = "";
  for (let i = 0; i < octets.length; i += 3) {
    const a = octets[i];
    const b = i + 1 < octets.length ? octets[i + 1] : 0;
    const c = i + 2 < octets.length ? octets[i + 2] : 0;
    s += ALPHABET[a >> 2] + ALPHABET[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < octets.length) s += ALPHABET[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < octets.length) s += ALPHABET[c & 63];
  }
  return s;
}

/** base64url (sans remplissage) → octets. Refuse « + », « / », « = » et tout caractère étranger. */
export function deB64(texte: string): Uint8Array {
  if (texte.length % 4 === 1) throw new Error("base64url invalide");
  const sortie = new Uint8Array(Math.floor((texte.length * 3) / 4));
  let n = 0;
  let tampon = 0;
  let bits = 0;
  for (const c of texte) {
    const v = INVERSE[c];
    if (v === undefined) throw new Error("base64url attendu");
    tampon = (tampon << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      sortie[n++] = (tampon >> bits) & 0xff;
    }
  }
  return sortie.slice(0, n);
}

export function hex(octets: Uint8Array): string {
  return Array.from(octets, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Texte → UTF-8. */
export function utf8(texte: string): Uint8Array {
  const sortie: number[] = [];
  for (const car of texte) {
    const p = car.codePointAt(0) as number;
    if (p < 0x80) sortie.push(p);
    else if (p < 0x800) sortie.push(0xc0 | (p >> 6), 0x80 | (p & 63));
    else if (p < 0x10000) sortie.push(0xe0 | (p >> 12), 0x80 | ((p >> 6) & 63), 0x80 | (p & 63));
    else sortie.push(0xf0 | (p >> 18), 0x80 | ((p >> 12) & 63), 0x80 | ((p >> 6) & 63), 0x80 | (p & 63));
  }
  return Uint8Array.from(sortie);
}

/** UTF-8 → texte, en mode STRICT : une séquence invalide (tronquée, trop longue, substitut) est refusée,
 *  comme TextDecoder("utf-8", { fatal: true }) dans la console. On ne relit jamais « à peu près » un ordre. */
export function deUtf8(o: Uint8Array): string {
  let s = "";
  for (let i = 0; i < o.length; ) {
    const a = o[i];
    let p: number;
    let n: number;
    if (a < 0x80) [p, n] = [a, 1];
    else if (a >= 0xc2 && a <= 0xdf) [p, n] = [a & 31, 2];
    else if (a >= 0xe0 && a <= 0xef) [p, n] = [a & 15, 3];
    else if (a >= 0xf0 && a <= 0xf4) [p, n] = [a & 7, 4];
    else throw new Error("UTF-8 invalide");
    if (i + n > o.length) throw new Error("UTF-8 tronqué");
    for (let k = 1; k < n; k++) {
      const c = o[i + k];
      if ((c & 0xc0) !== 0x80) throw new Error("UTF-8 invalide");
      p = (p << 6) | (c & 63);
    }
    if ((n === 3 && p < 0x800) || (n === 4 && (p < 0x10000 || p > 0x10ffff)) || (p >= 0xd800 && p <= 0xdfff)) throw new Error("UTF-8 invalide");
    s += String.fromCodePoint(p);
    i += n;
  }
  return s;
}

// ── SHA-256 (FIPS 180-4) ────────────────────────────────────────────────────
const K = Uint32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256(message: Uint8Array): Uint8Array {
  const longueur = message.length;
  const total = Math.ceil((longueur + 9) / 64) * 64;
  const m = new Uint8Array(total);
  m.set(message);
  m[longueur] = 0x80;
  const bits = longueur * 8;
  const vue = new DataView(m.buffer);
  vue.setUint32(total - 8, Math.floor(bits / 2 ** 32));
  vue.setUint32(total - 4, bits >>> 0);
  const h = Uint32Array.from([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rot = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let bloc = 0; bloc < total; bloc += 64) {
    for (let t = 0; t < 16; t++) w[t] = vue.getUint32(bloc + t * 4);
    for (let t = 16; t < 64; t++) {
      const s0 = rot(w[t - 15], 7) ^ rot(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rot(w[t - 2], 17) ^ rot(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, k] = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]];
    for (let t = 0; t < 64; t++) {
      const t1 = (k + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[t] + w[t]) >>> 0;
      const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      [k, g, f, e, d, c, b, a] = [g, f, e, (d + t1) >>> 0, c, b, a, (t1 + t2) >>> 0];
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + k) >>> 0;
  }
  const sortie = new Uint8Array(32);
  const sv = new DataView(sortie.buffer);
  for (let i = 0; i < 8; i++) sv.setUint32(i * 4, h[i]);
  return sortie;
}

/** Concatène des morceaux d'octets. */
export function joindre(...morceaux: Uint8Array[]): Uint8Array {
  const sortie = new Uint8Array(morceaux.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of morceaux) {
    sortie.set(x, i);
    i += x.length;
  }
  return sortie;
}

/** Comparaison à temps constant (défis). */
export function egaux(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}
