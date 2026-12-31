// Relais /mcp → serveur MCP du central (Streamable HTTP), comme app/v1/[...chemin]/route.ts pour /v1. Sans lui, le
// domaine public (tunnel → console) répondait 404 sur /mcp : les clients MCP (Claude Code, pont stdio) ne joignaient
// jamais le central. Le jeton kmcp_… passe dans Authorization ; la session et la version du protocole dans leurs
// en-têtes, dans les deux sens ; le corps de réponse (JSON ou flux SSE) est rendu tel quel.

import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

const CENTRAL = (process.env.KANTAMA_CENTRAL ?? "http://127.0.0.1:8180").replace(/\/$/, "");

const ENTETES_TRANSMIS = ["accept", "content-type", "authorization", "last-event-id", "user-agent", "mcp-session-id", "mcp-protocol-version"];
const ENTETES_RENDUS = ["content-type", "cache-control", "mcp-session-id", "mcp-protocol-version", "www-authenticate", "x-accel-buffering"];

async function relayer(req: NextRequest) {
  const entetes = new Headers();
  for (const h of ENTETES_TRANSMIS) {
    const v = req.headers.get(h);
    if (v) entetes.set(h, v);
  }
  const ip = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for");
  if (ip) entetes.set("x-forwarded-for", ip);
  // Hôte demandé, posé ici et jamais repris du client (même règle que le relais /v1 : 421 hors hôtes connus).
  entetes.set("x-kantama-hote", (req.headers.get("host") ?? req.nextUrl.host).toLowerCase());
  let r: Response;
  try {
    r = await fetch(`${CENTRAL}/mcp${req.nextUrl.search}`, {
      method: req.method,
      headers: entetes,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
      redirect: "manual",
      cache: "no-store",
      signal: req.signal,
    });
  } catch {
    return Response.json({ detail: "Serveur central injoignable." }, { status: 502 });
  }
  const sortie = new Headers();
  for (const h of ENTETES_RENDUS) {
    const v = r.headers.get(h);
    if (v) sortie.set(h, v);
  }
  const sansCorps = r.status === 204 || r.status === 304 || req.method === "HEAD";
  return new Response(sansCorps ? null : r.body, { status: r.status, headers: sortie });
}

export { relayer as GET, relayer as POST, relayer as DELETE };
