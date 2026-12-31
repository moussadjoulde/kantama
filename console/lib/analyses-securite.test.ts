import assert from "node:assert/strict";
import { test } from "node:test";
import {
  configurations,
  couvertureConfigurations,
  couvertureFailles,
  couvertureRapport,
  couvertureSecrets,
  duree,
  type EtatAnalyse,
  failles,
  incomplet,
  lienFaille,
  pourquoiVide,
  type RapportAnalyse,
  secrets,
  ton,
} from "./analyses-securite.ts";

const zero = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
const r: RapportAnalyse = {
  at: 1, duration_ms: 45_000, version: "0.76.2", db_updated_at: "2026-11-24T07:08:30Z", scanner_image: "aquasec/trivy", trigger: "request",
  summary: { ...zero, CRITICAL: 1, HIGH: 1, secrets: 1, misconfigs: 1 }, truncated: 0, error: null,
  targets: [
    { kind: "image", name: "web", ref: "web:1", error: null, counts: { ...zero, HIGH: 1 }, secrets_count: 0, misconfigs_count: 0,
      vulnerabilities: [{ id: "CVE-2026-0001", package: "openssl", installed: "3.0.1", fixed: "3.0.9", severity: "HIGH", title: "t", url: null, in: "alpine" }], secrets: [], misconfigurations: [] },
    { kind: "code", name: "boutique", ref: "/srv/boutique", error: null, counts: { ...zero, CRITICAL: 1 }, secrets_count: 1, misconfigs_count: 1,
      vulnerabilities: [{ id: "GHSA-xxxx", package: "django", installed: "2.2.0", fixed: "", severity: "CRITICAL", title: "t", url: null, in: "requirements.txt" }],
      secrets: [{ file: "config.env", line: 2, rule: "github-pat", category: "GitHub", severity: "CRITICAL", title: "GitHub Personal Access Token" }],
      misconfigurations: [{ file: "Dockerfile", id: "DS-0002", severity: "HIGH", title: "root", url: null }] },
  ],
};

test("failles triées, filtrées, avec leur cible", () => {
  assert.deepEqual(failles(r, null).map((v) => [v.id, v.cible]), [["GHSA-xxxx", "code boutique"], ["CVE-2026-0001", "image web"]]);
  assert.deepEqual(failles(r, "HIGH").map((v) => v.id), ["CVE-2026-0001"]);
  assert.equal(secrets(r)[0].cible, "code boutique");
  assert.equal(configurations(r).length, 1);
});

test("ton, durée, lien", () => {
  assert.equal(ton(r.summary), "rouge");
  assert.equal(ton({ ...zero, HIGH: 2, secrets: 0, misconfigs: 0 }), "ambre");
  assert.equal(ton({ ...zero, LOW: 9, secrets: 0, misconfigs: 3 }), "ok");
  assert.equal(duree(45_000), "45 s");
  assert.equal(duree(600_000), "10 min");
  assert.equal(lienFaille(r.targets[0].vulnerabilities[0]), "https://nvd.nist.gov/vuln/detail/CVE-2026-0001");
  assert.equal(lienFaille(r.targets[1].vulnerabilities[0]), null);
});

test("état vide honnête", () => {
  const e: EtatAnalyse = { agent: "agt_1", hote: "h", version_agent: "1.2.2", connecte: true, annonce: false, active: false, planning: null, en_cours: false, demandee_le: null, trivy: null };
  assert.match(pourquoiVide(e), /1\.3\.0/);
  assert.match(pourquoiVide({ ...e, annonce: true, active: true, planning: "weekly" }), /chaque semaine/);
  assert.match(pourquoiVide({ ...e, agent: null }), /Aucun agent/);
});

// Rapport plafonné : la liste d'une cible peut être plus courte que son total (api_core : 0 faille listée sur 158
// élevées, le 2026-11-26). Les totaux viennent de `counts`, et l'écart se dit.
test("couverture : totaux exacts, liste incomplète signalée", () => {
  const tronque: RapportAnalyse = {
    ...r,
    truncated: 160,
    targets: [
      { ...r.targets[0], name: "api_core", counts: { ...zero, HIGH: 158, MEDIUM: 2 }, vulnerabilities: [] },
      { ...r.targets[1], secrets_count: 3, misconfigs_count: 1 },
    ],
  };
  assert.deepEqual(couvertureFailles(tronque.targets[0]), { listees: 0, total: 160 });
  assert.deepEqual(couvertureFailles(tronque.targets[0], "HIGH"), { listees: 0, total: 158 });
  assert.deepEqual(couvertureRapport(tronque, "CRITICAL"), { listees: 1, total: 1 });
  assert.deepEqual(couvertureRapport(tronque, null), { listees: 1, total: 161 });
  assert.equal(incomplet(couvertureRapport(tronque, null)), "1 affichées sur 161");
  assert.equal(incomplet(couvertureRapport(tronque, "CRITICAL")), null);
  assert.deepEqual(couvertureSecrets(tronque), { listees: 1, total: 3 });
  assert.deepEqual(couvertureConfigurations(tronque), { listees: 1, total: 1 });
  // Rapport complet : rien à signaler.
  assert.equal(incomplet(couvertureRapport(r, null)), null);
});
