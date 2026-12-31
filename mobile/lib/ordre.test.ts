// Essais de la logique de relecture du téléphone (node --test) : octets, défi, sceau, nombre de l'ordre.
// Les vecteurs sont partagés avec le central (serveur/tests/test_mobile.py) : spec/vecteurs/ordre-v1.json.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deB64, deUtf8, hex, sha256, utf8, versB64 } from "./octets.ts";
import {
  bitsSceau,
  choixNombre,
  commandeAffichee,
  compteARebours,
  decoderOrdre,
  defiConforme,
  defiOrdre,
  DUREE_DIFFERE_MAX,
  estProduction,
  etapesDe,
  idCourt,
  lignesCommande,
  nombreOrdre,
  OrdreIllisible,
  planification,
  titreOrdre,
  urgence,
  validite,
} from "./ordre.ts";
import { phase, sensible } from "./phase.ts";
import type { OrdreVue } from "./types.ts";

const V = JSON.parse(readFileSync(new URL("../../spec/vecteurs/ordre-v1.json", import.meta.url), "utf-8")) as {
  ordres: { octets: string; defi: string; sha256: string; sceau: string; nombre: number; choix: number[] }[];
};

test("SHA-256 identique à node:crypto (tailles autour des blocs)", () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 70000]) {
    const o = new Uint8Array(randomBytes(n));
    assert.equal(hex(sha256(o)), createHash("sha256").update(o).digest("hex"), `taille ${n}`);
  }
  assert.equal(hex(sha256(utf8("abc"))), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("base64url : aller-retour, refus du base64 classique", () => {
  for (const n of [0, 1, 2, 3, 31, 32, 33]) {
    const o = new Uint8Array(randomBytes(n));
    const b = versB64(o);
    assert.equal(b, Buffer.from(o).toString("base64url"));
    assert.deepEqual(deB64(b), o);
  }
  assert.throws(() => deB64("ab+/"));
  assert.throws(() => deB64("YWJj="));
  assert.throws(() => deB64("Y"));
});

test("UTF-8 strict : accents et emoji relus, séquences invalides refusées", () => {
  const t = "« séquestre » 🌍 Conakry";
  assert.equal(deUtf8(utf8(t)), t);
  assert.deepEqual(utf8(t), new Uint8Array(Buffer.from(t, "utf-8")));
  for (const mauvais of [[0xc3], [0xc0, 0x80], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80], [0xf5, 0x80, 0x80, 0x80], [0x80], [0xe2, 0x82]]) {
    assert.throws(() => deUtf8(Uint8Array.from(mauvais)), `${mauvais}`);
  }
});

test("vecteurs partagés : défi, sceau, nombre et choix identiques au central", () => {
  for (const x of V.ordres) {
    const c = decoderOrdre(x.octets);
    assert.equal(versB64(defiOrdre(x.octets)), x.defi);
    assert.equal(hex(sha256(deB64(x.octets))), x.sha256);
    assert.equal(bitsSceau(c.id), x.sceau);
    assert.equal(nombreOrdre(c.id), x.nombre);
    assert.deepEqual(choixNombre(c.id), x.choix);
    assert.ok(defiConforme(x.octets, x.defi));
  }
});

test("le défi du central est refusé s'il ne correspond pas aux octets", () => {
  const x = V.ordres[0];
  assert.equal(defiConforme(x.octets, V.ordres[1].defi), null);
  assert.equal(defiConforme(x.octets, null), null);
  assert.equal(defiConforme(x.octets, "pas du base64url !"), null);
  // Un seul octet changé dans l'ordre : le défi n'est plus le même.
  const o = deB64(x.octets);
  o[o.length - 2] ^= 1;
  assert.equal(defiConforme(versB64(o), x.defi), null);
});

test("décodage strict : champ inconnu, durée > 5 min, types faux, UTF-8 invalide → illisible", () => {
  const base = { v: 1, id: "ord_0123456789abcdef", agent: "a", project: "p", env: "production", action: "x", params: {}, issued_at: 100, expires_at: 400, nonce: "n" };
  const b = (o: unknown) => versB64(utf8(JSON.stringify(o)));
  assert.equal(decoderOrdre(b(base)).id, base.id);
  for (const mauvais of [
    { ...base, approvals: [] },
    { ...base, expires_at: 401 },
    { ...base, v: 2 },
    { ...base, id: "court" },
    { ...base, id: "ord_avec espace_0123" },
    { ...base, params: { a: { b: 1 } } },
    { ...base, params: [] },
    { ...base, verified: { amount: "hier" } },
    [],
  ]) {
    assert.throws(() => decoderOrdre(b(mauvais)), OrdreIllisible);
  }
  assert.throws(() => decoderOrdre(versB64(Uint8Array.of(0x7b, 0xc3))), OrdreIllisible);
});

test("lot G : ordre en différé lu (jusqu'à 72 h), vecteurs partagés avec l'agent et le central", () => {
  const D = JSON.parse(readFileSync(new URL("../../spec/vecteurs/ordre-differe-v1.json", import.meta.url), "utf-8")) as {
    plafond_s: number;
    cas: { nom: string; octets: string; defi: string; differe: boolean }[];
  };
  assert.equal(D.plafond_s, DUREE_DIFFERE_MAX);
  const lisible = new Set(["differe_72h", "differe_24h_par_la_connexion", "validite_modifiee"]);
  for (const c of D.cas) {
    assert.equal(versB64(defiOrdre(c.octets)), c.defi, c.nom);
    if (lisible.has(c.nom)) {
      const o = decoderOrdre(c.octets);
      assert.equal(o.deferred, true, c.nom);
      assert.equal(validite(o), o.expires_at - o.issued_at);
    } else {
      // 72 h + 1 s, plus de 5 min sans « deferred », « deferred: false » : on ne signe pas.
      assert.throws(() => decoderOrdre(c.octets), OrdreIllisible, c.nom);
    }
  }
  assert.equal(compteARebours(23 * 3600 + 5 * 60), "23 h 05");
  assert.equal(compteARebours(125), "2:05");
});

// Révision de D237 et D272 (validation du 2026-11-17) : le téléphone relit et signe les procédures, les ordres
// planifiés et les ordres d'urgence, avec les MÊMES octets et le MÊME défi que l'agent et la console (vecteurs
// partagés) ; ce que l'agent refuserait pour sa forme reste illisible ici.
test("lot J : procédures et ordres planifiés relus sur le téléphone (vecteurs partagés avec l'agent)", () => {
  const P = JSON.parse(readFileSync(new URL("../../spec/vecteurs/ordre-procedure-v1.json", import.meta.url), "utf-8")) as {
    cas: { nom: string; octets: string; defi: string; etapes?: unknown[]; not_before?: number | null; verdicts: { erreur: string }[] }[];
  };
  // Mal formés pour l'agent (erreur « format » ou « planifie » à la réception) : illisibles ici aussi.
  const malFormes = new Set(["steps_hors_procedure", "sans_deferred", "fenetre_trop_longue"]);
  let lus = 0;
  for (const c of P.cas) {
    assert.equal(versB64(defiOrdre(c.octets)), c.defi, c.nom);
    const forme = c.verdicts[0].erreur;
    if (malFormes.has(c.nom)) {
      assert.ok(["format", "planifie"].includes(forme), `${c.nom} : ${forme}`);
      assert.throws(() => decoderOrdre(c.octets), OrdreIllisible, c.nom);
      continue;
    }
    if (c.nom === "planifie_par_fichier") continue; // même octets que « planifie » : refusé pour son transport, pas sa forme
    const o = decoderOrdre(c.octets);
    lus++;
    assert.ok(defiConforme(c.octets, c.defi), c.nom);
    const brut = JSON.parse(deUtf8(deB64(c.octets))) as { steps?: unknown[]; not_before?: number };
    assert.deepEqual(etapesDe(o), brut.steps ?? [], c.nom);
    const plan = planification(o);
    if (brut.not_before !== undefined) assert.deepEqual(plan, { a: brut.not_before, jusqua: o.expires_at }, c.nom);
    else assert.equal(plan, null, c.nom);
  }
  assert.ok(lus >= 10);
  // Étapes et heure se lisent seulement dans la forme que l'agent accepte.
  const base = { v: 1, id: "ord_0123456789abcdef", agent: "a", project: "p", env: "production", action: "core.procedure.run", params: { procedure: "release", procedure_sha256: "x" }, issued_at: 100, expires_at: 400, nonce: "n" };
  const b = (o: unknown) => versB64(utf8(JSON.stringify(o)));
  assert.equal(etapesDe(decoderOrdre(b({ ...base, steps: [{ action: "cache.clear", params: {} }] }))).length, 1);
  for (const mauvais of [
    base, // une procédure sans ses étapes signées
    { ...base, steps: [] },
    { ...base, steps: Array.from({ length: 11 }, () => ({ action: "cache.clear", params: {} })) },
    { ...base, steps: [{ action: "cache.clear", params: {}, extra: 1 }] },
    { ...base, steps: [{ action: "cache.clear", params: { a: { b: 1 } } }] },
    { ...base, steps: [{ params: {} }] },
    { ...base, action: "core.procedure.run", steps: [{ action: "cache.clear" }], deferred: true, expires_at: 100 + 7200, not_before: 100 + 3000 }, // fenêtre > 1 h
    { ...base, action: "x", deferred: true, expires_at: 3800, not_before: 99 }, // avant issued_at
    { ...base, action: "x", deferred: true, expires_at: 3800, not_before: 3800 }, // not_before = expires_at
    { ...base, action: "x", deferred: true, expires_at: 3800, not_before: "3000" },
  ]) {
    assert.throws(() => decoderOrdre(b(mauvais)), OrdreIllisible, JSON.stringify(mauvais).slice(0, 80));
  }
});

test("lot L : ordre d'urgence relu sur le téléphone, justification et carence lues dans les octets", () => {
  const U = JSON.parse(readFileSync(new URL("../../spec/vecteurs/ordre-urgence-v1.json", import.meta.url), "utf-8")) as {
    cas: { nom: string; octets: string; defi: string; verdicts: { erreur: string }[] }[];
  };
  // « sans_justification » et « fenetre_trop_longue » : l'agent les refuse pour leur forme (erreur « urgence ») avant tout jugement.
  const malFormes = new Set(["sans_justification", "fenetre_trop_longue"]);
  for (const c of U.cas) {
    assert.equal(versB64(defiOrdre(c.octets)), c.defi, c.nom);
    if (malFormes.has(c.nom)) {
      assert.throws(() => decoderOrdre(c.octets), OrdreIllisible, c.nom);
      continue;
    }
    const o = decoderOrdre(c.octets);
    const brut = JSON.parse(deUtf8(deB64(c.octets))) as { emergency?: { reason: string; not_before: number } };
    const u = urgence(o);
    if (!brut.emergency) {
      assert.equal(u, null, c.nom);
      continue;
    }
    assert.deepEqual(u, { raison: brut.emergency.reason, a: brut.emergency.not_before, jusqua: o.expires_at, carence: brut.emergency.not_before - o.issued_at }, c.nom);
    // Un ordre d'urgence se signe en maintenant le doigt, même à une signature.
    const vue = { id: o.id, env: o.env, statut: "draft", niveau: "single", gardes: [], octets: c.octets, expire_le: o.expires_at } as unknown as OrdreVue;
    assert.equal(sensible(vue), true, c.nom);
  }
  const base = { v: 1, id: "ord_0123456789abcdef", agent: "a", project: "p", env: "production", action: "cache.clear", params: {}, issued_at: 1000, expires_at: 1000 + 600 + 900, nonce: "n" };
  const b = (o: unknown) => versB64(utf8(JSON.stringify(o)));
  const raison = "Paiements en panne : correctif à mettre en ligne";
  assert.equal(urgence(decoderOrdre(b({ ...base, emergency: { reason: raison, not_before: 1600 } })))?.carence, 600);
  assert.equal(urgence(decoderOrdre(b({ ...base, expires_at: 1000 + 900, emergency: { reason: raison, not_before: 1000 } })))?.carence, 0, "carence nulle permise (D261)");
  for (const mauvais of [
    { ...base, emergency: { reason: "court", not_before: 1600 } },
    { ...base, emergency: { reason: "         x          ", not_before: 1600 } },
    { ...base, emergency: { reason: "x".repeat(301), not_before: 1600 } },
    { ...base, emergency: { reason: "ligne\u0007 sonnerie ici", not_before: 1600 } },
    { ...base, emergency: { reason: raison, not_before: 999 } }, // avant issued_at
    { ...base, expires_at: 1000 + 86401 + 60, emergency: { reason: raison, not_before: 1000 + 86401 } }, // carence > 24 h
    { ...base, expires_at: 1600 + 3601, emergency: { reason: raison, not_before: 1600 } }, // fenêtre > 1 h
    { ...base, expires_at: 1600, emergency: { reason: raison, not_before: 1600 } }, // fenêtre vide
    { ...base, deferred: true, emergency: { reason: raison, not_before: 1600 } },
    { ...base, action: "core.procedure.run", steps: [{ action: "x", params: {} }], emergency: { reason: raison, not_before: 1600 } },
    { ...base, action: "core.space.close", emergency: { reason: raison, not_before: 1600 } },
    { ...base, emergency: { reason: raison, not_before: 1600, extra: true } },
    { ...base, emergency: { reason: raison } },
  ]) {
    assert.throws(() => decoderOrdre(b(mauvais)), OrdreIllisible, JSON.stringify(mauvais).slice(0, 100));
  }
});

test("phases : planifié, retenu, annulé ; pièces jointes signées seulement dans la console", () => {
  const vue = (statut: string) => ({ statut, expire_le: 9e9, signee_par_moi: true, refus: null }) as unknown as OrdreVue;
  assert.equal(phase(vue("scheduled")), "planifie");
  assert.equal(phase(vue("retenu")), "retenu");
  assert.equal(phase(vue("cancelled")), "annule");
  // Révision de D92 : la politique jointe (core.policy.set) et le lot de variables (core.secrets.apply) ne sont
  // signés que par leur empreinte ; le téléphone ne relit pas la pièce : il ne les signe pas.
  const base = { v: 1, id: "ord_0123456789abcdef", agent: "a", project: "p", env: "production", issued_at: 100, expires_at: 400, nonce: "n" };
  const b = (o: unknown) => versB64(utf8(JSON.stringify(o)));
  assert.throws(() => decoderOrdre(b({ ...base, action: "core.policy.set", params: { policy_sha256: "ab".repeat(32) } })), /console/);
  assert.throws(() => decoderOrdre(b({ ...base, action: "core.secrets.apply", params: { service: "api", batch: "ab".repeat(32) } })), /console/);
  assert.equal(decoderOrdre(b({ ...base, action: "core.freeze.set", params: { until: 1000, reason: "fêtes" } })).action, "core.freeze.set");
});

test("nombre de l'ordre : le bon parmi trois, aucun doublon ni voisin, toujours 10 à 99", () => {
  for (let i = 0; i < 2000; i++) {
    const id = `ord_${randomBytes(12).toString("hex")}`;
    const n = nombreOrdre(id);
    const c = choixNombre(id);
    assert.equal(c.length, 3);
    assert.ok(c.includes(n));
    assert.ok(c.every((x) => x >= 10 && x <= 99));
    assert.ok(c[1] - c[0] >= 3 && c[2] - c[1] >= 3);
    // Même nombre que la console : 10 + SHA-256("kantama/nombre/v1:" + id)[0] mod 90.
    assert.equal(n, 10 + (createHash("sha256").update(`kantama/nombre/v1:${id}`).digest()[0] % 90));
  }
});

test("affichage : titre, commande en lignes, compte à rebours, identifiant court, production", () => {
  assert.equal(titreOrdre("Débloquer un séquestre", { delivery_id: 42, motif: "livraison confirmée" }), "Débloquer un séquestre · 42");
  const argv = commandeAffichee(["python", "-m", "app.ops.sequestres", "release", "--delivery", "{delivery_id}", "--reason", "{motif}"], { delivery_id: 42, motif: "livraison confirmée" });
  assert.deepEqual(lignesCommande(argv), {
    tete: "python -m app.ops.sequestres release",
    options: [
      { cle: "--delivery", valeur: "42" },
      { cle: "--reason", valeur: '"livraison confirmée"' },
    ],
  });
  assert.deepEqual(lignesCommande(["sh", "release"]), { tete: "sh release", options: [] });
  assert.equal(compteARebours(278), "4:38");
  assert.equal(compteARebours(-3), "0:00");
  assert.equal(idCourt("ord_0f6c1d2e8b7a45e1"), "ord_0f6c…45e1");
  assert.ok(estProduction("production") && estProduction("prod-eu") && !estProduction("preproduction"));
});
