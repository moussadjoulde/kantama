// Page du site public, recopiée de docs/ecrans/site/legal.py par outils/site.py.
import { metaSite, PageSite, viewportSite } from "../_site/PageSite";
import * as page from "../_genere/legal";

export function generateMetadata() {
  return metaSite(page, "/legal");
}
export const viewport = viewportSite;

export default function Page() {
  return <PageSite page={page} cle="legal" chemin="/legal" />;
}
