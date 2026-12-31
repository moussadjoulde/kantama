// QR de liaison (console : Appareils › Ajouter un appareil › Lier un téléphone) :
//   kantama://lier?c=<adresse du central, encodée>&t=<ticket XXXX-XXXX-XXXX>
// ou le même chemin en https://<domaine>/lier?… (lien universel). Le téléphone n'accepte un central qu'en
// HTTPS et, si le domaine de l'app est réglé, seulement sur ce domaine (ou un sous-domaine) : un QR
// fabriqué ne peut pas l'envoyer créer sa passkey ailleurs.

export type Lien = { central: string; ticket: string };

const TICKET = /^[2-9A-HJ-NP-Z]{4}-?[2-9A-HJ-NP-Z]{4}-?[2-9A-HJ-NP-Z]{4}$/;

/** Ticket saisi à la main : majuscules, espaces et tirets tolérés. */
export function normaliserTicket(t: string): string | null {
  const brut = t.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[2-9A-HJ-NP-Z]{12}$/.test(brut)) return null;
  return `${brut.slice(0, 4)}-${brut.slice(4, 8)}-${brut.slice(8)}`;
}

/** Adresse du central acceptée ? `domaine` : celui de l'app (KANTAMA_DOMAINE) ; `http` : essais seulement. */
export function centralAccepte(url: string, domaine: string, http = false): string | null {
  const m = /^(https?):\/\/([A-Za-z0-9.-]+)(:\d{1,5})?(\/[^\s?#]*)?$/.exec(url.trim());
  if (!m) return null;
  const [, schema, hote] = m;
  if (schema === "http" && !http) return null;
  const h = hote.toLowerCase();
  if (domaine && h !== domaine.toLowerCase() && !h.endsWith(`.${domaine.toLowerCase()}`)) return null;
  return url.trim().replace(/\/+$/, "");
}

export function lireLien(texte: string, domaine: string, http = false): Lien | null {
  const m = /^(?:kantama:\/\/|https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/)lier\?(.*)$/.exec(texte.trim());
  if (!m) return null;
  const params = new Map<string, string>();
  for (const morceau of m[1].split("&")) {
    const i = morceau.indexOf("=");
    if (i <= 0) continue;
    try {
      params.set(morceau.slice(0, i), decodeURIComponent(morceau.slice(i + 1)));
    } catch {
      return null;
    }
  }
  const central = centralAccepte(params.get("c") ?? "", domaine, http);
  const t = params.get("t") ?? "";
  if (!central || !TICKET.test(t)) return null;
  return { central, ticket: normaliserTicket(t) as string };
}
