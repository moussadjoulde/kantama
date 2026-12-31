// Essais de lib/procedure.ts contre les vecteurs partagés avec l'agent et le central (lot J : procédures et ordres
// planifiés, spec/vecteurs/ordre-procedure-v1.json) : la console recalcule le défi et relit étapes et heure signées.
//   pnpm test

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decoderOrdre, defiOrdre } from "./ordre.ts";
import { versB64 } from "./b64.ts";
import { conformeA, dans, depuisChampLocal, etapesDe, fenetre, planificationDe, planificationValide, rangEtape, versChampLocal } from "./procedure.ts";

const V = JSON.parse(readFileSync(new URL("../../spec/vecteurs/ordre-procedure-v1.json", import.meta.url), "utf-8"));
const cas = (nom: string) => V.cas.find((c: { nom: string }) => c.nom === nom);

test("défi recalculé, étapes et heure lues dans les octets signés", async () => {
  for (const c of V.cas) {
    assert.equal(versB64(await defiOrdre(c.octets)), c.defi, c.nom);
    const o = decoderOrdre(c.octets);
    assert.equal(etapesDe(o).length, o.action === "core.procedure.run" ? c.etapes : 0, c.nom);
    assert.equal(planificationDe(o)?.a ?? null, c.not_before ?? null, c.nom);
  }
});

test("étapes conformes à la procédure annoncée : ajout, retrait, ordre et paramètre fixé", () => {
  const declarees = V.procedure.canonique.steps.map((s: { action: string; params: Record<string, string> }) => ({ action: s.action, fixes: s.params }));
  assert.ok(conformeA(etapesDe(decoderOrdre(cas("procedure").octets)), declarees));
  for (const nom of ["etape_ajoutee", "etape_retiree", "etapes_reordonnees", "reordonnees_signees", "parametre_fixe_change"]) {
    assert.ok(!conformeA(etapesDe(decoderOrdre(cas(nom).octets)), declarees), nom);
  }
});

test("forme d'un ordre planifié : mêmes règles que l'agent", () => {
  assert.ok(planificationValide(decoderOrdre(cas("planifie").octets)));
  assert.ok(planificationValide(decoderOrdre(cas("procedure").octets)));
  assert.ok(!planificationValide(decoderOrdre(cas("sans_deferred").octets)));
  assert.ok(!planificationValide(decoderOrdre(cas("fenetre_trop_longue").octets)));
  assert.equal(planificationDe(decoderOrdre(cas("planifie").octets))?.fenetre, 1800);
});

test("durées, champs d'heure et déroulé", () => {
  assert.equal(dans(10), "maintenant");
  assert.equal(dans(240), "dans 4 min");
  assert.equal(dans(2 * 3600 + 5 * 60), "dans 2 h 05");
  assert.equal(dans(-180), "il y a 3 min");
  assert.equal(fenetre(1800), "30 min");
  assert.equal(fenetre(3600), "1 h");
  const t = 1794300000;
  assert.equal(depuisChampLocal(versChampLocal(t)), t - (t % 60));
  assert.equal(depuisChampLocal("demain"), null);
  assert.equal(rangEtape("etape", "2/3 · Migrer la base · db.migrate"), 2);
  assert.equal(rangEtape("sortie", "2/3 · x"), null);
});
