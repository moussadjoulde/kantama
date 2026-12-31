// Essais de lib/politique.ts (lot I) : mêmes cas que l'agent (internal/politique) — veille de week-end, jour lu dans
// le fuseau et pas en UTC, heure d'été —, résumé identique aux refus de l'agent, pièce jointe vérifiée.
//   pnpm test

import assert from "node:assert/strict";
import { test } from "node:test";
import { apercu, dansPlages, empreintePiece, resumePlages, verifierPiece, type DocumentPolitique, type Plage } from "./politique.ts";
import { versB64 } from "./b64.ts";

const semaine: Plage[] = [
  { env: "production", days: ["mon", "tue", "wed", "thu"], from: "09:00", to: "18:00" },
  { env: "production", days: ["fri"], from: "09:00", to: "16:00" },
];
const a = (iso: string) => Date.parse(iso) / 1000;

test("veille de week-end, à Conakry (UTC+0)", () => {
  assert.ok(dansPlages(semaine, a("2026-11-20T15:59:00Z"), "Africa/Conakry"));
  assert.ok(!dansPlages(semaine, a("2026-11-20T16:00:00Z"), "Africa/Conakry"));
  assert.ok(!dansPlages(semaine, a("2026-11-21T10:00:00Z"), "Africa/Conakry"));
  assert.equal(resumePlages(semaine), "lun–jeu 09:00–18:00 ; ven 09:00–16:00");
});

test("le jour est celui du fuseau, pas d'UTC ; heure d'été", () => {
  const soir: Plage[] = [{ env: "production", days: ["mon", "tue", "wed", "thu"], from: "20:00", to: "23:00" }];
  assert.ok(dansPlages(soir, a("2026-11-20T02:00:00Z"), "America/New_York")); // jeudi 21:00 à New York
  assert.ok(!dansPlages(soir, a("2026-11-20T02:00:00Z"), "UTC"));
  const dimanche: Plage[] = [{ env: "production", days: ["sun"], from: "09:00", to: "10:00" }];
  assert.ok(dansPlages(dimanche, a("2026-03-29T07:30:00Z"), "Europe/Paris")); // 09:30, heure d'été
});

test("aperçu : gel, plage, sans plage", () => {
  const doc: DocumentPolitique = { version: 1, timezone: "Africa/Conakry", windows: semaine, rules: [] };
  const t = a("2026-11-20T10:00:00Z");
  assert.equal(apercu(doc, [{ env: "production", until: t + 60, reason: "Tabaski" }], "production", t).permis, false);
  assert.equal(apercu(doc, [], "production", t).permis, true);
  assert.equal(apercu(doc, [], "production", t + 7 * 3600).permis, false);
  assert.equal(apercu(doc, [], "preproduction", t + 7 * 3600).permis, true);
});

test("pièce jointe : empreinte recalculée, substitution refusée", async () => {
  const octets = new TextEncoder().encode(JSON.stringify({ version: 1, timezone: "UTC", windows: [], rules: [] }));
  const b = versB64(octets);
  const h = await empreintePiece(b);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal((await verifierPiece(b, h)).erreur, null);
  assert.match((await verifierPiece(b, "0".repeat(64))).erreur ?? "", /empreinte différente/);
});
