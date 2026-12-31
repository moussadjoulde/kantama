// Page du site public, recopiée de docs/ecrans/site/securite.py par outils/site.py.
import { metaSite, PageSite, viewportSite } from "../_site/PageSite";
import * as page from "../_genere/securite";

export function generateMetadata() {
  return metaSite(page, "/securite");
}
export const viewport = viewportSite;

export default function Page() {
  return <PageSite page={page} cle="securite" chemin="/securite" />;
}
