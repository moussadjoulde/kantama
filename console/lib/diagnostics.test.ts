import assert from "node:assert/strict";
import { test } from "node:test";
import { type Diagnostic, dernierPour, empechement, enCours, type EtatAssistant, paramsLisibles } from "./diagnostics.ts";

const pret: EtatAssistant = {
  agent: "agt_1",
  connecte: true,
  annonce: true,
  active: true,
  cle_reglee: true,
  env: "production",
  variable: "ANTHROPIC_API_KEY",
  quota_jour: 20,
  restant: 19,
  modele: "claude-opus-5-5",
};

test("empêchement : dit pourquoi « Expliquer » n'est pas possible", () => {
  assert.equal(empechement(pret), null);
  assert.match(empechement({ ...pret, annonce: false }) ?? "", /1\.5\.0/);
  assert.match(empechement({ ...pret, cle_reglee: false }) ?? "", /ANTHROPIC_API_KEY.*Variables/);
  assert.match(empechement({ ...pret, restant: 0 }) ?? "", /Quota/);
  assert.match(empechement({ ...pret, connecte: false }) ?? "", /pas connecté/);
  assert.match(empechement({ ...pret, agent: null }) ?? "", /Aucun agent/);
});

test("paramètres lisibles et dernier diagnostic d'un sujet", () => {
  assert.equal(paramsLisibles({ service: "api", env: "x" }), "env = x · service = api");
  assert.equal(paramsLisibles({}), "sans paramètre");
  const d = (id: string, ref: string, statut: Diagnostic["statut"]): Diagnostic => ({
    id, sujet: "alert", ref, question: "", statut, resultat: null, erreur: null, code: null, modele: "", usage: {}, demande_le: 0, recu_le: null,
  });
  const liste = [d("d3", "a2", "en_cours"), d("d2", "a1", "ok"), d("d1", "a1", "erreur")];
  assert.equal(dernierPour(liste, "alert", "a1")?.id, "d2");
  assert.equal(dernierPour(liste, "drift", "a1"), null);
  assert.equal(enCours(liste[0]), true);
  assert.equal(enCours(liste[1]), false);
});
