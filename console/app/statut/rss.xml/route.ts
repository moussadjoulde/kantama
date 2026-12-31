// Flux RSS des incidents et maintenances du service Kantama (lien « Flux RSS » de /statut). Kantama ne tient pas
// encore de journal des incidents de son service (voir StatutService.tsx) : le flux est donc vide, mais valide,
// et se remplira le jour où des incidents seront publiés. Rien n'est inventé.

export function GET(req: Request) {
  const site = new URL(req.url).origin;
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>État du service · Kantama</title>` +
    `<link>${site}/statut</link><description>Incidents et maintenances du service Kantama. Aucun n'est publié pour l'instant.</description>` +
    `<language>fr</language></channel></rss>\n`;
  return new Response(xml, { headers: { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": "public, max-age=300" } });
}
