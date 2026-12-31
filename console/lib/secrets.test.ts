// Essais de lib/secrets.ts contre les vecteurs partagés avec l'agent (spec/vecteurs/secrets-v1.json).
//   pnpm test     (node --test, WebCrypto de Node : mêmes algorithmes que le navigateur)

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deB64, versB64 } from "./b64.ts";
import { chiffrerLot, CleNonVerifiee, decoderLot, donneesAssociees, DOMAINE_SECRET, empreinteLot, erreurNom, erreurValeur, octetsLot, verifierAnnonce, type Changement, type Contexte } from "./secrets.ts";

const V = JSON.parse(readFileSync(new URL("../../spec/vecteurs/secrets-v1.json", import.meta.url), "utf-8"));

/** Ouvre une valeur scellée avec la clé privée d'essai (ce que fait l'agent, en Go). */
async function ouvrir(scelle: Uint8Array<ArrayBuffer>, c: Contexte): Promise<string> {
  const pub = deB64(V.cle_publique);
  const jwk = { kty: "EC", crv: "P-256", x: versB64(pub.slice(1, 33)), y: versB64(pub.slice(33)), d: versB64(Buffer.from(V.cle_scalaire, "hex")) };
  const prive = await crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const eph = await crypto.subtle.importKey("raw", scelle.slice(1, 66), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const partage = await crypto.subtle.deriveBits({ name: "ECDH", public: eph }, prive, 256);
  const hk = await crypto.subtle.importKey("raw", partage, "HKDF", false, ["deriveKey"]);
  const sel = new Uint8Array(130);
  sel.set(scelle.slice(1, 66), 0);
  sel.set(pub, 65);
  const aes = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: sel, info: new TextEncoder().encode(DOMAINE_SECRET) }, hk, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const clair = await crypto.subtle.decrypt({ name: "AES-GCM", iv: scelle.slice(66, 78), additionalData: donneesAssociees(c) }, aes, scelle.slice(78));
  return new TextDecoder().decode(clair);
}

test("annonce de l'agent vérifiée (signature Ed25519, empreinte, identifiant de clé)", async () => {
  const cle = await verifierAnnonce(V.annonce, V.identite_publique, V.empreinte);
  assert.equal(cle.annonce.key_id, V.key_id);
  assert.equal(versB64(cle.publique), V.cle_publique);
});

test("annonce refusée : autre empreinte, signature modifiée, clé publique substituée", async () => {
  await assert.rejects(verifierAnnonce(V.annonce, V.identite_publique, "0000000000000000"), CleNonVerifiee);
  const sig = deB64(V.annonce.signature);
  sig[0] ^= 1;
  await assert.rejects(verifierAnnonce({ octets: V.annonce.octets, signature: versB64(sig) }, V.identite_publique, V.empreinte), CleNonVerifiee);
  const texte = new TextDecoder().decode(deB64(V.annonce.octets)).replace(V.cle_publique.slice(0, 8), "BAAAAAAA");
  await assert.rejects(verifierAnnonce({ octets: versB64(new TextEncoder().encode(texte)), signature: V.annonce.signature }, V.identite_publique, V.empreinte), CleNonVerifiee);
});

test("les valeurs scellées des vecteurs s'ouvrent avec la clé de l'agent", async () => {
  for (const v of V.valeurs) assert.equal(await ouvrir(deB64(v.scelle), v.contexte), v.clair);
  await assert.rejects(ouvrir(deB64(V.invalides[0].scelle), V.invalides[0].contexte));
});

test("lot : octets identiques aux vecteurs (empreinte signée par l'ordre)", async () => {
  const o = octetsLot({ agent: V.empreinte, project: "kaloum-shop", env: "production", service: "api_payment", key_id: V.key_id, base: 0, changes: V.lot.changes as Changement[] });
  assert.equal(versB64(o), V.lot.octets);
  assert.equal(await empreinteLot(o), V.lot.empreinte);
  assert.equal(decoderLot(V.lot.octets).changes.length, 4);
});

test("chiffrerLot : chaque valeur scellée pour sa variable, rien en clair dans le lot", async () => {
  const cle = await verifierAnnonce(V.annonce, V.identite_publique, V.empreinte);
  const secret = "mot-de-passe-très-secret-42";
  const { octets, empreinte } = await chiffrerLot(cle, { projet: "kaloum-shop", env: "preproduction", service: "web", base: 3 }, [
    { nom: "Z_SECRET", op: "set", valeur: secret },
    { nom: "A_ANCIENNE", op: "unset" },
  ]);
  const texte = new TextDecoder().decode(octets);
  assert.ok(!texte.includes(secret) && !texte.includes(Buffer.from(secret).toString("base64")));
  assert.equal(empreinte, await empreinteLot(octets));
  const l = decoderLot(versB64(octets));
  assert.deepEqual(l.changes.map((c) => `${c.name}:${c.op}`), ["A_ANCIENNE:unset", "Z_SECRET:set"]);
  assert.equal(l.base, 3);
  assert.equal(l.key_id, V.key_id);
  const ctx = { agent: V.empreinte, projet: "kaloum-shop", env: "preproduction", service: "web", nom: "Z_SECRET" };
  assert.equal(await ouvrir(deB64(l.changes[1].value!), ctx), secret);
  // Déplacé vers une autre variable, il ne s'ouvre plus.
  await assert.rejects(ouvrir(deB64(l.changes[1].value!), { ...ctx, nom: "AUTRE" }));
});

test("noms et valeurs refusés comme par l'agent", () => {
  for (const n of ["1A", "A-B", "KANTAMA_ORDRE", "kantama_x", "", "É"]) assert.notEqual(erreurNom(n), null, n);
  assert.equal(erreurNom("DATABASE_URL"), null);
  for (const v of ["", "a\nb", "a\rb", "a\u0000b", "x".repeat(4097)]) assert.notEqual(erreurValeur(v), null, JSON.stringify(v));
  assert.equal(erreurValeur("a\tb é 🌍"), null);
});
