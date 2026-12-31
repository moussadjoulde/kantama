import { test } from "node:test";
import assert from "node:assert/strict";
import { rapportsFumee, resumeFumee } from "./fumee.ts";
import type { RapportFumee } from "./api.ts";

const ok: RapportFumee = { status: "passed", at: 1, duration_ms: 900, checks: [{ name: "accueil", url: "https://x/", expect: 200, status: 200, ok: true, attempts: 1, duration_ms: 80, reason: null }] };
const ko: RapportFumee = {
  status: "failed",
  at: 2,
  duration_ms: 1200,
  checks: [
    ok.checks[0],
    { name: "api", url: "https://x/api", expect: 200, status: 502, ok: false, attempts: 3, duration_ms: 40, reason: "code 502 au lieu de 200" },
  ],
};

test("rapports de l'ordre et des étapes d'une procédure, dans l'ordre", () => {
  assert.deepEqual(rapportsFumee(null), []);
  assert.deepEqual(rapportsFumee({ compose: { smoke: ok } }), [ok]);
  assert.deepEqual(rapportsFumee({ steps: [{}, { compose: { smoke: ko } }, { compose: null }] }), [ko]);
  assert.deepEqual(rapportsFumee({ compose: { smoke: null }, steps: null }), []);
});

test("résumé : les vérifications en échec, sinon le nombre de réussites", () => {
  assert.equal(resumeFumee(ko), "api : code 502 au lieu de 200");
  assert.equal(resumeFumee(ok), "1 vérification réussie");
});
