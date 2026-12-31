// Essais de lib/ordre.ts contre les vecteurs partagés avec l'agent et le central (lot G : ordres en différé,
// spec/vecteurs/ordre-differe-v1.json) : la console recalcule le défi et lit la validité signée.
//   pnpm test

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decoderOrdre, defiOrdre, differable, dureeValidite, rebours, validiteOrdre } from "./ordre.ts";
import { versB64 } from "./b64.ts";

const V = JSON.parse(readFileSync(new URL("../../spec/vecteurs/ordre-differe-v1.json", import.meta.url), "utf-8"));

test("défi recalculé et validité lue dans les octets signés", async () => {
  for (const c of V.cas) {
    assert.equal(versB64(await defiOrdre(c.octets)), c.defi, c.nom);
    const o = decoderOrdre(c.octets);
    const v = validiteOrdre(o);
    assert.equal(v.differe, c.differe, c.nom);
    assert.equal(v.duree, o.expires_at - o.issued_at, c.nom);
  }
  const d = validiteOrdre(decoderOrdre(V.cas.find((c: { nom: string }) => c.nom === "differe_72h").octets));
  assert.deepEqual(d, { differe: true, duree: V.plafond_s });
});

test("actions différables : mêmes règles que l'agent", () => {
  assert.ok(differable("payments.reconcile"));
  assert.ok(differable("core.deploy"));
  assert.ok(!differable("escrow.release", true));
  for (const a of ["core.trust.add", "core.member.set", "core.space.close", "core.rp.add", "core.project.pause", "core.secrets.apply", "core.freeze.set", "core.policy.set"]) assert.ok(!differable(a), a);
});

test("durées lisibles", () => {
  assert.equal(dureeValidite(300), "5 min");
  assert.equal(dureeValidite(72 * 3600), "72 h");
  assert.equal(rebours(125), "2:05");
  assert.equal(rebours(23 * 3600 + 5 * 60 + 9), "23 h 05");
});
