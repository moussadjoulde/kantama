// Génère spec/vecteurs/secrets-v1.json : vecteurs PARTAGÉS entre la console (qui scelle, avec
// lib/secrets.ts et WebCrypto) et l'agent (qui ouvre, en Go). À relancer seulement si le format change :
//
//   node outils/vecteurs_secrets.ts
//
// Les clés sont fixes et publiques : elles ne servent qu'aux essais. L'annonce de clé est signée ici en
// Ed25519 (déterministe) : l'agent doit produire exactement les mêmes octets et la même signature.

import { createECDH, createPrivateKey, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deB64, hex, versB64 } from "../lib/b64.ts";
import { ALGORITHME, DOMAINE_CLE, empreinteIdentite, octetsLot, sceller, verifierAnnonce, type Changement } from "../lib/secrets.ts";

const ICI = dirname(fileURLToPath(import.meta.url));
const SORTIE = join(ICI, "..", "..", "spec", "vecteurs", "secrets-v1.json");

const graine = Buffer.from("4b616e74616d61202d20766563746575727320646520746573742c20707562", "hex"); // 31 octets…
const graineIdentite = Buffer.concat([graine, Buffer.from([0x21])]); // … + 1 = 32 octets
const scalaire = Buffer.from("c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721", "hex");

// Identité Ed25519 (PKCS#8 = préfixe fixe ‖ graine) et sa clé publique.
const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), graineIdentite]);
const priveeId = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
const jwk = priveeId.export({ format: "jwk" }) as { x: string };
const identite = deB64(jwk.x);
const empreinte = await empreinteIdentite(identite);

// Clé d'échange P-256 de l'agent.
const ecdh = createECDH("prime256v1");
ecdh.setPrivateKey(scalaire);
const publique = new Uint8Array(ecdh.getPublicKey());
const keyId = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", publique))).slice(0, 16);

const annonce = new TextEncoder().encode(JSON.stringify({ v: 1, agent: empreinte, alg: ALGORITHME, key_id: keyId, public_key: versB64(publique) }));
const signature = sign(null, Buffer.concat([Buffer.from(DOMAINE_CLE), Buffer.from([0]), Buffer.from(annonce)]), priveeId);
const cle = await verifierAnnonce({ octets: versB64(annonce), signature: versB64(signature) }, versB64(identite), empreinte);

const ctx = { agent: empreinte, projet: "kaloum-shop", env: "production", service: "api_payment" };
const valeurs = [
  { nom: "DATABASE_URL", clair: "postgres://app:Tr0ub4dor&3@db:5432/kaloumshop" },
  { nom: "DJOMY_CLIENT_SECRET", clair: "sk_live_vecteur_9f8e7d6c5b4a" },
  { nom: "MESSAGE", clair: "Bonjour, Conakry ! « guillemets » é ü 🌍\tet une tabulation" },
  { nom: "VIDE_SAUF_ESPACE", clair: " " },
];
const scelles = [];
for (const v of valeurs) scelles.push({ contexte: { ...ctx, nom: v.nom }, clair: v.clair, scelle: versB64(await sceller(cle, { ...ctx, nom: v.nom }, v.clair)) });

// Un scellé valide, présenté dans un autre contexte : l'agent doit refuser de l'ouvrir.
const invalides = [
  { raison: "autre nom de variable", contexte: { ...ctx, nom: "AUTRE" }, scelle: scelles[0].scelle },
  { raison: "autre environnement", contexte: { ...ctx, env: "preproduction", nom: "DATABASE_URL" }, scelle: scelles[0].scelle },
  { raison: "autre agent", contexte: { ...ctx, agent: "0000000000000000", nom: "DATABASE_URL" }, scelle: scelles[0].scelle },
  { raison: "octet modifié", contexte: { ...ctx, nom: "DATABASE_URL" }, scelle: versB64(Uint8Array.from(deB64(scelles[0].scelle), (b, i) => (i === 90 ? b ^ 1 : b))) },
];

const changes: Changement[] = [
  { name: "DATABASE_URL", op: "set", value: scelles[0].scelle },
  { name: "DJOMY_CLIENT_SECRET", op: "set", value: scelles[1].scelle },
  { name: "MESSAGE", op: "set", value: scelles[2].scelle },
  { name: "ANCIENNE", op: "unset" },
];
const lot = octetsLot({ agent: empreinte, project: ctx.projet, env: ctx.env, service: ctx.service, key_id: keyId, base: 0, changes });

const vecteurs = {
  description: "Vecteurs partagés du chiffrement des secrets (lot 5) — clés publiques d'essai, à ne jamais utiliser ailleurs. Généré par console/outils/vecteurs_secrets.ts.",
  identite_graine: graineIdentite.toString("hex"),
  identite_publique: versB64(identite),
  empreinte,
  cle_scalaire: scalaire.toString("hex"),
  cle_publique: versB64(publique),
  key_id: keyId,
  annonce: { octets: versB64(annonce), signature: versB64(signature) },
  valeurs: scelles,
  invalides,
  lot: { octets: versB64(lot), empreinte: hex(new Uint8Array(await crypto.subtle.digest("SHA-256", lot))), changes },
};
writeFileSync(SORTIE, JSON.stringify(vecteurs, null, 2) + "\n");
console.log(`écrit : ${SORTIE}`);
