// Jetons de la planche v8 (docs/ecrans/v5/styles.css → v6 → v7 → v8/commun.css, dans l'ordre de la cascade) :
// mêmes valeurs, rien d'inventé. Thème sombre par défaut, thème clair (« .clair ») quand le système l'est.
//
// Règle de marque : le BLEU n'apparaît que sur ce qui attend une signature ; vert, ambre et rouge sont
// réservés à l'état de la production.

import { useColorScheme } from "react-native";

export type Jetons = {
  n0: string; n1: string; n2: string; n3: string;
  b1: string; b2: string;
  t1: string; t2: string; t3: string; t4: string; t5: string;
  bleu: string; bleuT: string; bleuB: string;
  vert: string; ambre: string; rouge: string;
  /** Fond du bouton danger (.bi-danger) et son texte. */
  dangerFond: string; dangerTexte: string;
  /** Pastille rouge du compteur d'onglet (.tb-i a b). */
  compteur: string;
  /** Fond du « choisi » faux (.gd-faux : rouge 8 % sur n1), halo vert du check (.gd-ok-g), rouge (.gd-r-g). */
  fauxFond: string; okHalo: string; rougeHalo: string; bleuHalo: string;
  voile: string; blanc: string; noir: string;
  /** Caméra (M:lier) : fond #050505, texte #CFCFCF, QR #F2F2F2 (gd-cam). */
  camFond: string; camTexte: string;
  /** Barre d'onglets iOS : n1 à 92 % (.tb-i) ; indicateur actif Android (.nb-a a.on .nb-p). */
  barre: string; ongletActif: string;
  /** « Maintenir pour signer » : color-mix(bleu-b 55 %, n1) (.gd-mt) ; fenêtre système : n3 à 92 % (.gd-fid). */
  maintienFond: string; feuille: string;
  clair: boolean;
};

const commun = {
  vert: "#4CB782", ambre: "#E5A93B", rouge: "#F2555A",
  dangerFond: "rgba(242,73,92,.14)", dangerTexte: "#FF6B76", compteur: "#E5484D",
  okHalo: "rgba(76,183,130,.16)", rougeHalo: "rgba(242,85,90,.15)",
  blanc: "#FFFFFF", noir: "#000000", camFond: "#050505", camTexte: "#CFCFCF",
};

export const SOMBRE: Jetons = {
  ...commun,
  n0: "#121212", n1: "#1A1A1A", n2: "#202020", n3: "#282828",
  b1: "#262626", b2: "#2E2E2E",
  t1: "#EDEDED", t2: "#C8C8C8", t3: "#A0A0A0", t4: "#707070", t5: "#3E3E3E",
  bleu: "#7B8EFF", bleuT: "#A3B1FF", bleuB: "#2E4CE0",
  bleuHalo: "rgba(123,142,255,.16)",
  voile: "rgba(0,0,0,.55)",
  barre: "rgba(26,26,26,.92)", ongletActif: "rgba(123,142,255,.18)",
  maintienFond: "#253687", feuille: "rgba(40,40,40,.92)", fauxFond: "#2B1F1F",
  clair: false,
};

export const CLAIR: Jetons = {
  ...commun,
  n0: "#F8F8F8", n1: "#FFFFFF", n2: "#F3F3F3", n3: "#EAEAEA",
  b1: "#E8E8E8", b2: "#DCDCDC",
  t1: "#171717", t2: "#3F3F3F", t3: "#616161", t4: "#8A8A8A", t5: "#CFCFCF",
  bleu: "#2142D6", bleuT: "#2142D6", bleuB: "#2142D6",
  bleuHalo: "rgba(33,66,214,.16)",
  voile: "rgba(0,0,0,.3)",
  barre: "rgba(255,255,255,.92)", ongletActif: "rgba(33,66,214,.12)",
  maintienFond: "#8597E8", feuille: "rgba(234,234,234,.92)", fauxFond: "#FEF1F2",
  clair: true,
};

export function useJetons(): Jetons {
  return useColorScheme() === "light" ? CLAIR : SOMBRE;
}

// ── Polices : Inter (--sans, v6) et Geist Mono (--mono, v5), chargées par app/_layout.tsx ─────────
const SANS: Record<number, string> = { 400: "Inter_400Regular", 500: "Inter_500Medium", 600: "Inter_600SemiBold", 700: "Inter_700Bold" };
const MONO: Record<number, string> = { 400: "GeistMono_400Regular", 500: "GeistMono_500Medium", 600: "GeistMono_600SemiBold" };

/** `font: <poids> <taille>/<interligne> var(--sans|--mono)` de la planche. 450 → 400, 560 → 500 (cascade v6). */
export function police(poids: number, taille: number, o: { mono?: boolean; interligne?: number; espacement?: number } = {}) {
  const p = poids >= 650 ? 700 : poids >= 580 ? 600 : poids >= 480 ? 500 : 400;
  const famille = o.mono ? MONO[Math.min(p, 600)] : SANS[p];
  return {
    fontFamily: famille,
    fontSize: taille,
    ...(o.interligne ? { lineHeight: Math.round(taille * o.interligne) } : {}),
    ...(o.espacement ? { letterSpacing: o.espacement * taille } : {}),
  };
}
