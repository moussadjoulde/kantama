// Lot N2 : mises en forme de la page Suivi (pnpm test).

import assert from "node:assert/strict";
import { test } from "node:test";
import { age, dispo, etatRequete, phraseSeuils, valeur } from "./suivi.ts";

test("seuils d'une requête PromQL, franchis strictement, comme le central", () => {
  const q = { warn: 0.5, critical: 2, below: false };
  assert.equal(etatRequete({ ...q, value: 0.1 }), "ok");
  assert.equal(etatRequete({ ...q, value: 0.5 }), "ok");
  assert.equal(etatRequete({ ...q, value: 1 }), "alerte");
  assert.equal(etatRequete({ ...q, value: 3 }), "panne");
  const bas = { warn: 1, critical: 0.5, below: true };
  assert.equal(etatRequete({ ...bas, value: 1 }), "ok");
  assert.equal(etatRequete({ ...bas, value: 0.75 }), "alerte");
  assert.equal(etatRequete({ ...bas, value: 0.2 }), "panne");
  assert.equal(etatRequete({ ...bas, value: null }), "ok");
  assert.equal(etatRequete({ warn: null, critical: null, below: false, value: 1e9 }), "ok");
});

test("valeurs, seuils, disponibilité, âge", () => {
  assert.equal(valeur(0.4219, "r/s"), "0,422 r/s");
  assert.equal(valeur(1234.5), "1 235".replace(" ", " "));
  assert.equal(valeur(null, "ms"), "—");
  assert.equal(phraseSeuils({ warn: 0.5, critical: 2, below: false, unit: "r/s" }), "alerte au-delà de 0,5 r/s · panne au-delà de 2 r/s");
  assert.equal(phraseSeuils({ warn: 1, critical: null, below: true, unit: "" }), "alerte sous 1");
  assert.equal(phraseSeuils({ warn: null, critical: null, below: false, unit: "" }), "");
  assert.equal(dispo(0.995833), "99,58 %");
  assert.equal(age(1000, 1012), "il y a 12 s");
  assert.equal(age(1000, 1000 + 600), "il y a 10 min");
});
