// Un chapitre du parcours « Apprendre Kantama » (docs/ecrans/site/apprendre.py), recopié par outils/site.py.
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { metaSite, PageSite, viewportSite } from "../../_site/PageSite";
import * as cours from "../../_genere/apprendre";

type Params = { params: Promise<{ chapitre: string }> };
type Cle = keyof typeof cours.PAGES;

function lire(chapitre: string) {
  return Object.hasOwn(cours.PAGES, chapitre) ? cours.PAGES[chapitre as Cle] : null;
}

export const viewport = viewportSite;

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { chapitre } = await params;
  const p = lire(chapitre);
  return p ? metaSite(p, `/apprendre/${chapitre}`) : {};
}

export default async function Page({ params }: Params) {
  const { chapitre } = await params;
  const p = lire(chapitre);
  if (!p) notFound();
  return <PageSite page={{ ...cours, TITRE: p.TITRE, DESCRIPTION: p.DESCRIPTION, CORPS: p.CORPS }} cle="apprendre" chemin={`/apprendre/${chapitre}`} />;
}
