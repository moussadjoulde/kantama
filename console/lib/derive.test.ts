// Essais de lib/derive.ts (lot K) : sujets lisibles, dérives désignées par un ordre core.drift.accept (lues dans les
// octets signés), comparaison attendu / observé sans valeur, période d'un rapport.
//   pnpm test

import assert from "node:assert/strict";
import { test } from "node:test";
import { comparaison, depuisJour, derivesDeLOrdre, derniersJours, sujetLisible, valeurCourte, versJour } from "./derive.ts";

test("sujets lisibles", () => {
  assert.equal(sujetLisible("app/production/web"), "web · production");
  assert.equal(sujetLisible("compose/api"), "api (compose)");
  assert.equal(sujetLisible("compose-file/infra/compose.yml"), "fichier compose infra/compose.yml");
  assert.equal(sujetLisible("variables/production/api"), "variables de api · production");
  assert.equal(sujetLisible("trust"), "liste de confiance de l'agent");
  assert.equal(sujetLisible("container/pirate"), "conteneur pirate");
});

test("dérives d'un ordre core.drift.accept : paires exactes ou rien", () => {
  assert.deepEqual(derivesDeLOrdre({ drifts: "0123456789abcdef,fedcba9876543210", observed: "1111111111111111,2222222222222222" }), [
    { cle: "0123456789abcdef", observe: "1111111111111111" },
    { cle: "fedcba9876543210", observe: "2222222222222222" },
  ]);
  assert.deepEqual(derivesDeLOrdre({ drifts: "0123456789abcdef", observed: "1111111111111111,2222222222222222" }), []);
  assert.deepEqual(derivesDeLOrdre({ drifts: "pas-une-cle", observed: "1111111111111111" }), []);
});

test("comparaison attendu / observé, valeurs courtes", () => {
  const l = comparaison({ image_id: "sha256:" + "1".repeat(64), commit: "c".repeat(40) }, { image_id: "sha256:" + "2".repeat(64), container: "web-1" });
  assert.deepEqual(
    l.map((x) => [x.champ, x.attendu, x.observe, x.differe]),
    [
      ["identifiant d'image", "sha256:111111111111", "sha256:222222222222", true],
      ["commit signé", "cccccccccccc", "", false],
      ["conteneur", "", "web-1", false],
    ],
  );
  assert.equal(valeurCourte(["DATABASE_URL", "DEBUG"]), "DATABASE_URL, DEBUG");
  assert.equal(valeurCourte([]), "aucune");
});

test("période d'un rapport", () => {
  const p = derniersJours(30, 1_800_000_000);
  assert.equal(p.fin - p.debut, 30 * 86400);
  assert.equal(versJour(1_800_000_000), "2027-01-15");
  assert.equal(depuisJour("2027-01-15"), 1_800_000_000 - (1_800_000_000 % 86400));
  assert.equal(depuisJour("2027-01-15", true), 1_800_000_000 - (1_800_000_000 % 86400) + 86399);
  assert.equal(depuisJour("15/01/2027"), null);
});
