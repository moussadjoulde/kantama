// Une page de la documentation (docs/ecrans/site/documentation.py, une page par entrée du menu), recopiée par
// outils/site.py. « Démarrer en 10 minutes » reste à /documentation : /documentation/demarrer y renvoie.
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { metaSite, PageSite, viewportSite } from "../../_site/PageSite";
import * as doc from "../../_genere/documentation";

type Params = { params: Promise<{ page: string }> };
type CleDoc = keyof typeof doc.PAGES;

function lire(page: string) {
  return Object.hasOwn(doc.PAGES, page) ? doc.PAGES[page as CleDoc] : null;
}

export const viewport = viewportSite;

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { page } = await params;
  const p = lire(page);
  return p ? metaSite(p, `/documentation/${page}`) : {};
}

export default async function Page({ params }: Params) {
  const { page } = await params;
  if (page === "demarrer") redirect("/documentation");
  const p = lire(page);
  if (!p) notFound();
  return <PageSite page={{ ...doc, TITRE: p.TITRE, DESCRIPTION: p.DESCRIPTION, CORPS: p.CORPS }} cle="documentation" chemin={`/documentation/${page}`} />;
}
