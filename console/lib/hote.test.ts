// Lot N1 : ressources de l'hôte, mises en forme de la page Serveur (pnpm test).

import assert from "node:assert/strict";
import { test } from "node:test";
import { chargeParCoeur, debit, detailPrevision, dureeDepuis, etatDisque, etatPrevision, phrasePrevision, type SeuilsHote } from "./hote.ts";

const S: SeuilsHote = { disque: 85, disque_panne: 95, inodes: 90, memoire: 90, processeur: 95, charge: 2, soutien_s: 300, prevision_j: 14, prevision_panne_j: 3 };

test("état d'un disque : seuils d'alerte, de panne, inodes", () => {
  assert.equal(etatDisque({ used_pct: 40, inodes_pct: 10, inodes: 1000 }, S), "ok");
  assert.equal(etatDisque({ used_pct: 85, inodes_pct: 10, inodes: 1000 }, S), "alerte");
  assert.equal(etatDisque({ used_pct: 95, inodes_pct: 10, inodes: 1000 }, S), "panne");
  assert.equal(etatDisque({ used_pct: 10, inodes_pct: 92, inodes: 1000 }, S), "alerte");
  // Un système de fichiers sans inodes (vfat) ne déclenche rien sur ce critère.
  assert.equal(etatDisque({ used_pct: 10, inodes_pct: 100, inodes: 0 }, S), "ok");
});

test("prévision : phrase, détail et état, jamais d'estimation sans mesures", () => {
  const base = { methode: "", heures: 48, couverture_h: 48 };
  assert.equal(phrasePrevision({ ...base, etat: "insuffisant", couverture_h: 8 }), "pas assez de mesures (8 h sur 24)");
  assert.equal(phrasePrevision({ ...base, etat: "stable" }), "stable ou en baisse sur 48 h relevées");
  const p = { ...base, etat: "croissance" as const, jours: 5, plein_le: Date.UTC(2026, 10, 23, 12) / 1000, pente_octets_j: 2 * 2 ** 30, r2: 0.981 };
  assert.equal(phrasePrevision(p), "plein dans 5 jours (23 nov.)");
  assert.equal(detailPrevision(p), "+2 Go par jour · R² 0,98");
  assert.equal(etatPrevision(p, S), "alerte");
  assert.equal(etatPrevision({ ...p, jours: 2 }, S), "panne");
  assert.equal(etatPrevision({ ...p, jours: 40 }, S), "ok");
  assert.equal(phrasePrevision({ ...p, jours: 1000 }), "plein dans plus de 2 ans");
  assert.equal(phrasePrevision(undefined), "—");
});

test("débits, durée, charge par cœur", () => {
  assert.equal(debit(1536), "2 Ko/s");
  assert.equal(debit(null), "—");
  assert.equal(dureeDepuis(12 * 86400 + 4 * 3600 + 59), "12 j 4 h");
  assert.equal(dureeDepuis(3 * 3600 + 20 * 60), "3 h 20 min");
  assert.equal(chargeParCoeur({ load1: 3, cores: 2 }), 1.5);
  assert.equal(chargeParCoeur({ load1: null, cores: 2 }), null);
});
