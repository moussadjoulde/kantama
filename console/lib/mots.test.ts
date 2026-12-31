import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MOTS } from "./mots-liste.ts";
import { depuisMots, empreinteSaisie, enMots } from "./mots.ts";

const AGENT = new URL("../../agent/internal/identite/", import.meta.url);

test("liste identique à celle de l'agent, 2048 mots uniques", () => {
  const agent = readFileSync(new URL("mots.txt", AGENT), "utf-8").split(/\s+/).filter(Boolean);
  assert.deepEqual([...MOTS], agent);
  assert.equal(new Set(MOTS).size, 2048);
  assert.equal(new Set(MOTS.map((m) => m.slice(0, 4))).size, 2048);
  for (const m of MOTS) assert.match(m, /^[a-z]+$/);
});

test("vecteurs communs avec l'agent (Go)", () => {
  const vs = JSON.parse(readFileSync(new URL("mots_vecteurs.json", AGENT), "utf-8")) as { empreinte: string; mots: string }[];
  assert.ok(vs.length >= 4);
  for (const v of vs) {
    assert.equal(enMots(v.empreinte)?.join(" "), v.mots, v.empreinte);
    assert.equal(depuisMots(v.mots.toUpperCase()), v.empreinte);
    assert.equal(empreinteSaisie(v.mots), v.empreinte);
  }
});

test("saisie : hexadécimal ou mots, erreurs repérées", () => {
  assert.equal(empreinteSaisie("C41E 9A07 5D2F 7BE0"), "c41e9a075d2f7be0");
  assert.equal(empreinteSaisie("puceron · utile · ingérer pivoter véhicule triomphe"), "c41e9a075d2f7be0");
  const m = enMots("c41e9a075d2f7be0")!;
  m[5] = MOTS[MOTS.indexOf(m[5]) ^ 1]; // seuls les 2 bits de contrôle changent
  assert.equal(depuisMots(m.join(" ")), null);
  assert.equal(depuisMots("puceron utile ingerer pivoter vehicule"), null);
  assert.equal(depuisMots("puceron utile ingerer pivoter vehicule inconnu"), null);
  assert.equal(enMots("c41e"), null);
});
