import { test } from "node:test";
import assert from "node:assert/strict";
import { CLE_PROGRESSION, lireTermines, prochain, reponseJuste, terminer, texteProgression } from "./apprendre.ts";

const CONNUS = ["a", "b", "c"];
const stock = (v: string | null) => ({ getItem: (k: string) => (k === CLE_PROGRESSION ? v : null) });

test("lecture de la progression", () => {
  assert.deepEqual(lireTermines(null, CONNUS), []);
  assert.deepEqual(lireTermines(stock(null), CONNUS), []);
  assert.deepEqual(lireTermines(stock("pas du json"), CONNUS), []);
  assert.deepEqual(lireTermines(stock('{"a":1}'), CONNUS), []);
  assert.deepEqual(lireTermines(stock('["b","x",3,"b","a"]'), CONNUS), ["b", "a"]);
  const casse = { getItem: () => { throw new Error("stockage bloqué"); } };
  assert.deepEqual(lireTermines(casse, CONNUS), []);
});

test("terminer et chapitre suivant", () => {
  assert.deepEqual(terminer([], "b", CONNUS), ["b"]);
  assert.deepEqual(terminer(["c", "a"], "a", CONNUS), ["a", "c"]);
  assert.equal(prochain(CONNUS, []), "a");
  assert.equal(prochain(CONNUS, ["a", "c"]), "b");
  assert.equal(prochain(CONNUS, ["a", "b", "c"]), null);
});

test("texte de progression et réponses", () => {
  assert.equal(texteProgression(0, 13), "Pas encore commencé");
  assert.equal(texteProgression(1, 13), "1 chapitre terminé sur 13");
  assert.equal(texteProgression(4, 13), "4 chapitres terminés sur 13");
  assert.equal(texteProgression(13, 13), "Parcours terminé : 13 chapitres sur 13");
  assert.equal(reponseJuste("b", "b"), true);
  assert.equal(reponseJuste("b", "a"), false);
  assert.equal(reponseJuste(null, null), false);
});
