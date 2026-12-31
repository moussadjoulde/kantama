// Variables et secrets chiffrés de bout en bout (lot 5), avec WebCrypto seulement.
//
// La console ne chiffre que pour une clé publique ANNONCÉE ET SIGNÉE par l'identité Ed25519 de l'agent
// du projet, dont l'empreinte (16 caractères) a été comparée à l'enrôlement. Chaque valeur est scellée
// pour cette clé (ECDH P-256 éphémère, HKDF-SHA256, AES-256-GCM) et attachée à SA variable (agent,
// projet, environnement, service, nom en données associées). Le central ne voit que des chiffrés ; la
// console elle-même ne peut plus relire une valeur après coup : seule la clé privée de l'agent l'ouvre.
// Format : docs/protocole-central-agent.md §10 ; vecteurs partagés avec l'agent : spec/vecteurs/secrets-v1.json.

import { deB64, hex, versB64 } from "./b64.ts";

export const DOMAINE_CLE = "kantama/cle-chiffrement/v1";
export const DOMAINE_SECRET = "kantama/secret/v1";
export const ALGORITHME = "P256-HKDF-SHA256-A256GCM";
/** Octets d'une valeur en clair : une ligne d'un fichier de variables. */
export const VALEUR_MAX = 4096;
export const CHANGEMENTS_MAX = 100;

const enc = new TextEncoder();

function octets(n: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new ArrayBuffer(n));
}

function joindre(...morceaux: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = octets(morceaux.reduce((n, m) => n + m.length, 0));
  let i = 0;
  for (const m of morceaux) {
    out.set(m, i);
    i += m.length;
  }
  return out;
}

function texte(t: string): Uint8Array<ArrayBuffer> {
  return joindre(enc.encode(t));
}

export async function sha256(b: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", b));
}

/** Empreinte d'une identité d'agent : 8 premiers octets de SHA-256(clé Ed25519 brute), en hexadécimal. */
export async function empreinteIdentite(pub: Uint8Array<ArrayBuffer>): Promise<string> {
  return hex((await sha256(pub)).slice(0, 8));
}

export type AnnonceCle = { v: number; agent: string; alg: string; key_id: string; public_key: string };
/** Clé de chiffrement d'un agent, vérifiée : prête à sceller. */
export type CleAgent = { annonce: AnnonceCle; publique: Uint8Array<ArrayBuffer>; cle: CryptoKey; empreinte: string };

export class CleNonVerifiee extends Error {}

/** Vérifie l'annonce de la clé de chiffrement d'un agent avant de s'en servir :
 *  1. la clé d'identité fournie a bien l'empreinte attendue (celle comparée à l'enrôlement) ;
 *  2. elle a signé ces octets sous le domaine kantama/cle-chiffrement/v1 ;
 *  3. l'annonce désigne cet agent, et son identifiant correspond à la clé publique. */
export async function verifierAnnonce(annonce: { octets: string; signature: string }, identiteB64: string, empreinteAttendue: string): Promise<CleAgent> {
  const identite = deB64(identiteB64);
  if (identite.length !== 32) throw new CleNonVerifiee("Clé d'identité de l'agent invalide.");
  const empreinte = await empreinteIdentite(identite);
  if (empreinte !== empreinteAttendue) throw new CleNonVerifiee("La clé d'identité ne correspond pas à l'empreinte de l'agent.");
  const brut = deB64(annonce.octets);
  let ok = false;
  try {
    const verif = await crypto.subtle.importKey("raw", identite, { name: "Ed25519" }, false, ["verify"]);
    ok = await crypto.subtle.verify({ name: "Ed25519" }, verif, deB64(annonce.signature), joindre(texte(DOMAINE_CLE), new Uint8Array([0]), brut));
  } catch {
    throw new CleNonVerifiee("Ce navigateur ne sait pas vérifier une signature Ed25519 : mettez-le à jour.");
  }
  if (!ok) throw new CleNonVerifiee("La clé de chiffrement n'est pas signée par l'agent : n'y chiffrez rien.");
  const a = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(brut)) as AnnonceCle;
  if (a.v !== 1 || a.alg !== ALGORITHME || a.agent !== empreinte) throw new CleNonVerifiee("Annonce de clé incohérente.");
  const publique = deB64(a.public_key);
  if (publique.length !== 65 || publique[0] !== 4 || hex((await sha256(publique)).slice(0, 8)) !== a.key_id) throw new CleNonVerifiee("Clé de chiffrement incohérente.");
  const cle = await crypto.subtle.importKey("raw", publique, { name: "ECDH", namedCurve: "P-256" }, true, []);
  return { annonce: a, publique, cle, empreinte };
}

export type Contexte = { agent: string; projet: string; env: string; service: string; nom: string };

export function donneesAssociees(c: Contexte): Uint8Array<ArrayBuffer> {
  return texte([DOMAINE_SECRET, c.agent, c.projet, c.env, c.service, c.nom].join("\u0000"));
}

/** Scelle une valeur pour la clé de l'agent : 0x01 ‖ clé éphémère (65) ‖ nonce (12) ‖ chiffré ‖ étiquette (16). */
export async function sceller(cle: CleAgent, c: Contexte, valeur: string): Promise<Uint8Array<ArrayBuffer>> {
  const eph = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const ephPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const partage = await crypto.subtle.deriveBits({ name: "ECDH", public: cle.cle }, eph.privateKey, 256);
  const hk = await crypto.subtle.importKey("raw", partage, "HKDF", false, ["deriveKey"]);
  const aes = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: joindre(ephPub, cle.publique), info: texte(DOMAINE_SECRET) },
    hk,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const nonce = crypto.getRandomValues(octets(12));
  const chiffre = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: donneesAssociees(c) }, aes, texte(valeur)));
  return joindre(new Uint8Array([1]), ephPub, nonce, chiffre);
}

/** Nom de variable : lettres ASCII, chiffres, « _ », pas de chiffre en tête ; KANTAMA_ est réservé. */
export function erreurNom(n: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(n)) return "Lettres, chiffres et « _ », sans chiffre en tête (128 caractères au plus).";
  if (/^KANTAMA_/i.test(n)) return "Le préfixe KANTAMA_ est réservé à l'agent.";
  return null;
}

/** Valeur : une ligne d'un fichier de variables (4 096 octets, ni retour à la ligne ni caractère de contrôle). */
export function erreurValeur(v: string): string | null {
  if (v === "") return "Valeur vide : supprimez plutôt la variable.";
  if (enc.encode(v).length > VALEUR_MAX) return `Plus de ${VALEUR_MAX} octets.`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(v)) return "Une seule ligne, sans caractère de contrôle (encodez en base64 une clé sur plusieurs lignes).";
  return null;
}

export type Changement = { name: string; op: "set" | "unset"; value?: string };
export type Lot = { v: number; agent: string; project: string; env: string; service: string; key_id: string; base: number; changes: Changement[] };

/** Octets exacts du lot : JSON compact, clés dans un ordre fixe (l'ordre signé en porte le SHA-256). */
export function octetsLot(l: Omit<Lot, "v">): Uint8Array<ArrayBuffer> {
  const changes = l.changes.map((c) => (c.op === "set" ? { name: c.name, op: c.op, value: c.value } : { name: c.name, op: c.op }));
  return texte(JSON.stringify({ v: 1, agent: l.agent, project: l.project, env: l.env, service: l.service, key_id: l.key_id, base: l.base, changes }));
}

export async function empreinteLot(b: Uint8Array<ArrayBuffer>): Promise<string> {
  return hex(await sha256(b));
}

export type Saisie = { nom: string; op: "set" | "unset"; valeur?: string };

/** Chiffre les valeurs saisies et construit le lot. Les valeurs en clair ne sortent pas de cette fonction. */
export async function chiffrerLot(cle: CleAgent, cible: { projet: string; env: string; service: string; base: number }, saisies: Saisie[]): Promise<{ octets: Uint8Array<ArrayBuffer>; empreinte: string }> {
  if (saisies.length === 0 || saisies.length > CHANGEMENTS_MAX) throw new Error(`De 1 à ${CHANGEMENTS_MAX} changements par lot.`);
  const changes: Changement[] = [];
  for (const s of [...saisies].sort((a, b) => (a.nom < b.nom ? -1 : a.nom > b.nom ? 1 : 0))) {
    const e = erreurNom(s.nom) ?? (s.op === "set" ? erreurValeur(s.valeur ?? "") : null);
    if (e) throw new Error(`${s.nom} : ${e}`);
    if (s.op === "unset") changes.push({ name: s.nom, op: "unset" });
    else {
      const sc = await sceller(cle, { agent: cle.empreinte, projet: cible.projet, env: cible.env, service: cible.service, nom: s.nom }, s.valeur!);
      changes.push({ name: s.nom, op: "set", value: versB64(sc) });
    }
  }
  const o = octetsLot({ agent: cle.empreinte, project: cible.projet, env: cible.env, service: cible.service, key_id: cle.annonce.key_id, base: cible.base, changes });
  return { octets: o, empreinte: await empreinteLot(o) };
}

/** Relit un lot (relecture et second appareil) : on n'affiche que ce qu'on a vérifié dans ses octets. */
export function decoderLot(b64: string): Lot {
  const l = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(deB64(b64))) as Lot;
  if (l.v !== 1 || !Array.isArray(l.changes)) throw new Error("Lot illisible.");
  return l;
}
