import assert from "node:assert/strict";
import { test } from "node:test";
import { attente, ecart, type EnregistrementDNS } from "./dns.ts";

const mx: EnregistrementDNS = { name: "kaloumshop.example", type: "MX", mode: "expect", expected: ["route1.mx.cloudflare.net", "route2.mx.cloudflare.net"],
  values: ["59 route1.mx.cloudflare.net"], ok: false, error: null, missing: ["route2.mx.cloudflare.net"], extra: [] };

test("attente et écart d'un enregistrement DNS", () => {
  assert.equal(attente(mx), "route1.mx.cloudflare.net, route2.mx.cloudflare.net");
  assert.equal(ecart(mx), "manque route2.mx.cloudflare.net");
  const a = { ...mx, type: "A" as const, mode: "within" as const, expected: ["188.114.96.0/20"], missing: [], extra: ["5.75.1.2"] };
  assert.equal(attente(a), "dans 188.114.96.0/20");
  assert.equal(ecart(a), "hors des plages : 5.75.1.2");
  assert.equal(ecart({ ...mx, error: "aucun enregistrement de ce type, ou domaine introuvable (NXDOMAIN)" }), "aucun enregistrement de ce type, ou domaine introuvable (NXDOMAIN)");
  assert.equal(ecart({ ...mx, ok: true }), "");
  assert.equal(attente({ ...mx, type: "TXT", mode: "contains", expected: ["v=spf1"] }), "contient « v=spf1 »");
});
