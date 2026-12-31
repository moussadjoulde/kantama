// Plan du site (sitemap.xml), un par hôte : les pages du site sur le domaine principal, la documentation et le
// parcours « Apprendre » sur docs.<principal> (en local, tout sur le même hôte). Adresses canoniques de lib/seo.ts.
import { headers } from "next/headers";
import { principalDeDocs } from "@/lib/docs-hote";
import { canonique, originesPour, pagesApprendre, pagesDocumentation, pagesPrincipales } from "@/lib/seo";

const echapper = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function GET() {
  const hote = ((await headers()).get("host") ?? "localhost:3000").toLowerCase();
  const o = originesPour(hote);
  const local = o.docs.endsWith("/documentation");
  const surDocs = principalDeDocs(hote) !== null;
  const entrees = [
    ...(surDocs ? [] : await pagesPrincipales()),
    ...(surDocs || local ? [...pagesDocumentation(), ...pagesApprendre()] : []),
  ];
  const urls = entrees
    .map((e) => {
      const priorite = e.chemin === "/" ? "1.0" : ["/produit", "/tarifs", "/securite", "/documentation"].includes(e.chemin) ? "0.8" : "0.6";
      return `<url><loc>${echapper(canonique(e.chemin, o))}</loc><priority>${priorite}</priority></url>`;
    })
    .join("\n");
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return new Response(xml, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
