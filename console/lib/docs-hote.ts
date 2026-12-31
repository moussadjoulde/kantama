// Documentation servie sur son sous-domaine (docs.<domaine principal>, ex. docs.kantama.app).
//
// - Sur docs.<principal> : « / » est la documentation, « /<page> » une de ses pages ; « /documentation/… » y renvoie
//   (308) sans le préfixe ; tout autre chemin (plusieurs segments) part vers le site principal.
// - Sur <principal> : « /documentation » et « /documentation/<page> » renvoient (308) vers docs.<principal>.
// - Le parcours guidé « /apprendre » et ses chapitres « /apprendre/<chapitre> » gardent leur chemin sur docs.<principal>,
//   et y sont renvoyés (308) depuis le domaine principal, comme la documentation.
// - Les liens du HTML généré (« /documentation/<page> », « /journal »…) sont réécrits à l'affichage sur docs.<principal> :
//   un clic ne passe jamais par une redirection.

export const PREFIXE_DOCS = "docs.";

/** Domaine principal d'un hôte « docs.<principal> » (null : ce n'est pas un hôte de documentation). */
export function principalDeDocs(hote: string): string | null {
  return hote.startsWith(PREFIXE_DOCS) && hote.length > PREFIXE_DOCS.length ? hote.slice(PREFIXE_DOCS.length) : null;
}

/** Un hôte public (pas « localhost:3000 », pas une adresse sans point) : seul cas où l'on renvoie vers docs.<hôte>. */
export function hotePublic(hote: string): boolean {
  return hote.includes(".") && !hote.includes(":") && !hote.endsWith(".localhost") && hote !== "localhost";
}

export type Aiguillage = { type: "reecrire"; chemin: string } | { type: "rediriger"; url: string } | { type: "suivre" };

/** Sur docs.<principal> : que faire de ce chemin. */
export function aiguillerDocs(chemin: string, recherche: string, hoteDocs: string, principal: string): Aiguillage {
  if (chemin === "/documentation" || chemin.startsWith("/documentation/")) {
    const reste = chemin.slice("/documentation".length) || "/";
    return { type: "rediriger", url: `https://${hoteDocs}${reste}${recherche}` };
  }
  if (estApprendre(chemin)) return { type: "suivre" };
  if (chemin === "/") return { type: "reecrire", chemin: "/documentation" };
  // Fichiers servis à la racine (icônes, robots…) : laissés tels quels.
  if (/\.[a-z0-9]+$/i.test(chemin)) return { type: "suivre" };
  const m = /^\/([a-z0-9-]+)\/?$/.exec(chemin);
  if (m) return { type: "reecrire", chemin: `/documentation/${m[1]}` };
  return { type: "rediriger", url: `https://${principal}${chemin}${recherche}` };
}

/** « /apprendre » ou « /apprendre/<chapitre> » : le parcours guidé, même chemin sur docs.<principal>. */
export function estApprendre(chemin: string): boolean {
  return chemin === "/apprendre" || chemin.startsWith("/apprendre/");
}

/** Sur <principal> : « /documentation… » et « /apprendre… » → docs.<principal> (null : rien à faire). */
export function versDocs(chemin: string, recherche: string, principal: string): string | null {
  if (estApprendre(chemin)) return `https://${PREFIXE_DOCS}${principal}${chemin}${recherche}`;
  if (chemin !== "/documentation" && !chemin.startsWith("/documentation/")) return null;
  const reste = chemin.slice("/documentation".length) || "/";
  return `https://${PREFIXE_DOCS}${principal}${reste === "/demarrer" ? "/" : reste}${recherche}`;
}

/** Réécrit les liens du HTML généré pour une page servie sur docs.<principal>. */
export function liensPourDocs(html: string, principal: string): string {
  return html.replace(/href="(\/(?!\/)[^"]*)"/g, (_, lien: string) => {
    if (lien === "/documentation" || lien.startsWith("/documentation#") || lien.startsWith("/documentation?")) {
      return `href="/${lien.slice("/documentation".length)}"`;
    }
    if (lien.startsWith("/documentation/")) return `href="${lien.slice("/documentation".length)}"`;
    if (lien === "/apprendre" || lien.startsWith("/apprendre/") || lien.startsWith("/apprendre#") || lien.startsWith("/apprendre?")) return `href="${lien}"`;
    return `href="https://${principal}${lien}"`;
  });
}

/** Relais /v1 depuis docs.<principal> : seules les routes publiques de la documentation (avis, signalements) passent,
 *  annoncées au central sous le domaine principal (qui refuserait docs.<principal> en 421). Tout le reste : 404. */
export function v1AutoriseSurDocs(chemin: string[]): boolean {
  return chemin.length === 3 && chemin[0] === "public" && chemin[1] === "documentation" && (chemin[2] === "avis" || chemin[2] === "signalement");
}
