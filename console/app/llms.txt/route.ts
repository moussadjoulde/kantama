// llms.txt (https://llmstxt.org) : ce qu'un assistant IA doit savoir de Kantama, et où lire la suite. Même contenu sur
// le domaine principal et sur docs.<principal> ; les textes sont ceux du site (docs/ecrans/site), rien d'inventé.
import { headers } from "next/headers";
import * as accueil from "@/app/(site)/_genere/accueil";
import * as tarifs from "@/app/(site)/_genere/tarifs";
import { canonique, originesPour, pagesApprendre, pagesDocumentation, pagesPrincipales, SLOGAN, type Entree } from "@/lib/seo";

const nom = (t: string) => t.replace(/ · Kantama$/, "").replace(/ · Documentation$/, "").replace(/ · Apprendre Kantama$/, "");

export async function GET() {
  const o = originesPour(((await headers()).get("host") ?? "localhost:3000").toLowerCase());
  const lien = (e: Entree) => `- [${nom(e.titre)}](${canonique(e.chemin, o)}): ${e.description}`;
  const prix = tarifs.FORMULES.map((f) =>
    `- ${f.nom} : ${typeof f.mois === "number" ? (f.mois ? `${f.mois} € par membre et par mois (${f.an} € par an)` : "gratuit") : "sur devis"} — ${f.description} ${f.inclus.join(", ")}.`,
  );
  const docsRacine = canonique("/documentation", o).replace(/\/$/, "");
  const corps = [
    "# Kantama",
    "",
    `> ${accueil.DESCRIPTION}`,
    "",
    `${SLOGAN} Kantama est une console de production pour développeurs et petites équipes : un agent installé sur chaque`,
    "serveur (connexion sortante uniquement) exécute les actions déclarées dans kantama.yaml — déploiements, redémarrages,",
    "sauvegardes testées, interrupteurs — et seulement après signature par passkey (WebAuthn) sur les appareils des membres.",
    "Le serveur central transporte les ordres sans pouvoir signer à leur place ni lire les secrets. Interface en français.",
    "",
    "## Formules",
    "",
    ...prix,
    "",
    "## Questions fréquentes",
    "",
    ...[...accueil.FAQ, ...tarifs.FAQ].map((x) => `- **${x.q}** ${x.r}`),
    "",
    "## Site",
    "",
    ...(await pagesPrincipales()).map(lien),
    "",
    "## Documentation",
    "",
    ...pagesDocumentation().map(lien),
    "",
    "## Apprendre Kantama (parcours guidé)",
    "",
    ...pagesApprendre().map(lien),
    "",
    "## Optional",
    "",
    `- [Texte complet de la documentation](${o.principal}/llms-full.txt): toutes les pages ci-dessus en Markdown, en un seul fichier.`,
    `- [Journal des versions (RSS)](${o.principal}/journal/rss.xml): les nouveautés, version par version.`,
    `- [Accueil de la documentation](${docsRacine}): point d'entrée humain.`,
    "",
  ].join("\n");
  return new Response(corps, { headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
