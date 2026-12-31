// Marque (lot E) : la couleur d'accent ne fait jamais baisser la lisibilité sous 4,5 (WCAG AA), dans les deux thèmes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BLANC, contraste, feuilleMarque, FOND_SOMBRE, teintes } from "./marque.ts";

test("le bleu de la charte est accepté et ses dérivés restent lisibles", () => {
  const t = teintes("#7b8eff");
  assert.ok(t);
  assert.equal(t.bleu, "#7B8EFF");
  assert.ok(contraste(t.bleuT, FOND_SOMBRE) >= 4.5);
  assert.ok(contraste(BLANC, t.bleuB) >= 4.5, "texte blanc sur le bouton");
  assert.ok(contraste(t.clair, BLANC) >= 4.5, "thème de jour");
});

test("une couleur illisible sur le fond sombre est refusée (comme le central)", () => {
  assert.equal(teintes("#111111"), null);
  assert.equal(teintes("#2E4CE0"), null); // le bleu des boutons de la charte : trop sombre pour du texte
  assert.equal(teintes("rouge"), null);
  assert.equal(feuilleMarque("#111111"), "");
  assert.equal(feuilleMarque(null), "");
});

test("des couleurs vives donnent toujours des boutons lisibles", () => {
  for (const c of ["#FFD400", "#4CB782", "#FF7A85", "#FFFFFF", "#00E5FF"]) {
    const t = teintes(c);
    assert.ok(t, c);
    assert.ok(contraste(BLANC, t.bleuB) >= 4.5, c);
  }
  const f = feuilleMarque("#4cb782");
  assert.match(f, /^:root\{--bleu:#4CB782;/);
  assert.match(f, /:root\.clair\{/);
  assert.doesNotMatch(f, /[<>]/);
});
