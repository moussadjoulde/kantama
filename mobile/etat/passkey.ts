// Passkey NATIVE du téléphone (react-native-passkey 3.6.2, épinglé) : iOS AuthenticationServices, Android
// Credential Manager. Aucune clé ne quitte le téléphone : on ne transmet que la clé publique (liaison) ou
// une signature (assertion). Le défi d'un ordre est celui recalculé sur le téléphone (lib/client.ts).
//
// Origine dans clientDataJSON : iOS → « https://<rp_id> » (domaine associé), Android → « android:apk-key-hash:
// <SHA-256 du certificat> ». Le central (KANTAMA_ORIGINES) et la politique des agents doivent la déclarer.

import { Passkey } from "react-native-passkey";
import type { AssertionJson, Authentificateur, CreationJson } from "@/lib/client.ts";
import { versB64 } from "@/lib/octets.ts";
import type { OptionsInscription } from "@/lib/types.ts";

export class PasskeyAnnulee extends Error {
  constructor() {
    super("Signature annulée sur le téléphone : rien n'a été envoyé.");
  }
}

function traduire(e: unknown): never {
  const code = (e as { error?: string })?.error ?? "";
  if (code === "UserCancelled" || code === "Interrupted") throw new PasskeyAnnulee();
  if (code === "NotSupported") throw new Error("Ce téléphone ne gère pas les passkeys (iOS 16, Android 9 ou plus récents).");
  if (code === "BadConfiguration") throw new Error("Le domaine de Kantama n'autorise pas encore cette app (associated domains / assetlinks.json).");
  if (code === "NoCredentials") throw new Error("Aucune passkey de Kantama sur ce téléphone : liez-le de nouveau depuis la console.");
  throw e instanceof Error ? e : new Error((e as { message?: string })?.message ?? "Passkey refusée.");
}

export const passkeyNative: Authentificateur = {
  async creer(o: OptionsInscription): Promise<CreationJson> {
    try {
      const r = await Passkey.createPlatformKey({
        challenge: o.challenge,
        rp: o.rp,
        user: o.user,
        pubKeyCredParams: o.pubKeyCredParams,
        timeout: o.timeout,
        excludeCredentials: (o.excludeCredentials ?? []).map((x) => ({ id: x.id, type: "public-key" as const })),
        authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "required", requireResidentKey: true, userVerification: "required" },
        attestation: "none",
      });
      return {
        id: r.id,
        rawId: r.rawId || r.id,
        type: "public-key",
        response: { clientDataJSON: r.response.clientDataJSON, attestationObject: r.response.attestationObject, transports: r.response.transports ?? ["internal"] },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    } catch (e) {
      traduire(e);
    }
  },
  async signer(defi: Uint8Array, rpId: string, autorisees: string[] = []): Promise<AssertionJson> {
    try {
      const r = await Passkey.getPlatformKey({
        challenge: versB64(defi),
        rpId,
        timeout: 120_000,
        userVerification: "required",
        allowCredentials: autorisees.map((id) => ({ id, type: "public-key" as const })),
      });
      return {
        id: r.id,
        rawId: r.rawId || r.id,
        type: "public-key",
        response: { clientDataJSON: r.response.clientDataJSON, authenticatorData: r.response.authenticatorData, signature: r.response.signature, userHandle: r.response.userHandle },
        clientExtensionResults: {},
      };
    } catch (e) {
      traduire(e);
    }
  },
};

export function passkeysPrises(): boolean {
  try {
    return Passkey.isSupported();
  } catch {
    return false;
  }
}
