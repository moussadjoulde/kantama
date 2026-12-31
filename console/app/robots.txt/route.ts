// robots.txt du site public (lib/seo.ts) : tout le site et la documentation s'explorent, moteurs et assistants IA
// compris ; la console reste hors index par sa balise « noindex » (app/layout.tsx), pas par une interdiction ici
// (une page interdite d'exploration peut quand même être indexée sans son contenu).
// Sur le domaine d'un client, proxy.ts répond à la place : rien à explorer.
import { headers } from "next/headers";
import { originesPour } from "@/lib/seo";
import { principalDeDocs } from "@/lib/docs-hote";

export async function GET() {
  const hote = ((await headers()).get("host") ?? "localhost:3000").toLowerCase();
  const o = originesPour(hote);
  const ici = principalDeDocs(hote) ? o.docs.replace(/\/documentation$/, "") : o.principal;
  const corps = [
    "# Kantama : le site public et la documentation sont ouverts aux moteurs de recherche et aux assistants IA.",
    "# Résumé pour les assistants : " + `${ici}/llms.txt` + " (texte complet : " + `${ici}/llms-full.txt` + ").",
    "User-agent: *",
    "Content-Signal: search=yes, ai-input=yes",
    "Allow: /",
    "Disallow: /v1/",
    "Disallow: /telecharger/",
    "",
    `Sitemap: ${ici}/sitemap.xml`,
    "",
  ].join("\n");
  return new Response(corps, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
