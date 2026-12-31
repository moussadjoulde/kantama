import assert from "node:assert/strict";
import { test } from "node:test";
import { differences, empreinteTexte, resume, taille, verifierContenu } from "./fichiers.ts";

const b64 = (t: string) => Buffer.from(t, "utf-8").toString("base64url");

test("le contenu joint est vérifié contre l'empreinte signée", async () => {
  const t = "add_header X-Frame-Options SAMEORIGIN;\n";
  const e = await empreinteTexte(t);
  assert.equal(e.length, 64);
  assert.deepEqual(await verifierContenu(b64(t), e), { texte: t, erreur: null });
  assert.match((await verifierContenu(b64(t + "#"), e)).erreur ?? "", /empreinte différente/);
  assert.match((await verifierContenu(null, e)).erreur ?? "", /introuvable/);
  const nonUtf8 = Buffer.from([0xff, 0xfe]).toString("base64url");
  const e2 = Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from([0xff, 0xfe]))).toString("hex");
  assert.match((await verifierContenu(nonUtf8, e2)).erreur ?? "", /UTF-8/);
});

test("différences ligne à ligne et résumé", () => {
  const d = differences("a\nb\nc\nd\ne\nf\ng", "a\nb\nC\nd\ne\nf\ng\nh");
  assert.deepEqual(
    d.filter((l) => l.genre !== "=").map((l) => l.genre + l.texte),
    ["-c", "+C", "+h"],
  );
  const r = resume(d, 1);
  assert.deepEqual(r.map((l) => (l ? l.genre + l.texte : "…")), [" b", "-c", "+C", " d", "…", " g", "+h"].map((x) => x.replace(/^ /, "=")));
  assert.equal(differences("x", "x").every((l) => l.genre === "="), true);
  assert.equal(taille(512), "512 o");
  assert.equal(taille(2048), "2,0 Kio");
});
