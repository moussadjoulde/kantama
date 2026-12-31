// Confirmation forte par passkey (serveur : confirmations.py) : un défi à usage unique lié au geste et à sa
// cible ; la session seule ne suffit pas pour approuver un agent, retirer une passkey ou refaire les codes de secours.

import { api } from "./api";
import { obtenirPasskey } from "./webauthn";

export type But =
  | "agent.approbation" | "passkey.retrait" | "codes.regeneration" | "liaison.approbation" | "passkey.reactivation"
  | "membre.approbation" | "membre.retrait" | "membre.reactivation" | "espace.resiliation" | "espace.reouverture"
  | "domaine.activation" | "domaine.arrivee" | "domaine.retrait" | "domaine_principal.arrivee"
  | "sso.configuration" | "passkey.approbation"
  | "scim.jeton" | "projet.retrait";

export async function confirmer(but: But, cible: string): Promise<{ defi_id: string; credential: Record<string, unknown> }> {
  const o = await api.post<{ defi_id: string; options: Record<string, unknown> }>("/v1/confirmations/options", { but, cible });
  return { defi_id: o.defi_id, credential: await obtenirPasskey(o.options) };
}
