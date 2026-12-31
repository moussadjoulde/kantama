import { test } from "node:test";
import assert from "node:assert/strict";
import { agentDecouvre, etapeAssistant, etapeFaite, etatServices, passkeysConnues, premiereAction, type AgentAssistant } from "./assistant-serveur.ts";

const base: AgentAssistant = { statut: "pending", connecte: false, version: "1.2.0", decide_le: null, dernier_signe: null, inventaire_le: null };

test("étape déduite du central : reprise possible à tout moment", () => {
  assert.equal(etapeAssistant(null, false), 0);
  assert.equal(etapeAssistant(null, true), 1);
  assert.equal(etapeAssistant(base, true), 2);
  assert.equal(etapeAssistant({ ...base, statut: "refused" }, true), -1);
  const approuve = { ...base, statut: "approved" as const, decide_le: 100 };
  assert.equal(etapeAssistant(approuve, false), 3);
  // Un signe de vie d'AVANT l'approbation (agent en attente qui interroge) ne compte pas.
  assert.equal(etapeAssistant({ ...approuve, dernier_signe: 90 }, false), 3);
  assert.equal(etapeAssistant({ ...approuve, dernier_signe: 120 }, false), 5);
  assert.equal(etapeAssistant({ ...approuve, connecte: true }, false), 5);
  assert.equal(etapeFaite(4, 5, { ...approuve, inventaire_le: null }), false);
  assert.equal(etapeFaite(4, 5, { ...approuve, inventaire_le: 130 }), true);
  assert.equal(etapeFaite(3, 5, approuve), true);
});

test("services : honnête selon la version et l'inventaire", () => {
  const vivant = { ...base, statut: "approved" as const, connecte: true };
  assert.deepEqual(etatServices(vivant, null), { genre: "attente" });
  assert.deepEqual(etatServices({ ...vivant, version: "0.0.0-dev", inventaire_le: 1 }, { services: [] }), { genre: "ancien", version: "0.0.0-dev" });
  assert.deepEqual(etatServices({ ...vivant, inventaire_le: 1 }, { services: [] }), { genre: "lecture" });
  assert.deepEqual(etatServices({ ...vivant, inventaire_le: 1 }, { services: [{}, {}], decouverte: { error: "docker : refusé" } }), { genre: "erreur", message: "docker : refusé" });
  assert.deepEqual(etatServices({ ...vivant, inventaire_le: 1 }, { services: [{}], decouverte: { untracked: [{}, {}], proposal: { compose_projet: "boutique", services: ["web"] } } }), {
    genre: "vu", declares: 1, nonSuivis: 2, composeProjet: "boutique", propose: true,
  });
  assert.equal(agentDecouvre("1.1.0"), true);
  assert.equal(agentDecouvre("2.0.0"), true);
  assert.equal(agentDecouvre("1.0.9"), false);
  assert.equal(agentDecouvre(null), false);
});

test("première action : une action déclarée, sinon écrire kantama.yaml", () => {
  const vivant = { ...base, statut: "approved" as const, connecte: true, inventaire_le: 1 };
  assert.deepEqual(premiereAction({ ...vivant, inventaire_le: null }, null), { genre: "attente" });
  assert.deepEqual(premiereAction(vivant, { manifest: { project: "boutique", actions: ["redemarrer", 3, "sauver", "a", "b"] } }), {
    genre: "actions", projet: "boutique", actions: ["redemarrer", "sauver", "a"],
  });
  assert.deepEqual(premiereAction(vivant, { manifest: null }), { genre: "manifeste", projet: null });
});

test("passkeys connues : événement, sinon inventaire de l'agent (reprise)", () => {
  assert.deepEqual(passkeysConnues(["a"], { trust: { keys: [{ id: "b" }] } }), ["a"]);
  assert.deepEqual(passkeysConnues(null, { trust: { keys: [{ id: "b" }, { id: 3 }] } }), ["b"]);
  assert.equal(passkeysConnues(null, { trust: { keys: [] } }), null);
  assert.equal(passkeysConnues(null, null), null);
});
