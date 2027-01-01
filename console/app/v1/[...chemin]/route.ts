// Relais /v1/* → serveur central, lu À L'EXÉCUTION (KANTAMA_CENTRAL), contrairement aux « rewrites »
// de Next qui sont figées au build. Même origine pour le navigateur : cookie SameSite=Strict et origine
// WebAuthn = celle de la console. Le corps est transmis en flux (Server-Sent Events compris).

import type { NextRequest } from "next/server";
import { principalDeDocs, v1AutoriseSurDocs } from "@/lib/docs-hote";

export const dynamic = "force-dynamic";

const CENTRAL = (process.env.KANTAMA_CENTRAL ?? "http://127.0.0.1:8180").replace(/\/$/, "");

/** Hôte demandé : l'en-tête Host (un proxy ou Cloudflare doit le conserver). */
function hoteDemande(req: NextRequest): string {
  return (req.headers.get("host") ?? req.nextUrl.host).toLowerCase();
}
// Facturation (§41) : les signatures des webhooks des prestataires (le corps est relayé octet pour octet).
// Enrôlement d'un agent distant : l'état se lit avec l'heure et la preuve signée de l'agent (vérifiées par le
// central) ; sans elles, un agent qui joint le central par le domaine public ne peut pas finir son enrôlement.
const ENTETES_TRANSMIS = [
  "accept",
  "content-type",
  "cookie",
  "authorization",
  "last-event-id",
  "user-agent",
  "stripe-signature",
  "x-webhook-signature",
  "x-kantama-agent-time",
  "x-kantama-agent-proof",
  // Erreurs au format Sentry (§13) envoyées par les applications au domaine public : clé et compression.
  "x-sentry-auth",
  "content-encoding",
];
// Lot D (§42) : « content-disposition » nomme le fichier de l'export de l'Activité.
const ENTETES_RENDUS = ["content-type", "cache-control", "set-cookie", "x-accel-buffering", "location", "content-security-policy", "content-disposition"];

async function relayer(req: NextRequest, { params }: { params: Promise<{ chemin: string[] }> }) {
  const { chemin } = await params;
  // docs.<principal> : seules les routes de la documentation (avis, signalements) ; tout autre /v1 n'existe pas ici.
  const docs = principalDeDocs(hoteDemande(req));
  if (docs && !v1AutoriseSurDocs(chemin)) return Response.json({ detail: "Not Found" }, { status: 404 });
  const cible = `${CENTRAL}/v1/${chemin.map(encodeURIComponent).join("/")}${req.nextUrl.search}`;
  const entetes = new Headers();
  for (const h of ENTETES_TRANSMIS) {
    const v = req.headers.get(h);
    if (v) entetes.set(h, v);
  }
  const ip = req.headers.get("x-forwarded-for");
  if (ip) entetes.set("x-forwarded-for", ip);
  // Back-office V3 : adresse du client posée par Cloudflare (le navigateur ne peut pas l'imposer), pour l'historique des
  // connexions et le blocage d'adresses ; à défaut, le central lit X-Forwarded-For.
  const cf = req.headers.get("cf-connecting-ip");
  if (cf) entetes.set("cf-connecting-ip", cf);
  // Lot E (§43) : l'hôte demandé par le navigateur (console principale ou domaine d'un client). Posé ICI, jamais
  // repris d'un en-tête X-Kantama-Hote envoyé par le navigateur (absent de ENTETES_TRANSMIS) : le central
  // n'accepte que ses hôtes principaux et les domaines vérifiés et activés (sinon 421).
  entetes.set("x-kantama-hote", docs ?? hoteDemande(req));
  let r: Response;
  try {
    r = await fetch(cible, {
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
    if (h === "set-cookie") r.headers.getSetCookie().forEach((c) => sortie.append("set-cookie", c));
    else {
      const v = r.headers.get(h);
      if (v) sortie.set(h, v);
    }
  }
  const sansCorps = r.status === 204 || r.status === 304 || req.method === "HEAD";
  return new Response(sansCorps ? null : r.body, { status: r.status, headers: sortie });
}

export { relayer as GET, relayer as POST, relayer as DELETE, relayer as PUT, relayer as PATCH };
