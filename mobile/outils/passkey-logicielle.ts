// Passkey LOGICIELLE pour les essais sous Node (jamais dans l'app) : un authentificateur ES256 qui produit
// exactement ce que rend la passkey native du téléphone (react-native-passkey) — attestation « none »,
// drapeaux UP + UV, clientDataJSON avec l'origine de l'app : « android:apk-key-hash:… » sur Android,
// « https://<rp_id> » sur iOS. Même rôle que serveur/tests/outils.py (Passkey).

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { AssertionJson, Authentificateur, CreationJson } from "../lib/client.ts";
import { deB64, joindre, utf8, versB64 } from "../lib/octets.ts";
import type { OptionsInscription } from "../lib/types.ts";

// CBOR minimal (RFC 8949) : entiers, chaînes d'octets, textes, tableaux d'octets, cartes.
function tete(majeur: number, n: number): Uint8Array {
  if (n < 24) return Uint8Array.of((majeur << 5) | n);
  if (n < 256) return Uint8Array.of((majeur << 5) | 24, n);
  if (n < 65536) return Uint8Array.of((majeur << 5) | 25, n >> 8, n & 255);
  return Uint8Array.of((majeur << 5) | 26, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255);
}
type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;
function cbor(x: Cbor): Uint8Array {
  if (typeof x === "number") return x >= 0 ? tete(0, x) : tete(1, -1 - x);
  if (typeof x === "string") {
    const o = utf8(x);
    return joindre(tete(3, o.length), o);
  }
  if (x instanceof Uint8Array) return joindre(tete(2, x.length), x);
  const morceaux: Uint8Array[] = [tete(5, x.size)];
  for (const [k, v] of x) morceaux.push(cbor(k), cbor(v));
  return joindre(...morceaux);
}

const sha = (o: Uint8Array) => new Uint8Array(createHash("sha256").update(o).digest());

export class PasskeyLogicielle implements Authentificateur {
  origine: string;
  id: Uint8Array;
  rpId: string | null = null;
  private prive: KeyObject;
  private publique: KeyObject;
  private compteur = 0;

  constructor(origine: string) {
    this.origine = origine;
    this.id = new Uint8Array(randomBytes(16));
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.prive = privateKey;
    this.publique = publicKey;
  }

  get identifiant(): string {
    return versB64(this.id);
  }

  private client(type: string, defi: Uint8Array): Uint8Array {
    return utf8(JSON.stringify({ type, challenge: versB64(defi), origin: this.origine, crossOrigin: false }));
  }

  async creer(o: OptionsInscription): Promise<CreationJson> {
    this.rpId = o.rp.id;
    const jwk = this.publique.export({ format: "jwk" });
    const cose = cbor(new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, deB64(jwk.x as string)], [-3, deB64(jwk.y as string)]]));
    const auth = joindre(sha(utf8(o.rp.id)), Uint8Array.of(0x45), new Uint8Array(4), new Uint8Array(16), Uint8Array.of(0, this.id.length), this.id, cose);
    const att = cbor(new Map<Cbor, Cbor>([["fmt", "none"], ["attStmt", new Map()], ["authData", auth]]));
    return {
      id: this.identifiant,
      rawId: this.identifiant,
      type: "public-key",
      response: { clientDataJSON: versB64(this.client("webauthn.create", deB64(o.challenge))), attestationObject: versB64(att), transports: ["internal"] },
      clientExtensionResults: {},
      authenticatorAttachment: "platform",
    };
  }

  async signer(defi: Uint8Array, rpId: string, autorisees: string[] = []): Promise<AssertionJson> {
    if (autorisees.length && !autorisees.includes(this.identifiant)) throw new Error("Aucune passkey autorisée sur cet appareil.");
    this.compteur++;
    const auth = joindre(sha(utf8(rpId)), Uint8Array.of(0x05), Uint8Array.of(0, 0, (this.compteur >> 8) & 255, this.compteur & 255));
    const client = this.client("webauthn.get", defi);
    const sig = new Uint8Array(sign("sha256", joindre(auth, sha(client)), this.prive));
    return {
      id: this.identifiant,
      rawId: this.identifiant,
      type: "public-key",
      response: { clientDataJSON: versB64(client), authenticatorData: versB64(auth), signature: versB64(sig) },
      clientExtensionResults: {},
    };
  }
}
