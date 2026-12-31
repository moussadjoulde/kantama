// llms-full.txt : le texte de toutes les pages du site, de la documentation et du parcours « Apprendre », en Markdown,
// dans un seul fichier, pour les assistants IA qui répondent à partir de sources (texte tiré du HTML affiché, lib/seo.ts).
import { headers } from "next/headers";
import { canonique, originesPour, pagesApprendre, pagesDocumentation, pagesPrincipales, texte } from "@/lib/seo";

export async function GET() {
  const o = originesPour(((await headers()).get("host") ?? "localhost:3000").toLowerCase());
  const pages = [...(await pagesPrincipales()), ...pagesDocumentation(), ...pagesApprendre()].filter((e) => e.corps);
  const blocs = pages.map((e) => {
    const t = texte(e.corps ?? "");
    const titre = e.titre.replace(/ · Kantama$/, "");
    return `# ${titre}\n\nSource : ${canonique(e.chemin, o)}\n\n> ${e.description}\n\n${t.replace(/^# .*\n+/, "")}`;
  });
  const corps = `# Kantama — texte complet du site et de la documentation\n\n${blocs.join("\n\n---\n\n")}\n`;
  return new Response(corps, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
