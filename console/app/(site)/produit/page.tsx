// Page du site public, recopiée de docs/ecrans/site/produit.py par outils/site.py.
import { metaSite, PageSite, viewportSite } from "../_site/PageSite";
import * as page from "../_genere/produit";

export function generateMetadata() {
  return metaSite(page, "/produit");
}
export const viewport = viewportSite;

export default function Page() {
  return <PageSite page={page} cle="produit" chemin="/produit" />;
}
