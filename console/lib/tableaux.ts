// Lot N11 : tableaux enregistrés. Un panneau trace 1 à 4 séries que le central GARDE déjà (hôte, PromQL déclarée, sonde) ;
// une série sans point sur la fenêtre est dite vide, jamais complétée.

export type SerieDispo = { cle: string; etiquette: string; libelle: string; unite: string };
export type PanneauTableau = { titre: string; series: { cle: string; etiquette: string }[] };
export type Tableau = { id: string; nom: string; fenetre: number; panneaux: PanneauTableau[]; cree_le: number; maj_le: number };
export type VueTableaux = { tableaux: Tableau[]; series: SerieDispo[]; limite: number | null; usage: number; fenetres: number[] };
export type DonneesTableau = {
  debut: number; fin: number; pas: number;
  panneaux: { titre: string; series: { cle: string; etiquette: string; libelle: string; unite: string; valeurs: (number | null)[] }[] }[];
};

export const PANNEAUX_MAX = 12;
export const SERIES_MAX = 4;

export const libelleFenetre = (s: number) => (s >= 86400 ? `${s / 86400} j` : `${s / 3600} h`);

export const cleSerie = (x: { cle: string; etiquette: string }) => `${x.cle}|${x.etiquette}`;

/** L'unité commune d'un panneau, ou "" si ses séries n'en partagent pas. */
export function uniteCommune(series: { unite: string }[]): string {
  const u = new Set(series.map((s) => s.unite));
  return u.size === 1 ? [...u][0] : "";
}

/** Un panneau a au moins une valeur sur la fenêtre. */
export const aDesValeurs = (p: DonneesTableau["panneaux"][number]) => p.series.some((s) => s.valeurs.some((v) => v !== null));

/** Ce qui manque pour enregistrer un tableau (vide : enregistrable). */
export function aCorriger(nom: string, panneaux: PanneauTableau[], dispo: SerieDispo[]): string {
  if (!nom.trim()) return "Donnez un nom au tableau.";
  if (panneaux.length > PANNEAUX_MAX) return `${PANNEAUX_MAX} panneaux au plus.`;
  const connues = new Set(dispo.map(cleSerie));
  for (const [i, p] of panneaux.entries()) {
    if (!p.titre.trim()) return `Panneau ${i + 1} : un titre.`;
    if (!p.series.length || p.series.length > SERIES_MAX) return `Panneau ${i + 1} : de 1 à ${SERIES_MAX} séries.`;
    if (p.series.some((s) => !connues.has(cleSerie(s)))) return `Panneau ${i + 1} : une série n'est plus gardée par le central.`;
  }
  return "";
}
