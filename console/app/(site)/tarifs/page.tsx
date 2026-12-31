// Page du site public, recopiée de docs/ecrans/site/tarifs.py par outils/site.py.
import { metaSite, PageSite, viewportSite } from "../_site/PageSite";
import * as page from "../_genere/tarifs";

export function generateMetadata() {
  return metaSite(page, "/tarifs");
}
export const viewport = viewportSite;

export default function Page() {
  return <PageSite page={page} cle="tarifs" chemin="/tarifs" />;
}
