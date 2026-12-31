// QR code (ISO/IEC 18004) écrit ici, sans dépendance : mode octet, correction L, versions 1 à 10
// (jusqu'à 271 octets), masque choisi par pénalité. Rendu comme la planche (qr-m : modules clairs sur fond sombre).

const L: Record<number, { ec: number; blocs: number[] }> = {
  1: { ec: 7, blocs: [19] },
  2: { ec: 10, blocs: [34] },
  3: { ec: 15, blocs: [55] },
  4: { ec: 20, blocs: [80] },
  5: { ec: 26, blocs: [108] },
  6: { ec: 18, blocs: [68, 68] },
  7: { ec: 20, blocs: [78, 78] },
  8: { ec: 24, blocs: [97, 97] },
  9: { ec: 30, blocs: [116, 116] },
  10: { ec: 18, blocs: [68, 68, 69, 69] },
};
const ALIGNEMENTS: Record<number, number[]> = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

// GF(256), polynôme 0x11D
const EXP = new Array<number>(512);
const LOG = new Array<number>(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const mul = (a: number, b: number) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function correction(donnees: number[], n: number): number[] {
  let g = [1];
  for (let i = 0; i < n; i++) {
    const s = new Array<number>(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      s[j] ^= g[j];
      s[j + 1] ^= mul(g[j], EXP[i]);
    }
    g = s;
  }
  const r = [...donnees, ...new Array<number>(n).fill(0)];
  for (let i = 0; i < donnees.length; i++) {
    const c = r[i];
    if (c) for (let j = 0; j < g.length; j++) r[i + j] ^= mul(g[j], c);
  }
  return r.slice(donnees.length);
}

function bch(valeur: number, poly: number): number {
  const deg = (x: number) => 31 - Math.clz32(x);
  let r = valeur << (deg(poly));
  while (r && deg(r) >= deg(poly)) r ^= poly << (deg(r) - deg(poly));
  return (valeur << deg(poly)) | r;
}

const MASQUES: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

export function matriceQr(texte: string): boolean[][] {
  const octets = Array.from(new TextEncoder().encode(texte));
  let v = 1;
  for (; v <= 10; v++) {
    const cap = L[v].blocs.reduce((a, b) => a + b, 0);
    const lg = v < 10 ? 8 : 16;
    if (4 + lg + 8 * octets.length <= cap * 8) break;
  }
  if (v > 10) throw new Error("texte trop long pour le QR code");
  const { ec, blocs } = L[v];
  const cap = blocs.reduce((a, b) => a + b, 0);
  // Flux de bits : mode octet (0100), longueur, données, fin, remplissage.
  const bits: number[] = [];
  const pousser = (x: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((x >> i) & 1);
  };
  pousser(4, 4);
  pousser(octets.length, v < 10 ? 8 : 16);
  octets.forEach((o) => pousser(o, 8));
  pousser(0, Math.min(4, cap * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const mots: number[] = [];
  for (let i = 0; i < bits.length; i += 8) mots.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let p = 0; mots.length < cap; p++) mots.push(p % 2 ? 0x11 : 0xec);
  // Blocs, correction, entrelacement.
  const blocsD: number[][] = [];
  let k = 0;
  for (const n of blocs) {
    blocsD.push(mots.slice(k, k + n));
    k += n;
  }
  const blocsE = blocsD.map((b) => correction(b, ec));
  const flux: number[] = [];
  for (let i = 0; i < Math.max(...blocs); i++) for (const b of blocsD) if (i < b.length) flux.push(b[i]);
  for (let i = 0; i < ec; i++) for (const b of blocsE) flux.push(b[i]);

  const n = 17 + 4 * v;
  const m: (boolean | null)[][] = Array.from({ length: n }, () => new Array<boolean | null>(n).fill(null));
  const reserve: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const poser = (r: number, c: number, x: boolean) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    m[r][c] = x;
    reserve[r][c] = true;
  };
  const reperes = (r0: number, c0: number) => {
    for (let r = -1; r <= 7; r++)
      for (let c = -1; c <= 7; c++) {
        const dans = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        poser(r0 + r, c0 + c, dans && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)));
      }
  };
  reperes(0, 0);
  reperes(0, n - 7);
  reperes(n - 7, 0);
  for (let i = 8; i < n - 8; i++) {
    poser(6, i, i % 2 === 0);
    poser(i, 6, i % 2 === 0);
  }
  const al = ALIGNEMENTS[v];
  for (const r of al)
    for (const c of al) {
      const der = al[al.length - 1];
      if ((r === 6 && c === 6) || (r === 6 && c === der) || (r === der && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) poser(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
    }
  poser(n - 8, 8, true); // module sombre
  // Zones de format et de version réservées.
  for (let i = 0; i < 9; i++) {
    if (!reserve[8][i]) poser(8, i, false);
    if (!reserve[i][8]) poser(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    poser(8, n - 1 - i, false);
    if (!reserve[n - 1 - i][8]) poser(n - 1 - i, 8, false);
  }
  if (v >= 7) {
    const vi = bch(v, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const b = ((vi >> i) & 1) === 1;
      poser(Math.floor(i / 3), n - 11 + (i % 3), b);
      poser(n - 11 + (i % 3), Math.floor(i / 3), b);
    }
  }
  // Données en zigzag.
  const donnees: [number, number][] = [];
  for (let c = n - 1; c >= 1; c -= 2) {
    if (c === 6) c = 5;
    const haut = ((c + 1) & 2) === 0;
    for (let i = 0; i < n; i++) {
      const r = haut ? n - 1 - i : i;
      for (const cc of [c, c - 1]) if (!reserve[r][cc]) donnees.push([r, cc]);
    }
  }
  const bitsF: boolean[] = [];
  flux.forEach((o) => {
    for (let i = 7; i >= 0; i--) bitsF.push(((o >> i) & 1) === 1);
  });

  let meilleure: boolean[][] | null = null;
  let score = Infinity;
  for (let mk = 0; mk < 8; mk++) {
    const g = m.map((l) => l.map((x) => !!x));
    donnees.forEach(([r, c], i) => (g[r][c] = (bitsF[i] ?? false) !== MASQUES[mk](r, c)));
    const fmt = bch((0b01 << 3) | mk, 0x537) ^ 0x5412;
    const bit = (i: number) => ((fmt >> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) g[i][8] = bit(i);
    g[7][8] = bit(6);
    g[8][8] = bit(7);
    g[8][7] = bit(8);
    for (let i = 9; i < 15; i++) g[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i++) g[8][n - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) g[n - 15 + i][8] = bit(i);
    g[n - 8][8] = true;
    const p = penalite(g);
    if (p < score) {
      score = p;
      meilleure = g;
    }
  }
  return meilleure!;
}

function penalite(g: boolean[][]): number {
  const n = g.length;
  let p = 0;
  for (let a = 0; a < 2; a++)
    for (let i = 0; i < n; i++) {
      let suite = 1;
      for (let j = 1; j < n; j++) {
        const x = a ? g[j][i] : g[i][j];
        const y = a ? g[j - 1][i] : g[i][j - 1];
        if (x === y) suite++;
        else {
          if (suite >= 5) p += suite - 2;
          suite = 1;
        }
      }
      if (suite >= 5) p += suite - 2;
    }
  for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) if (g[r][c] === g[r + 1][c] && g[r][c] === g[r][c + 1] && g[r][c] === g[r + 1][c + 1]) p += 3;
  const sombres = g.flat().filter(Boolean).length;
  p += Math.floor(Math.abs((sombres * 100) / (n * n) - 50) / 5) * 10;
  return p;
}

/** QR code de la planche (classe qr-m). `grand` : modules sombres sur fond clair, 168 px (comme .gd-cam-v .qr-m,
 *  planche M:lier) — pour la liaison du téléphone, lu par l'appareil photo à quelques centimètres. */
export function QrCode({ texte, grand, libelle = "QR code du lien de cet ordre" }: { texte: string; grand?: boolean; libelle?: string }) {
  let g: boolean[][];
  try {
    g = matriceQr(texte);
  } catch {
    return null;
  }
  const n = g.length;
  let d = "";
  g.forEach((l, r) => l.forEach((x, c) => x && (d += `M${c},${r}h1v1h-1z`)));
  return (
    <svg
      className="qr-m"
      viewBox={`-1 -1 ${n + 2} ${n + 2}`}
      role="img"
      aria-label={libelle}
      shapeRendering="crispEdges"
      style={grand ? { width: 168, height: 168, padding: 10, border: 0, borderRadius: 8, background: "#F2F2F2" } : undefined}
    >
      <path d={d} fill={grand ? "#0B0C0F" : "var(--t2)"} />
    </svg>
  );
}
