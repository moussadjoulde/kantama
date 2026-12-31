// Validation des paramètres AVANT envoi, à l'identique du central (serveur/kantama_central/parametres.py)
// et de l'agent. Elle n'épargne qu'un aller-retour : le central revalide, puis l'agent, qui décide.

import type { Declaration, ParamDec } from "@/lib/api";

export type Saisie = Record<string, string | boolean>;
export type Valeurs = Record<string, string | number | boolean>;

const CONTROLE = /[\u0000-\u001f\u007f]/;

function motif(p: string): RegExp | null {
  try {
    return new RegExp(`^(?:${p})$`);
  } catch {
    return null; // motif propre à Python : le central tranchera
  }
}

export function valeurInitiale(p: ParamDec): string | boolean {
  if (p.type === "bool") return false;
  if (p.type === "choice" && p.required && p.choices?.length === 1) return p.choices[0];
  return "";
}

/** Renvoie [valeurs typées, erreurs par champ]. */
export function valider(decl: Declaration, saisie: Saisie): [Valeurs, Record<string, string>] {
  const valeurs: Valeurs = {};
  const erreurs: Record<string, string> = {};
  for (const p of decl.params) {
    const v = saisie[p.name];
    if (p.type === "bool") {
      valeurs[p.name] = v === true;
      continue;
    }
    const texte = typeof v === "string" ? v : "";
    if (texte === "") {
      if (p.required) erreurs[p.name] = "Obligatoire.";
      continue;
    }
    if (CONTROLE.test(texte)) {
      erreurs[p.name] = "Caractère de contrôle interdit (retour à la ligne, tabulation…).";
      continue;
    }
    if (p.type === "choice") {
      if (!(p.choices ?? []).includes(texte)) erreurs[p.name] = "Valeur hors des choix déclarés.";
      else valeurs[p.name] = texte;
    } else if (p.type === "int") {
      if (!/^-?[0-9]+$/.test(texte.trim())) {
        erreurs[p.name] = "Nombre entier attendu.";
        continue;
      }
      const n = Number(texte.trim());
      if (!Number.isSafeInteger(n)) erreurs[p.name] = "Nombre trop grand.";
      else if (p.min !== undefined && p.min !== null && n < p.min) erreurs[p.name] = `Au moins ${p.min}.`;
      else if (p.max !== undefined && p.max !== null && n > p.max) erreurs[p.name] = `Au plus ${p.max}.`;
      else valeurs[p.name] = n;
    } else {
      const r = p.pattern ? motif(p.pattern) : null;
      if (p.max_length && texte.length > p.max_length) erreurs[p.name] = `${p.max_length} caractères au plus (${texte.length} saisis).`;
      else if (r && !r.test(texte)) erreurs[p.name] = "Ne respecte pas le format déclaré dans kantama.yaml.";
      else valeurs[p.name] = texte;
    }
  }
  return [valeurs, erreurs];
}

/** Aide sous le champ : type, nom technique, contraintes. */
export function aide(p: ParamDec): string {
  const morceaux: string[] = [{ string: "texte", int: "entier", bool: "oui / non", choice: "choix" }[p.type] ?? p.type, p.name];
  if (p.required && p.type !== "bool") morceaux.push("requis");
  if (p.type === "int" && (p.min != null || p.max != null)) morceaux.push(p.min != null && p.max != null ? `${p.min} à ${p.max}` : p.min != null ? `≥ ${p.min}` : `≤ ${p.max}`);
  if (p.max_length) morceaux.push(`${p.max_length} car. max`);
  if (p.pattern) morceaux.push(`format ${p.pattern}`);
  return morceaux.join(" · ");
}
