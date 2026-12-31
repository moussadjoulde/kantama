// Lot N10 : enregistrements DNS attendus, résolus par l'agent DEPUIS LE SERVEUR. La console ne résout rien elle-même.

export type EnregistrementDNS = {
  name: string; type: "A" | "AAAA" | "CNAME" | "MX" | "TXT" | "NS"; mode: "expect" | "within" | "contains"; expected: string[]; values: string[];
  ok: boolean; error: string | null; missing: string[]; extra: string[];
};
export type VueDNS = { releve: { at: number | null; resolver: string; records: EnregistrementDNS[] } | null; recu_le: number | null };

/** L'attente déclarée, en une phrase. */
export function attente(e: EnregistrementDNS): string {
  if (e.mode === "within") return `dans ${e.expected.join(", ")}`;
  if (e.mode === "contains") return `contient « ${e.expected[0] ?? ""} »`;
  return e.expected.join(", ");
}

/** Ce qui ne va pas, en une phrase (vide si conforme). */
export function ecart(e: EnregistrementDNS): string {
  if (e.ok) return "";
  if (e.error) return e.error;
  const p: string[] = [];
  if (e.missing.length) p.push(`manque ${e.missing.join(", ")}`);
  if (e.extra.length) p.push(`${e.mode === "within" ? "hors des plages" : "en trop"} : ${e.extra.join(", ")}`);
  if (e.mode === "contains") p.push("aucun enregistrement ne contient le texte attendu");
  return p.join(" · ") || "différent de l'attente";
}
