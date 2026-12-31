// Accueil du parcours « Apprendre Kantama », recopié de docs/ecrans/site/apprendre.py par outils/site.py.
import { metaSite, PageSite, viewportSite } from "../_site/PageSite";
import * as page from "../_genere/apprendre";

export function generateMetadata() {
  return metaSite(page, "/apprendre");
}
export const viewport = viewportSite;

export default function Page() {
  return <PageSite page={page} cle="apprendre" chemin="/apprendre" />;
}
