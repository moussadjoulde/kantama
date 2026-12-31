// /telecharger/<version>/<fichier> : l'agent publié par production/publier-agent.sh (dossier monté en lecture seule,
// KANTAMA_TELECHARGEMENTS). /telecharger/dernier/<fichier> → 302 vers la dernière version publiée ;
// /telecharger/dernier.json : version et empreintes. Seuls une version semver et un nom de la liste fermée sont
// acceptés (lib/telechargements.ts) : aucun chemin du client n'atteint le système de fichiers.

import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";

import { analyserChemin, lireDernier } from "@/lib/telechargements";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RACINE = process.env.KANTAMA_TELECHARGEMENTS ?? "/telechargements";

function introuvable(message = "Introuvable.") {
  return new Response(message, { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
}

async function dernier() {
  try {
    return lireDernier(await readFile(path.join(RACINE, "dernier.json"), "utf-8"));
  } catch {
    return null;
  }
}

export async function GET(req: Request, { params }: { params: Promise<{ chemin: string[] }> }) {
  const d = analyserChemin((await params).chemin);
  if (!d) return introuvable();
  if (d.type === "dernier.json") {
    const v = await dernier();
    if (!v) return introuvable("Aucune version publiée.");
    return Response.json(v, { headers: { "cache-control": "public, max-age=60" } });
  }
  if (d.type === "dernier") {
    const v = await dernier();
    if (!v) return introuvable("Aucune version publiée.");
    return new Response(null, { status: 302, headers: { location: new URL(`/telecharger/${v.version}/${d.fichier}`, req.url).pathname, "cache-control": "public, max-age=60" } });
  }
  const fichier = path.join(RACINE, d.version, d.fichier);
  let taille: number;
  try {
    const s = await stat(fichier);
    if (!s.isFile()) return introuvable();
    taille = s.size;
  } catch {
    return introuvable();
  }
  const texte = d.fichier === "SHA256SUMS";
  const corps = Readable.toWeb(createReadStream(fichier)) as ReadableStream<Uint8Array>;
  return new Response(corps, {
    headers: {
      "content-type": texte ? "text/plain; charset=utf-8" : "application/octet-stream",
      "content-length": String(taille),
      ...(texte ? {} : { "content-disposition": `attachment; filename="${d.fichier}"` }),
      // Une version publiée ne change jamais (publier-agent.sh refuse d'écraser).
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    },
  });
}

export async function HEAD(req: Request, ctx: { params: Promise<{ chemin: string[] }> }) {
  const r = await GET(req, ctx);
  return new Response(null, { status: r.status, headers: r.headers });
}
