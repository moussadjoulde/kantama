// Sans « use client » : lu aussi par la mise en page racine (composant serveur).
export const CLE_THEME = "kantama.theme";

/** Script posé dans <head> : applique le thème avant le premier rendu (aucun éclair sombre → clair), et le menu
 *  réduit (aucun saut de la barre latérale à l'arrivée de la page). */
export const SCRIPT_THEME = `try{var t=localStorage.getItem("${CLE_THEME}")||"sombre";if(t==="clair"||(t==="systeme"&&matchMedia("(prefers-color-scheme: light)").matches))document.documentElement.classList.add("clair");if(localStorage.getItem("kantama.menu")==="reduit")document.documentElement.classList.add("k-menu-reduit")}catch(e){}`;

/** Pages publiques (site, connexion, inscription) : sombres seulement, comme leur maquette. Posé en tête
 *  de leur corps, il retire « .clair » avant la première peinture ; useSombre() le rend en partant. */
export const SCRIPT_SOMBRE = `document.documentElement.classList.remove("clair")`;
