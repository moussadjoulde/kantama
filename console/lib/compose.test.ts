// Déploiement compose : ce que la console met dans les octets à signer (pnpm test).

import assert from "node:assert/strict";
import { test } from "node:test";
import { paramsCompose, servicesDuRetour } from "./compose.ts";
import type { EntreeCompose } from "./api.ts";

const V1 = "1".repeat(40), V2 = "2".repeat(40), V3 = "3".repeat(40);
const entree = (commit: string, previous: string, services: string[], status: "succeeded" | "failed" = "succeeded"): EntreeCompose => ({
  order_id: "ord_" + commit.slice(0, 4), commit, subject: "", previous, services, rollback: false, status, reason: null, phase: "termine", at: 1, duration_ms: 1,
});

test("paramètres signés : commit complet, services dans l'ordre du manifeste, gestes déclarés", () => {
  const src = { services: ["api_core", "celery_worker", "web"], after_deploy: ["nginx.reload"] };
  assert.deepEqual(paramsCompose(src, V2, ["web", "api_core", "inconnu"]), { commit: V2, services: "api_core,web", after_deploy: "nginx.reload" });
  // Sans geste déclaré, le paramètre est absent (une chaîne vide ne passerait pas le motif de l'agent).
  assert.deepEqual(paramsCompose({ services: ["api"], after_deploy: [] }, V2, ["api"]), { commit: V2, services: "api" });
});

test("retour arrière : les services des déploiements faits depuis la cible", () => {
  const services = ["api_core", "celery_worker", "web"];
  const history = [entree(V3, V2, ["web"], "failed"), entree(V2, V1, ["api_core", "celery_worker"])];
  assert.deepEqual(servicesDuRetour({ services, history }, V2), ["web"]);
  assert.deepEqual(servicesDuRetour({ services, history }, V1), ["api_core", "celery_worker", "web"]);
  assert.deepEqual(servicesDuRetour({ services, history: [] }, V1), services);
});
