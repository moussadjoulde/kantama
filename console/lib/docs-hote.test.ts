import { test } from "node:test";
import assert from "node:assert/strict";
import { aiguillerDocs, hotePublic, liensPourDocs, principalDeDocs, v1AutoriseSurDocs, versDocs } from "./docs-hote.ts";

test("hôte de documentation", () => {
  assert.equal(principalDeDocs("docs.kantama.app"), "kantama.app");
  assert.equal(principalDeDocs("kantama.app"), null);
  assert.equal(principalDeDocs("docs."), null);
  assert.equal(hotePublic("kantama.app"), true);
  assert.equal(hotePublic("localhost:3000"), false);
  assert.equal(hotePublic("console.localhost"), false);
});

test("aiguillage sur docs.<principal>", () => {
  const a = (c: string, q = "") => aiguillerDocs(c, q, "docs.kantama.app", "kantama.app");
  assert.deepEqual(a("/"), { type: "reecrire", chemin: "/documentation" });
  assert.deepEqual(a("/cli"), { type: "reecrire", chemin: "/documentation/cli" });
  assert.deepEqual(a("/api-publique/"), { type: "reecrire", chemin: "/documentation/api-publique" });
  assert.deepEqual(a("/documentation/cli", "?x=1"), { type: "rediriger", url: "https://docs.kantama.app/cli?x=1" });
  assert.deepEqual(a("/documentation"), { type: "rediriger", url: "https://docs.kantama.app/" });
  assert.deepEqual(a("/projets/kaloum-shop"), { type: "rediriger", url: "https://kantama.app/projets/kaloum-shop" });
  assert.deepEqual(a("/favicon.svg"), { type: "suivre" });
  // Pas de traversée ni de caractères étrangers dans la page réécrite.
  assert.deepEqual(a("/..%2Fsecret"), { type: "rediriger", url: "https://kantama.app/..%2Fsecret" });
});

test("renvoi depuis le domaine principal", () => {
  assert.equal(versDocs("/documentation", "", "kantama.app"), "https://docs.kantama.app/");
  assert.equal(versDocs("/documentation/cli", "?a=b", "kantama.app"), "https://docs.kantama.app/cli?a=b");
  assert.equal(versDocs("/documentation/demarrer", "", "kantama.app"), "https://docs.kantama.app/");
  assert.equal(versDocs("/tarifs", "", "kantama.app"), null);
});

test("liens réécrits pour docs.<principal>", () => {
  const h = '<a href="/documentation/cli">a</a><a href="/documentation">b</a><a href="/documentation#x">c</a>'
    + '<a href="/journal">d</a><a href="https://ailleurs.example/x">e</a><a href="//cdn.example/y">f</a><a href="#ancre">g</a>';
  assert.equal(
    liensPourDocs(h, "kantama.app"),
    '<a href="/cli">a</a><a href="/">b</a><a href="/#x">c</a>'
      + '<a href="https://kantama.app/journal">d</a><a href="https://ailleurs.example/x">e</a><a href="//cdn.example/y">f</a><a href="#ancre">g</a>',
  );
});

test("relais /v1 depuis docs.<principal>", () => {
  assert.equal(v1AutoriseSurDocs(["public", "documentation", "avis"]), true);
  assert.equal(v1AutoriseSurDocs(["public", "documentation", "signalement"]), true);
  assert.equal(v1AutoriseSurDocs(["moi"]), false);
  assert.equal(v1AutoriseSurDocs(["public", "statut", "x"]), false);
  assert.equal(v1AutoriseSurDocs(["public", "documentation", "avis", "x"]), false);
  assert.equal(v1AutoriseSurDocs(["operateur", "documentation"]), false);
});

test("parcours guidé /apprendre", () => {
  assert.deepEqual(aiguillerDocs("/apprendre", "", "docs.kantama.app", "kantama.app"), { type: "suivre" });
  assert.deepEqual(aiguillerDocs("/apprendre/variables", "", "docs.kantama.app", "kantama.app"), { type: "suivre" });
  assert.equal(versDocs("/apprendre", "", "kantama.app"), "https://docs.kantama.app/apprendre");
  assert.equal(versDocs("/apprendre/sauvegardes", "?x=1", "kantama.app"), "https://docs.kantama.app/apprendre/sauvegardes?x=1");
  assert.equal(
    liensPourDocs('<a href="/apprendre">a</a><a href="/apprendre/membres">b</a><a href="/documentation/derive">c</a>', "kantama.app"),
    '<a href="/apprendre">a</a><a href="/apprendre/membres">b</a><a href="/derive">c</a>',
  );
});
