// Page du site public, recopiée de docs/ecrans/site/journal.py par outils/site.py.
import { metaSite, PageSite, viewportSite } from "../_site/PageSite";
import * as page from "../_genere/journal";

export function generateMetadata() {
  return metaSite(page, "/journal");
}
export const viewport = viewportSite;

export default function Page() {
  return <PageSite page={page} cle="journal" chemin="/journal" />;
}
