// Essais de lib/budgets.ts (lot M) : niveau et largeur des jauges, périmètre lisible, seuils saisis, phrase de la méthode.
//   pnpm test

import assert from "node:assert/strict";
import { test } from "node:test";
import { largeur, lireSeuils, niveau, pct, phraseProjection, portee } from "./budgets.ts";

test("niveau d'une jauge : le plus haut seuil franchi décide", () => {
  assert.equal(niveau("49.9", [50, 80, 100]), "ok");
  assert.equal(niveau("50.0", [50, 80, 100]), "seuil");
  assert.equal(niveau("99.9", [50, 80, 100]), "seuil");
  assert.equal(niveau("100.0", [50, 80, 100]), "depasse");
  assert.equal(niveau("130.0", [90]), "depasse");
  assert.equal(niveau(null, [50]), "ok");
});

test("largeur bornée à 100 %", () => {
  assert.equal(largeur("42.5"), "42.5%");
  assert.equal(largeur("180.0"), "100%");
  assert.equal(largeur(null), "0%");
});

test("périmètre lisible", () => {
  assert.equal(portee({ projet: null, plateforme: null }), "Tout l'espace");
  assert.equal(portee({ projet: "boutique", plateforme: null }), "boutique");
  assert.equal(portee({ projet: null, plateforme: "vercel" }, { vercel: "Vercel" }), "Vercel · tout l'espace");
  assert.equal(portee({ projet: "boutique", plateforme: "vercel" }, { vercel: "Vercel" }), "Vercel · boutique");
  assert.equal(pct("62.0"), "62,0 %");
  assert.equal(pct(null), "—");
});

test("seuils saisis : 1 à 5 entiers distincts de 1 à 200, triés", () => {
  assert.deepEqual(lireSeuils("100, 50 80"), [50, 80, 100]);
  assert.deepEqual(lireSeuils("90"), [90]);
  assert.equal(lireSeuils(""), null);
  assert.equal(lireSeuils("50, 50"), null);
  assert.equal(lireSeuils("0, 50"), null);
  assert.equal(lireSeuils("50, 250"), null);
  assert.equal(lireSeuils("1,2,3,4,5,6"), null);
  assert.equal(lireSeuils("50 %"), null);
});

test("méthode de projection : refaisable à la main", () => {
  const l = { projet: "boutique", libelle: "front", montant: "30.00", jours_ecoules: "10.00", jours_mois: 30, projete: "90.00" };
  assert.equal(phraseProjection(l, "USD"), "boutique · front : 30.00 USD relevés après 10,00 j × 30 ÷ 10,00 = 90.00 USD");
});
