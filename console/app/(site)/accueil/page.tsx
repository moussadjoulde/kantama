// Accueil du site public, recopié de docs/ecrans/site/accueil.py par outils/site.py. Servi à « / » pour un
// visiteur sans session (proxy.ts) ; un membre connecté y voit la vue d'ensemble de la console.
import { metaSite, PageSite, viewportSite } from "../_site/PageSite";
import * as page from "../_genere/accueil";

export function generateMetadata() {
  return metaSite(page, "/");
}
export const viewport = viewportSite;

export default function Page() {
  return <PageSite page={page} cle="accueil" chemin="/" />;
}
