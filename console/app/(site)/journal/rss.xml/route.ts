// Flux RSS du journal des versions : les entrées de docs/ecrans/site/journal.py (recopiées par outils/site.py),
// les mêmes que la page /journal, rien de plus.
import { DESCRIPTION, RSS } from "../../_genere/journal";

const echapper = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function GET(req: Request) {
  const site = new URL(req.url).origin;
  const items = RSS.map(
    (e) =>
      `<item><title>${echapper(e.titre)}</title><link>${site}/journal#${encodeURIComponent(e.id)}</link>` +
      `<guid isPermaLink="false">kantama-journal-${echapper(e.id)}</guid><pubDate>${new Date(`${e.date}T00:00:00Z`).toUTCString()}</pubDate>` +
      `<category>${echapper(e.etiquette)}</category><description><![CDATA[${e.html}]]></description></item>`,
  ).join("");
  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>Journal des versions · Kantama</title>` +
    `<link>${site}/journal</link><description>${echapper(DESCRIPTION)}</description><language>fr</language>${items}</channel></rss>\n`;
  return new Response(xml, { headers: { "Content-Type": "application/rss+xml; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
