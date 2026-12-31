import assert from "node:assert/strict";
import { test } from "node:test";

import { analyserChemin, lireDernier, scriptInstallation } from "./telechargements.ts";

test("chemins acceptés : version semver + fichier de la liste fermée", () => {
  assert.deepEqual(analyserChemin(["1.0.0", "kantama-linux-amd64"]), { type: "fichier", version: "1.0.0", fichier: "kantama-linux-amd64" });
  assert.deepEqual(analyserChemin(["dernier", "SHA256SUMS"]), { type: "dernier", fichier: "SHA256SUMS" });
  assert.deepEqual(analyserChemin(["dernier.json"]), { type: "dernier.json" });
});

test("traversée et noms inconnus refusés", () => {
  for (const s of [
    ["..", "kantama-linux-amd64"],
    ["1.0.0", "../dernier.json"],
    ["1.0.0", "..%2fsecret"],
    ["1.0.0/..", "SHA256SUMS"],
    [".publication.abc", "SHA256SUMS"],
    ["1.0", "kantama-linux-amd64"],
    ["1.0.0", "kantama-linux-amd64", "x"],
    ["1.0.0", "/etc/passwd"],
    ["1.0.0", "kantama-darwin-arm64"],
    [],
  ]) {
    assert.equal(analyserChemin(s), null, JSON.stringify(s));
  }
});

test("dernier.json vérifié", () => {
  const h = "a".repeat(64);
  assert.equal(lireDernier(JSON.stringify({ version: "1.0.0", fichiers: { "kantama-linux-amd64": h } }))?.version, "1.0.0");
  assert.equal(lireDernier(JSON.stringify({ version: "../1", fichiers: {} })), null);
  assert.equal(lireDernier(JSON.stringify({ version: "1.0.0", fichiers: { "../x": h } })), null);
  assert.equal(lireDernier(JSON.stringify({ version: "1.0.0", fichiers: { "kantama-linux-amd64": "zz" } })), null);
  assert.equal(lireDernier("pas du json"), null);
});

test("script d'installation : origine posée, vérification d'empreinte présente", () => {
  const s = scriptInstallation("https://kantama.app/");
  assert.ok(s.startsWith("#!/bin/sh"));
  assert.ok(s.includes('ORIGINE="https://kantama.app"'));
  assert.ok(s.includes("empreinte différente"));
  assert.ok(s.includes('--code) valeur "$@"; CODE="$2"'));
  assert.ok(s.includes("curl -fsSL https://kantama.app/installer.sh | sudo sh -s -- --code"));
  assert.ok(!s.includes("@ORIGINE@"));
});

test("le script embarqué correspond à lib/installer.sh (sinon : node outils/installer.mjs)", async () => {
  const { readFileSync } = await import("node:fs");
  const { SCRIPT_INSTALLATION } = await import("./installer-script.ts");
  assert.equal(SCRIPT_INSTALLATION, readFileSync(new URL("./installer.sh", import.meta.url), "utf-8").replace(/\r\n/g, "\n"));
});
