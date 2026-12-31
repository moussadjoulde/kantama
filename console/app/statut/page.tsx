// État du service de Kantama (docs/ecrans/site/statut.py), page du site public. La route d'un espace,
// /statut/[espace] (D27), reste à part et inchangée.

import { connection } from "next/server";
import { metaSite, PageSite, viewportSite } from "@/app/(site)/_site/PageSite";
import { etatService } from "@/app/(site)/_site/etat";
import * as page from "@/app/(site)/_genere/statut";
import { StatutService } from "./StatutService";

export function generateMetadata() {
  return metaSite(page, "/statut");
}
export const viewport = viewportSite;

export default async function Statut() {
  await connection();
  const etat = await etatService();
  return (
    <PageSite page={page} cle="statut" chemin="/statut">
      <StatutService central={etat.central} verifieLe={etat.verifie_le} renduLe={Math.floor(Date.now() / 1000)} />
    </PageSite>
  );
}
