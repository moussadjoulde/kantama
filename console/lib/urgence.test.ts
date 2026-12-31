// Essais de lib/urgence.ts contre les vecteurs partagés avec l'agent et le central (lot L : ordres d'urgence,
// spec/vecteurs/ordre-urgence-v1.json) : la console recalcule le défi et relit l'urgence signée.
//   pnpm test

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decoderOrdre, defiOrdre } from "./ordre.ts";
import { versB64 } from "./b64.ts";
import { decoderRapport, defiRevue, duree, erreurJustification, erreurSection, resumeSection, urgenceDe, urgenceValide } from "./urgence.ts";

const V = JSON.parse(readFileSync(new URL("../../spec/vecteurs/ordre-urgence-v1.json", import.meta.url), "utf-8"));
const cas = (nom: string) => V.cas.find((c: { nom: string }) => c.nom === nom);

test("défi recalculé, urgence relue dans les octets signés", async () => {
  for (const c of V.cas) {
    assert.equal(versB64(await defiOrdre(c.octets)), c.defi, c.nom);
    const u = urgenceDe(decoderOrdre(c.octets));
    assert.equal(u?.justification ?? null, c.urgence?.reason ?? null, c.nom);
    assert.equal(u?.a ?? null, c.urgence?.not_before ?? null, c.nom);
  }
  const u = urgenceDe(decoderOrdre(cas("urgence").octets));
  assert.equal(u?.carence, V.carence_s);
  assert.equal(u?.fenetre, V.fenetre_s);
});

test("forme d'une urgence : mêmes règles que l'agent", () => {
  assert.ok(urgenceValide(decoderOrdre(cas("urgence").octets)));
  assert.ok(urgenceValide(decoderOrdre(cas("gouvernance").octets))); // la forme va ; c'est la politique de l'agent qui refuse
  assert.ok(!urgenceValide(decoderOrdre(cas("sans_justification").octets)));
  assert.ok(!urgenceValide(decoderOrdre(cas("fenetre_trop_longue").octets)));
  assert.ok(!urgenceValide(decoderOrdre(cas("ordinaire_pendant_gel").octets)));
});

test("justification, section et durées", () => {
  assert.ok(erreurJustification("vite"));
  assert.equal(erreurJustification("Paiements en panne : correctif 1.4.2"), null);
  assert.ok(erreurJustification("x".repeat(301)));
  const s = V.politique.emergency;
  assert.equal(erreurSection(s, ["production", "preproduction"]), null);
  assert.ok(erreurSection({ ...s, signers: 1 }, ["production"]));
  assert.ok(erreurSection({ ...s, envs: ["staging"] }, ["production"]));
  assert.equal(resumeSection(s), "2 gestionnaires distincts · carence 10 min · fenêtre 15 min · franchit : gel");
  assert.equal(duree(0), "aucune");
  assert.equal(duree(5400), "1 h 30");
});

test("rapport de revue : défi recalculé sur les octets exacts", async () => {
  const rapport = { format: "kantama/revue-acces/v1", id: "rva_x", elements: [], resume: { elements: 0 } };
  const octets = Buffer.from(JSON.stringify(rapport)).toString("base64url");
  const attendu = await crypto.subtle.digest("SHA-256", Buffer.concat([Buffer.from("kantama/revue-acces/v1\x00"), Buffer.from(JSON.stringify(rapport))]));
  assert.equal(await defiRevue(octets), Buffer.from(attendu).toString("base64url"));
  assert.equal(decoderRapport(octets)?.id, "rva_x");
  assert.equal(decoderRapport(Buffer.from('{"format":"autre"}').toString("base64url")), null);
});
