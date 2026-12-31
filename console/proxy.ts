// « / » : un visiteur SANS session voit l'accueil du site public (app/(site)/accueil) ; un membre
// connecté (cookie de session du central présent) voit la vue d'ensemble de la console, comme avant.
// Simple présence du cookie (HttpOnly, posé par le central via le relais /v1) : s'il a expiré, la
// console renvoie à /connexion comme pour toute autre page. Décision provisoire.
//
// Lot E (domaine personnalisé, docs/protocole-central-agent.md §43) : chaque page demande d'abord au central
// ce que sert l'hôte demandé (GET /v1/hote, réponse gardée 15 s). Hôte inconnu (ni la console principale, ni
// le domaine vérifié et activé d'un espace) → 421, aucune page rendue : pas d'injection d'en-tête Host. Sur le
// domaine d'un client, le site public de Kantama n'est pas servi : « / » et ses pages mènent à la connexion.

import { type NextRequest, NextResponse } from "next/server";
import { aiguillerDocs, hotePublic, principalDeDocs, versDocs } from "./lib/docs-hote";

const COOKIE_SESSION = "kantama_session"; // serveur/kantama_central/auth.py
const CENTRAL = (process.env.KANTAMA_CENTRAL ?? "http://127.0.0.1:8180").replace(/\/$/, "");
// Pages du site public (et création d'un espace) : sur le domaine d'un client, elles mènent à la connexion.
const SITE = /^\/(?:accueil|tarifs|produit|securite|documentation|apprendre|journal|legal|inscription)(?:\/|$)|^\/statut\/?$/;

type Hote = { principal: boolean } | null; // null : hôte inconnu
const cache = new Map<string, { t: number; v: Hote }>();

async function lireHote(hote: string): Promise<Hote | "injoignable"> {
  const vu = cache.get(hote);
  if (vu && Date.now() - vu.t < 15_000) return vu.v;
  try {
    const r = await fetch(`${CENTRAL}/v1/hote`, { headers: { "x-kantama-hote": hote }, cache: "no-store", signal: AbortSignal.timeout(3000) });
    if (r.status !== 421 && !r.ok) return "injoignable";
    const v: Hote = r.status === 421 ? null : { principal: Boolean(((await r.json()) as { principal?: boolean }).principal) };
    // Seul un hôte connu est gardé : un domaine qu'on vient d'activer est servi tout de suite.
    if (v) {
      if (cache.size > 500) cache.clear();
      cache.set(hote, { t: Date.now(), v });
    }
    return v;
  } catch {
    // Central injoignable : la page se rend (elle dit elle-même que le central ne répond pas) ; toute donnée
    // passe par /v1, que le central refuse (421) pour un hôte inconnu.
    return "injoignable";
  }
}

const PAGE_421 = `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Adresse inconnue</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#08090A;color:#EDEEF0;font:15px/1.6 system-ui,sans-serif">
<main style="max-width:440px;padding:24px"><h1 style="font-size:20px;margin:0 0 8px">Adresse inconnue</h1>
<p style="color:#8A8F98;margin:0">Cette adresse n'est reliée à aucun espace Kantama, ou son domaine n'est pas encore vérifié et activé.</p></main></body></html>`;

export async function proxy(req: NextRequest) {
  const hote = (req.headers.get("host") ?? req.nextUrl.host).toLowerCase();
  const chemin = req.nextUrl.pathname;
  const etat = await lireHote(hote);
  if (etat === null && hote.startsWith("www.")) {
    // « www.kantama.app » → « kantama.app » (308, chemin et paramètres gardés), seulement si l'hôte sans « www. »
    // est la console principale : jamais de redirection vers un domaine que le central ne connaît pas.
    const nu = hote.slice(4);
    const cible = await lireHote(nu);
    if (cible && cible !== "injoignable" && cible.principal) {
      return NextResponse.redirect(`https://${nu}${chemin}${req.nextUrl.search}`, 308);
    }
  }
  if (etat === null) {
    // docs.<principal> : la documentation sur son sous-domaine (lib/docs-hote.ts), seulement pour la console principale.
    const principal = principalDeDocs(hote);
    const cible = principal ? await lireHote(principal) : null;
    if (principal && cible && cible !== "injoignable" && cible.principal) {
      const a = aiguillerDocs(chemin, req.nextUrl.search, hote, principal);
      if (a.type === "reecrire") return NextResponse.rewrite(new URL(a.chemin + req.nextUrl.search, req.url));
      if (a.type === "rediriger") return NextResponse.redirect(a.url, 308);
      return NextResponse.next();
    }
  }
  if (etat === null) return new NextResponse(PAGE_421, { status: 421, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  const sansSession = !req.cookies.has(COOKIE_SESSION);
  if (etat !== "injoignable" && !etat.principal) {
    // Domaine d'un client : ni les fichiers de l'app mobile (elle garde le domaine principal), ni le site public.
    // Ni la distribution de l'agent : un binaire ne doit venir que du domaine de Kantama, jamais d'une adresse qu'un
    // client contrôle (ni d'un ancien domaine principal en transition), pour que « où télécharger » reste sans ambiguïté.
    if (chemin.startsWith("/.well-known/") || chemin.startsWith("/telecharger/") || chemin === "/installer.sh")
      return new NextResponse("Introuvable.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    // Référencement (lib/seo.ts) : le domaine d'un client ne présente pas Kantama aux moteurs ni aux assistants IA.
    if (chemin === "/robots.txt")
      return new NextResponse("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
    if (["/sitemap.xml", "/llms.txt", "/llms-full.txt", "/apercu.png"].includes(chemin))
      return new NextResponse("Introuvable.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    if (SITE.test(chemin) || (chemin === "/" && sansSession)) {
      const u = req.nextUrl.clone();
      u.pathname = "/connexion";
      u.search = "";
      return NextResponse.redirect(u);
    }
    return NextResponse.next();
  }
  // La documentation vit sur docs.<principal> : « /documentation… » y renvoie (hôte public seulement, pas en local).
  if (etat !== "injoignable" && hotePublic(hote)) {
    const docs = versDocs(chemin, req.nextUrl.search, hote);
    if (docs) return NextResponse.redirect(docs, 308);
  }
  if (chemin === "/" && sansSession) return NextResponse.rewrite(new URL("/accueil", req.url));
  return NextResponse.next();
}

export const config = { matcher: ["/((?!_next/|v1/|favicon\\.ico).*)"] };
