import assert from "node:assert/strict";
import { test } from "node:test";
import { aCorriger, aDesValeurs, libelleFenetre, uniteCommune } from "./tableaux.ts";

const dispo = [
  { cle: "h_cpu", etiquette: "", libelle: "Processeur", unite: "%" },
  { cle: "h_disk", etiquette: "/", libelle: "Disque /", unite: "%" },
  { cle: "sonde", etiquette: "web·production", libelle: "Sonde web · latence", unite: "ms" },
];

test("tableaux : contrôle avant d'enregistrer, unité, valeurs", () => {
  assert.equal(aCorriger("", [], dispo), "Donnez un nom au tableau.");
  assert.equal(aCorriger("Prod", [{ titre: "CPU", series: [{ cle: "h_cpu", etiquette: "" }] }], dispo), "");
  assert.match(aCorriger("Prod", [{ titre: "x", series: [{ cle: "prom", etiquette: "pile/q" }] }], dispo), /n'est plus gardée/);
  assert.match(aCorriger("Prod", [{ titre: "x", series: [] }], dispo), /de 1 à 4/);
  assert.equal(uniteCommune([dispo[0], dispo[1]]), "%");
  assert.equal(uniteCommune([dispo[0], dispo[2]]), "");
  assert.equal(libelleFenetre(21600), "6 h");
  assert.equal(libelleFenetre(604800), "7 j");
  assert.equal(aDesValeurs({ titre: "x", series: [{ cle: "h_cpu", etiquette: "", libelle: "", unite: "", valeurs: [null, null] }] }), false);
});
