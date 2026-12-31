// Page du site public, recopiée de docs/ecrans/site/documentation.py par outils/site.py.
import { metaSite, PageSite, viewportSite } from "../_site/PageSite";
import * as page from "../_genere/documentation";

export function generateMetadata() {
  return metaSite(page, "/documentation");
}
export const viewport = viewportSite;

export default function Page() {
  return <PageSite page={page} cle="documentation" chemin="/documentation" />;
}
