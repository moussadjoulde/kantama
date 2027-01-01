// Référencement du site public : moteurs de recherche (SEO), moteurs de réponse (AEO) et assistants IA (GEO).
//
// - Le site (kantama.app) et la documentation (docs.kantama.app) sont indexables ; la console reste « noindex »
//   (app/layout.tsx) : ses pages sont celles des espaces des clients.
// - Chaque page a UNE adresse canonique, sur le bon hôte : la documentation et « Apprendre » sur docs.<principal>
//   (lib/docs-hote.ts), le reste sur le domaine principal, « /accueil » étant « / ».
// - Données structurées (JSON-LD) tirées des textes affichés, jamais inventées : FAQ de la page, prix des formules
//   de la page Tarifs (docs/ecrans/site, recopiés par outils/site.py).
// - robots.txt, sitemap.xml, llms.txt et llms-full.txt (app/*/route.ts) se construisent avec ces mêmes fonctions.

import type { Metadata } from "next";
import { headers } from "next/headers";
import { hotePublic, PREFIXE_DOCS, principalDeDocs } from "./docs-hote";
import * as accueil from "@/app/(site)/_genere/accueil";
import * as apprendre from "@/app/(site)/_genere/apprendre";
import * as documentation from "@/app/(site)/_genere/documentation";
import * as tarifs from "@/app/(site)/_genere/tarifs";

export const NOM = "Kantama";
export const SLOGAN = "Toute votre production. Rien sans votre signature.";

export type Origines = { principal: string; docs: string };

/** Adresses du site principal et de la documentation, d'après l'hôte de la requête (kantama.app ou docs.kantama.app). */
export function originesPour(hote: string): Origines {
  const h = hote.toLowerCase();
  const principal = principalDeDocs(h) ?? h;
  const schema = hotePublic(principal) ? "https" : "http";
  // En local (localhost:3000), pas de sous-domaine : la documentation reste sous /documentation.
  const docs = hotePublic(principal) ? `${schema}://${PREFIXE_DOCS}${principal}` : `${schema}://${principal}/documentation`;
  return { principal: `${schema}://${principal}`, docs };
}

export async function originesCourantes(): Promise<Origines> {
  return originesPour((await headers()).get("host") ?? "localhost:3000");
}

/** Sur l'hôte de la documentation ? */
export async function surDocs(): Promise<boolean> {
  return principalDeDocs(((await headers()).get("host") ?? "").toLowerCase()) !== null;
}

/** Adresse canonique d'un chemin du site (« /documentation/concepts » → https://docs.kantama.app/concepts). */
export function canonique(chemin: string, o: Origines): string {
  const docsLocale = o.docs.endsWith("/documentation");
  if (chemin === "/documentation" || chemin === "/documentation/demarrer") return docsLocale ? o.docs : `${o.docs}/`;
  if (chemin.startsWith("/documentation/")) return `${o.docs}${chemin.slice("/documentation".length)}`;
  if (chemin === "/apprendre" || chemin.startsWith("/apprendre/")) {
    // Le parcours garde son chemin sur docs.<principal> (lib/docs-hote.ts).
    return docsLocale ? `${o.principal}${chemin}` : `${o.docs}${chemin}`;
  }
  if (chemin === "/" || chemin === "/accueil") return `${o.principal}/`;
  return `${o.principal}${chemin}`;
}

/** Métadonnées d'une page du site : titre, description, indexation, adresse canonique, aperçus de lien. */
export async function metaPage(titreMaquette: string, description: string, chemin: string): Promise<Metadata> {
  const o = await originesCourantes();
  const url = canonique(chemin, o);
  const titre = titreMaquette.replace(/ · Kantama$/, "");
  // « Kantama — … » ou « … · Apprendre Kantama » : la marque y est déjà, le gabarit n'ajoute pas « · Kantama ».
  const complet = titre.includes(NOM);
  const titreAffiche = complet ? titre : `${titre} · ${NOM}`;
  const image = { url: `${o.principal}/apercu.png`, width: 1200, height: 630, alt: `${NOM} — ${SLOGAN}` };
  return {
    metadataBase: new URL(o.principal),
    title: complet ? { absolute: titre } : titre,
    description,
    robots: { index: true, follow: true, "max-snippet": -1, "max-image-preview": "large" },
    alternates: { canonical: url, types: { "application/rss+xml": `${o.principal}/journal/rss.xml` } },
    openGraph: { type: chemin === "/" ? "website" : "article", siteName: NOM, locale: "fr_FR", url, title: titreAffiche, description, images: [image] },
    twitter: { card: "summary_large_image", title: titreAffiche, description, images: [image.url] },
  };
}

// ── Données structurées (schema.org, JSON-LD) ─────────────────────────────
type Ld = Record<string, unknown>;

function organisation(o: Origines): Ld {
  return { "@type": "Organization", "@id": `${o.principal}/#organisation`, name: NOM, url: `${o.principal}/`, logo: `${o.principal}/icon.svg` };
}

function siteWeb(o: Origines): Ld {
  return { "@type": "WebSite", "@id": `${o.principal}/#site`, name: NOM, url: `${o.principal}/`, inLanguage: "fr", publisher: { "@id": `${o.principal}/#organisation` } };
}

/** Le logiciel et ses offres, aux prix affichés sur la page Tarifs (en euros, par membre). Entreprise (sur devis) : sans prix. */
function logiciel(o: Origines): Ld {
  const offres = tarifs.FORMULES.filter((f) => typeof f.mois === "number").map((f) => ({
    "@type": "Offer",
    name: f.nom,
    description: f.description,
    price: String(f.mois),
    priceCurrency: "EUR",
    url: `${o.principal}/tarifs`,
    ...(f.mois
      ? { priceSpecification: { "@type": "UnitPriceSpecification", price: String(f.mois), priceCurrency: "EUR", unitText: "membre / mois", billingDuration: "P1M" } }
      : {}),
  }));
  return {
    "@type": "SoftwareApplication",
    "@id": `${o.principal}/#logiciel`,
    name: NOM,
    applicationCategory: "DeveloperApplication",
    applicationSubCategory: "Console de production et de déploiement",
    operatingSystem: "Linux (agent), Web, iOS, Android",
    description: accueil.DESCRIPTION,
    url: `${o.principal}/`,
    inLanguage: "fr",
    publisher: { "@id": `${o.principal}/#organisation` },
    offers: offres,
  };
}

function faq(questions: { q: string; r: string }[], url: string): Ld {
  return {
    "@type": "FAQPage",
    "@id": `${url}#faq`,
    mainEntity: questions.map((x) => ({ "@type": "Question", name: x.q, acceptedAnswer: { "@type": "Answer", text: x.r } })),
  };
}

function article(titre: string, description: string, url: string, rubrique: { nom: string; url: string }, o: Origines): Ld[] {
  const t = titre.replace(/ · Kantama$/, "");
  const nom = t.split(" · ")[0];
  return [
    {
      "@type": "TechArticle",
      "@id": `${url}#article`,
      headline: nom,
      description,
      url,
      inLanguage: "fr",
      isPartOf: { "@id": `${o.principal}/#site` },
      publisher: { "@id": `${o.principal}/#organisation` },
      about: { "@id": `${o.principal}/#logiciel` },
    },
    {
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: NOM, item: `${o.principal}/` },
        { "@type": "ListItem", position: 2, name: rubrique.nom, item: rubrique.url },
        ...(url !== rubrique.url ? [{ "@type": "ListItem", position: 3, name: nom, item: url }] : []),
      ],
    },
  ];
}

/** Graphe JSON-LD d'une page du site (null : rien à déclarer). */
export function donneesStructurees(cle: string, chemin: string, titre: string, description: string, o: Origines): Ld | null {
  const url = canonique(chemin, o);
  const commun = [organisation(o), siteWeb(o)];
  let propres: Ld[] = [];
  if (cle === "accueil") propres = [logiciel(o), faq(accueil.FAQ, url)];
  else if (cle === "tarifs") propres = [logiciel(o), faq(tarifs.FAQ, url)];
  else if (cle === "documentation") propres = article(titre, description, url, { nom: "Documentation", url: canonique("/documentation", o) }, o);
  else if (cle === "apprendre") propres = article(titre, description, url, { nom: "Apprendre Kantama", url: canonique("/apprendre", o) }, o);
  else if (cle === "produit" || cle === "securite") propres = [logiciel(o)];
  return { "@context": "https://schema.org", "@graph": [...commun, ...propres] };
}

/** JSON sûr dans une balise <script> (aucun « </script> » possible). */
export function jsonPourScript(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

// ── Inventaire des pages (sitemap.xml, llms.txt) ───────────────────────────
export type Entree = { chemin: string; titre: string; description: string; corps?: string };

/** Pages du site principal, dans l'ordre de lecture. */
export async function pagesPrincipales(): Promise<Entree[]> {
  const [produit, securite, journal, legal] = await Promise.all([
    import("@/app/(site)/_genere/produit"),
    import("@/app/(site)/_genere/securite"),
    import("@/app/(site)/_genere/journal"),
    import("@/app/(site)/_genere/legal"),
  ]);
  return [
    { chemin: "/", titre: accueil.TITRE, description: accueil.DESCRIPTION, corps: accueil.CORPS },
    { chemin: "/produit", titre: produit.TITRE, description: produit.DESCRIPTION, corps: produit.CORPS },
    { chemin: "/tarifs", titre: tarifs.TITRE, description: tarifs.DESCRIPTION, corps: tarifs.CORPS },
    { chemin: "/securite", titre: securite.TITRE, description: securite.DESCRIPTION, corps: securite.CORPS },
    { chemin: "/journal", titre: journal.TITRE, description: journal.DESCRIPTION },
    { chemin: "/statut", titre: "Statut du service · Kantama", description: "État en direct du service Kantama et historique des incidents." },
    { chemin: "/legal", titre: legal.TITRE, description: legal.DESCRIPTION },
  ];
}

/** Pages de la documentation (« Démarrer en 10 minutes » d'abord), puis du parcours « Apprendre ». */
export function pagesDocumentation(): Entree[] {
  return [
    { chemin: "/documentation", titre: documentation.TITRE, description: documentation.DESCRIPTION, corps: documentation.CORPS },
    ...Object.entries(documentation.PAGES)
      .filter(([cle]) => cle !== "demarrer")
      .map(([cle, p]) => ({ chemin: `/documentation/${cle}`, titre: p.TITRE, description: p.DESCRIPTION, corps: p.CORPS })),
  ];
}

export function pagesApprendre(): Entree[] {
  return [
    { chemin: "/apprendre", titre: apprendre.TITRE, description: apprendre.DESCRIPTION, corps: apprendre.CORPS },
    ...Object.entries(apprendre.PAGES).map(([cle, p]) => ({ chemin: `/apprendre/${cle}`, titre: p.TITRE, description: p.DESCRIPTION, corps: p.CORPS })),
  ];
}

// ── Texte brut d'une page (llms-full.txt) ─────────────────────────────────
const ENTITES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", laquo: "«", raquo: "»", hellip: "…", mdash: "—", ndash: "–" };

function decoder(t: string): string {
  return t.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITES[e.toLowerCase()] ?? m;
  });
}

/** Le contenu d'une page en Markdown simple : l'article seul (sans menu, fil d'Ariane, avis ni pagination). */
export function texte(html: string): string {
  let h = html;
  const debut = h.indexOf('<article class="dc-a"');
  if (debut >= 0) {
    h = h.slice(debut);
    const fins = ['<div class="dc-aide"', '<div class="dc-fb"', '<div class="dc-ps"', "</article>"].map((m) => h.indexOf(m)).filter((i) => i > 0);
    if (fins.length) h = h.slice(0, Math.min(...fins));
  }
  h = h
    .replace(/<svg[\s\S]*?<\/svg>/g, "")
    .replace(/<(script|style|button|nav|form)[\s\S]*?<\/\1>/g, "")
    .replace(/<div class="dc-meta">[\s\S]*?<\/div>/g, "")
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/g, (_, c: string) => `\n\n\`\`\`\n${c.replace(/<[^>]+>/g, "")}\n\`\`\`\n\n`)
    .replace(/<h1[^>]*>/g, "\n\n# ").replace(/<h2[^>]*>/g, "\n\n## ").replace(/<h3[^>]*>/g, "\n\n### ").replace(/<h4[^>]*>/g, "\n\n#### ")
    .replace(/<\/h[1-4]>/g, "\n\n")
    .replace(/<li[^>]*>/g, "\n- ")
    .replace(/<(tr)[^>]*>/g, "\n").replace(/<\/(td|th)>/g, " | ")
    .replace(/<code[^>]*>/g, "`").replace(/<\/code>/g, "`")
    .replace(/<summary[^>]*>/g, "\n\n**").replace(/<\/summary>/g, "**\n")
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<\/(p|div|section|article|ul|ol|table|details|aside|header|footer|blockquote)>/g, "\n\n")
    .replace(/<[^>]+>/g, "");
  return decoder(h)
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
