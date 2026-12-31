// Empreinte d'agent en 6 MOTS : une autre écriture des MÊMES 64 bits que l'empreinte hexadécimale (16 caractères),
// identique à l'agent (agent/internal/identite/mots.go). 6 × 11 bits = 66 bits = les 64 bits de l'empreinte suivis
// de 2 bits de contrôle (somme des 8 octets modulo 4). Rien n'est réduit : comparer les 6 mots revient à comparer
// les 16 caractères.

import { MOTS } from "./mots-liste.ts";

const INDEX = new Map(MOTS.map((m, i) => [m, i]));

/** « c41e9a075d2f7be0 » (espaces tolérés) → 6 mots, ou null si ce n'est pas une empreinte de 16 caractères. */
export function enMots(empreinte: string): string[] | null {
  const h = empreinte.replace(/\s+/g, "").toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(h)) return null;
  let somme = 0;
  for (let i = 0; i < 16; i += 2) somme += parseInt(h.slice(i, i + 2), 16);
  const n = (BigInt("0x" + h) << 2n) | BigInt(somme & 3);
  const mots: string[] = [];
  for (let i = 0; i < 6; i++) mots.push(MOTS[Number((n >> BigInt(11 * (5 - i))) & 2047n)]);
  return mots;
}

function sansAccents(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

/** 6 mots (casse, accents et espaces tolérés) → empreinte hexadécimale, ou null (mot inconnu, nombre, contrôle). */
export function depuisMots(saisie: string): string | null {
  const champs = sansAccents(saisie).toLowerCase().split(/[\s·,;-]+/).filter(Boolean);
  if (champs.length !== 6) return null;
  let n = 0n;
  for (const w of champs) {
    const i = INDEX.get(w);
    if (i === undefined) return null;
    n = (n << 11n) | BigInt(i);
  }
  const controle = Number(n & 3n);
  const h = (n >> 2n).toString(16).padStart(16, "0");
  let somme = 0;
  for (let i = 0; i < 16; i += 2) somme += parseInt(h.slice(i, i + 2), 16);
  return (somme & 3) === controle ? h : null;
}

/** Saisie de comparaison : 16 caractères hexadécimaux OU 6 mots → empreinte hexadécimale normalisée (sinon null). */
export function empreinteSaisie(saisie: string): string | null {
  const h = saisie.replace(/\s+/g, "").toLowerCase();
  if (/^[0-9a-f]{16}$/.test(h)) return h;
  return depuisMots(saisie);
}
