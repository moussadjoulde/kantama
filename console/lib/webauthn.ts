// Passkeys : conversion entre le JSON du central (py_webauthn) et l'API navigator.credentials.
// Aucune clé ne quitte l'appareil : on ne transmet que la clé publique (inscription) ou une signature.

import { deB64, versB64 } from "./b64";

type Json = Record<string, unknown>;

export class PasskeyAnnulee extends Error {
  constructor() {
    super("Signature annulée sur l'appareil.");
  }
}

function traduire(e: unknown): never {
  if (e instanceof DOMException && (e.name === "NotAllowedError" || e.name === "AbortError")) throw new PasskeyAnnulee();
  if (e instanceof DOMException && e.name === "InvalidStateError") throw new Error("Cette passkey est déjà enregistrée sur cet appareil.");
  if (e instanceof DOMException && e.name === "SecurityError") throw new Error("Ce domaine n'est pas autorisé pour les passkeys de Kantama.");
  throw e instanceof Error ? e : new Error(String(e));
}

export function passkeysDisponibles(): boolean {
  return typeof window !== "undefined" && "PublicKeyCredential" in window && !!navigator.credentials;
}

/** Inscription : options du central → réponse JSON attendue par /verifier. */
export async function creerPasskey(options: Json): Promise<Json> {
  const o = options as {
    challenge: string; rp: PublicKeyCredentialRpEntity; user: { id: string; name: string; displayName: string };
    pubKeyCredParams: PublicKeyCredentialParameters[]; timeout?: number; excludeCredentials?: { id: string; type: "public-key"; transports?: AuthenticatorTransport[] }[];
    authenticatorSelection?: AuthenticatorSelectionCriteria; attestation?: AttestationConveyancePreference;
  };
  let c: PublicKeyCredential;
  try {
    c = (await navigator.credentials.create({
      publicKey: {
        challenge: deB64(o.challenge),
        rp: o.rp,
        user: { id: deB64(o.user.id), name: o.user.name, displayName: o.user.displayName },
        pubKeyCredParams: o.pubKeyCredParams,
        timeout: o.timeout,
        excludeCredentials: (o.excludeCredentials ?? []).map((x) => ({ ...x, id: deB64(x.id) })),
        authenticatorSelection: o.authenticatorSelection,
        attestation: o.attestation ?? "none",
      },
    })) as PublicKeyCredential;
  } catch (e) {
    traduire(e);
  }
  const r = c.response as AuthenticatorAttestationResponse;
  return {
    id: c.id,
    rawId: versB64(c.rawId),
    type: c.type,
    response: {
      clientDataJSON: versB64(r.clientDataJSON),
      attestationObject: versB64(r.attestationObject),
      transports: typeof r.getTransports === "function" ? r.getTransports() : [],
    },
    clientExtensionResults: c.getClientExtensionResults(),
    authenticatorAttachment: c.authenticatorAttachment,
  };
}

/** Assertion sur un défi donné (connexion, ou défi d'ordre = SHA-256(domaine ‖ 0 ‖ octets)). */
export async function signerDefi(defi: Uint8Array<ArrayBuffer>, rpId?: string, autorisees: string[] = [], hints?: string[]): Promise<Json> {
  let c: PublicKeyCredential;
  try {
    c = (await navigator.credentials.get({
      publicKey: {
        challenge: defi,
        rpId,
        userVerification: "required",
        timeout: 120_000,
        allowCredentials: autorisees.map((id) => ({ id: deB64(id), type: "public-key" as const })),
        // Indice WebAuthn (« hybrid » : téléphone ; « security-key ») : oriente seulement la fenêtre du système.
        ...(hints?.length ? ({ hints } as Record<string, unknown>) : {}),
      },
    })) as PublicKeyCredential;
  } catch (e) {
    traduire(e);
  }
  const r = c.response as AuthenticatorAssertionResponse;
  return {
    id: c.id,
    rawId: versB64(c.rawId),
    type: c.type,
    response: {
      clientDataJSON: versB64(r.clientDataJSON),
      authenticatorData: versB64(r.authenticatorData),
      signature: versB64(r.signature),
      userHandle: r.userHandle ? versB64(r.userHandle) : undefined,
    },
    clientExtensionResults: c.getClientExtensionResults(),
    authenticatorAttachment: c.authenticatorAttachment,
  };
}

/** Connexion : options du central (défi aléatoire). */
export async function obtenirPasskey(options: Json): Promise<Json> {
  const o = options as { challenge: string; rpId?: string; allowCredentials?: { id: string }[]; hints?: string[] };
  return signerDefi(deB64(o.challenge), o.rpId, (o.allowCredentials ?? []).map((x) => x.id), o.hints);
}
