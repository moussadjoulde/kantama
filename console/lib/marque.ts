// Marque d'un espace (lot E, §43) : la couleur d'accent remplace le bleu de la charte, sans rien perdre en
// lisibilité. Le central refuse une couleur qui se lit mal sur le fond sombre (contraste < 4,5, même formule :
// serveur/kantama_central/marque.py) ; ici, on en dérive la teinte des boutons (texte blanc) et celle du thème
// de jour (texte sur fond blanc), en l'assombrissant juste assez pour atteindre 4,5.

export const FOND_SOMBRE = "#08090A"; // --n0 (app/kantama.css)
export const BLANC = "#FFFFFF";
export const CONTRASTE_MIN = 4.5;

const HEX = /^#[0-9a-fA-F]{6}$/;

export function valide(c: string | null | undefined): c is string {
  return !!c && HEX.test(c);
}

function canaux(hex: string): [number, number, number] {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
}

function lin(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function luminance(hex: string): number {
  const [r, g, b] = canaux(hex);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contraste(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

const hex2 = (n: number) => Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, "0").toUpperCase();

/** Mélange `hex` vers le noir : t = 0 → la couleur, t = 1 → noir. */
export function assombrir(hex: string, t: number): string {
  const [r, g, b] = canaux(hex);
  return `#${hex2(r * (1 - t))}${hex2(g * (1 - t))}${hex2(b * (1 - t))}`;
}

/** La teinte la plus proche de `hex` qui porte un texte blanc (ou se lit sur du blanc) avec un contraste ≥ 4,5. */
export function lisibleSurBlanc(hex: string): string {
  for (let t = 0; t <= 1.0001; t += 0.02) {
    const c = assombrir(hex, t);
    if (contraste(c, BLANC) >= CONTRASTE_MIN) return c;
  }
  return "#000000";
}

export type Teintes = { bleu: string; bleuT: string; bleuB: string; clair: string };

/** Jetons de la charte remplacés par la marque : `--bleu` et `--bleu-t` (repères et liens sur fond sombre),
 *  `--bleu-b` (fond des boutons, texte blanc), et les trois en thème de jour (`clair`). */
export function teintes(couleur: string): Teintes | null {
  if (!valide(couleur) || contraste(couleur, FOND_SOMBRE) < CONTRASTE_MIN) return null;
  const c = couleur.toUpperCase();
  const fonce = lisibleSurBlanc(c);
  return { bleu: c, bleuT: c, bleuB: fonce, clair: fonce };
}

/** Feuille de style qui applique la marque (vide si la couleur n'est pas lisible : la charte reste). */
export function feuilleMarque(couleur: string | null | undefined): string {
  const t = couleur ? teintes(couleur) : null;
  if (!t) return "";
  return `:root{--bleu:${t.bleu};--bleu-t:${t.bleuT};--bleu-b:${t.bleuB}}:root.clair{--bleu:${t.clair};--bleu-t:${t.clair};--bleu-b:${t.clair}}`;
}
