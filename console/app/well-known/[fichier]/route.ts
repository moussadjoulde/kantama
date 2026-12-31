// /.well-known/security.txt (contact de divulgation, RFC 9116), apple-app-site-association et assetlinks.json
// (réécrits ici par next.config.ts). Les deux derniers :
// ce qui autorise l'app mobile Kantama à utiliser les passkeys du domaine de la console. Contenu construit à
// partir des variables d'environnement, lues à l'exécution (lib/wellknown.ts) ; non réglé : 404.

import { aasa, assetlinks } from "@/lib/wellknown";

export const dynamic = "force-dynamic";

export async function GET(_: Request, { params }: { params: Promise<{ fichier: string }> }) {
  const { fichier } = await params;
  // RFC 9116 : contact de divulgation, en texte. « Expires » à moins d'un an, à repousser à chaque version.
  if (fichier === "security.txt") {
    const corps = [
      "Contact: mailto:securite@kantama.app",
      "Expires: 2027-11-12T00:00:00.000Z",
      "Preferred-Languages: fr, en",
      "Canonical: https://kantama.app/.well-known/security.txt",
      "Policy: https://kantama.app/securite#divulgation",
      "",
    ].join("\n");
    return new Response(corps, { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } });
  }
  const contenu = fichier === "apple-app-site-association" ? aasa(process.env) : fichier === "assetlinks.json" ? assetlinks(process.env) : null;
  if (!contenu) return new Response("Introuvable.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  // Servi tel quel, sans redirection, en JSON (exigé par Apple et Google).
  return new Response(JSON.stringify(contenu), { status: 200, headers: { "content-type": "application/json", "cache-control": "public, max-age=3600" } });
}
