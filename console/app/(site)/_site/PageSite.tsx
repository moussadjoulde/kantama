// Une page du site public (docs/ecrans/site, recopié par outils/site.py) : en-tête, corps, appel final,
// pied, dans l'ordre de base.assembler(). Les styles du site sont posés DANS la page (balise <style>) :
// ils redéfinissent des jetons de :root et ne doivent pas suivre le visiteur dans la console.
// Le site est sombre de bout en bout (sa maquette n'a qu'un thème) : « .clair » est retiré le temps
// de la visite, avant la première peinture, puis rendu en partant (ComportementSite).

import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { headers } from "next/headers";
import { liensPourDocs, principalDeDocs } from "@/lib/docs-hote";
import { CSS_SOCLE, MENUS, PIED, REPERE_ETAT } from "../_genere/commun";
import { ComportementSite, type PageAnimee } from "./ComportementSite";
import { etatService, pastilleEtat } from "./etat";
import { SCRIPT_SOMBRE } from "@/lib/theme-script";
import { donneesStructurees, jsonPourScript, metaPage, originesPour } from "@/lib/seo";
import "./site.css";

export type PageGeneree = { TITRE: string; DESCRIPTION: string; ACTIF: string; CONSOLE: boolean; CSS: string; CORPS?: string; APPEL?: string };

/** Titre et description de la maquette (« Produit · Kantama » : le gabarit de la racine ajoute « · Kantama »), plus
 *  indexation, adresse canonique et aperçus de lien (lib/seo.ts). `chemin` : le chemin de la page sur le site principal. */
export function metaSite(p: Pick<PageGeneree, "TITRE" | "DESCRIPTION">, chemin: string): Promise<Metadata> {
  return metaPage(p.TITRE, p.DESCRIPTION, chemin);
}

export const viewportSite: Viewport = { themeColor: "#000000", colorScheme: "dark", viewportFit: "cover" };

export async function PageSite({ page, cle, chemin, children }: { page: PageGeneree; cle: PageAnimee; chemin?: string; children?: React.ReactNode }) {
  await connection(); // l'état du service se lit à chaque visite, jamais au build
  const etat = await etatService();
  // Sur docs.<principal> (lib/docs-hote.ts) : liens de la documentation sans « /documentation », autres pages du site
  // vers le domaine principal ; aucun clic ne passe par une redirection.
  const hote = ((await headers()).get("host") ?? "").toLowerCase();
  const principal = principalDeDocs(hote);
  // Données structurées (schema.org) de la page : FAQ, offres, article de documentation (lib/seo.ts).
  const ld = chemin ? donneesStructurees(cle, chemin, page.TITRE, page.DESCRIPTION, originesPour(hote || "localhost:3000")) : null;
  const liens = (html: string) => (principal ? liensPourDocs(html, principal) : html);
  const nav = liens(MENUS[page.ACTIF as keyof typeof MENUS] ?? MENUS[""]);
  const pied = liens(PIED.replace(REPERE_ETAT, pastilleEtat(etat)));
  const corps = liens(page.CORPS ?? "");
  const appel = liens(page.APPEL ?? "");
  // Page dont la maquette ne chargeait pas la CSS des écrans (CONSOLE = False) : voir site.css.
  const classe = page.CONSOLE ? "lp" : "lp lp-seul";
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: SCRIPT_SOMBRE }} />
      <style dangerouslySetInnerHTML={{ __html: CSS_SOCLE + page.CSS }} />
      {ld ? <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonPourScript(ld) }} /> : null}
      {children ? (
        <div className={classe}>
          <div className="lp-bloc" dangerouslySetInnerHTML={{ __html: nav }} />
          {children}
          <div className="lp-bloc" dangerouslySetInnerHTML={{ __html: appel + pied }} />
        </div>
      ) : (
        <div className={classe} dangerouslySetInnerHTML={{ __html: nav + corps + appel + pied }} />
      )}
      <ComportementSite page={cle} />
    </>
  );
}
