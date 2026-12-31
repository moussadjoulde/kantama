// /installer.sh : script d'installation de l'agent (lib/telechargements.ts), pour l'origine HTTPS de la console
// principale (proxy.ts ne le sert pas sur le domaine d'un client).

import { scriptInstallation } from "@/lib/telechargements";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const hote = (req.headers.get("host") ?? new URL(req.url).host).toLowerCase();
  // Derrière le tunnel la requête arrive en http : l'adresse publique est toujours en https (localhost excepté, essais).
  const origine = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(hote) ? `http://${hote}` : `https://${hote}`;
  return new Response(scriptInstallation(origine), {
    headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "public, max-age=300", "x-content-type-options": "nosniff" },
  });
}
