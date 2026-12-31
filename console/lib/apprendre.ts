// Parcours « Apprendre Kantama » : logique pure de la progression (gardée dans le navigateur) et des réponses aux
// questions. Le comportement de la page (clics, rendu) est dans app/(site)/_site/ComportementSite.tsx.

export const CLE_PROGRESSION = "kantama.apprendre.termines";

type Lecture = { getItem(cle: string): string | null };

/** Chapitres terminés, lus dans le stockage local ; seuls les chapitres connus sont gardés (ancien parcours, donnée abîmée). */
export function lireTermines(stockage: Lecture | null, connus: readonly string[]): string[] {
  if (!stockage) return [];
  try {
    const v: unknown = JSON.parse(stockage.getItem(CLE_PROGRESSION) ?? "[]");
    if (!Array.isArray(v)) return [];
    return [...new Set(v.filter((s): s is string => typeof s === "string" && connus.includes(s)))];
  } catch {
    return [];
  }
}

/** Ajoute un chapitre terminé (sans doublon), dans l'ordre du parcours. */
export function terminer(termines: readonly string[], chapitre: string, connus: readonly string[]): string[] {
  const t = new Set([...termines, chapitre]);
  return connus.filter((s) => t.has(s));
}

/** Premier chapitre pas encore terminé (null : parcours terminé). */
export function prochain(connus: readonly string[], termines: readonly string[]): string | null {
  return connus.find((s) => !termines.includes(s)) ?? null;
}

export function texteProgression(n: number, total: number): string {
  if (n <= 0) return "Pas encore commencé";
  if (n >= total) return `Parcours terminé : ${total} chapitres sur ${total}`;
  return `${n} ${n > 1 ? "chapitres terminés" : "chapitre terminé"} sur ${total}`;
}

export function reponseJuste(bonne: string | null, choisie: string | null): boolean {
  return !!bonne && bonne === choisie;
}
