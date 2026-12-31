"use client";
// Lot 6 : tableau des coûts, par projet, plateforme et mois. Chaque chiffre porte sa source :
// « API » (lu par l'agent dans l'API de facturation du fournisseur, avec son jeton) ou « saisi » (coût
// mensuel fixe saisi dans la console). Rien n'est estimé ni converti : un total ne s'additionne que dans
// une même devise, et une devise absente de la réponse de l'API reste absente.

import { LogoPlateforme, NOMS_PLATEFORMES } from "@/components/Plateforme";
import type { CoutsVue, LigneCout } from "@/lib/api";
import { date, ilYA } from "@/lib/ordre";

const MOIS = new Intl.DateTimeFormat("fr-FR", { month: "short", year: "numeric", timeZone: "UTC" });
const NOMBRE = new Intl.NumberFormat("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function libelleMois(m: string): string {
  return MOIS.format(new Date(`${m}-01T00:00:00Z`));
}

/** Montant exact (chaîne du central, deux décimales) et devise telle que fournie. */
export function montant(v: string, devise: string): string {
  return `${NOMBRE.format(Number(v))} ${devise || "(devise non fournie)"}`;
}

function Source({ l }: { l: LigneCout }) {
  if (l.source === "api") {
    return (
      <span className="cu-src" title={l.releve_le ? `relevé le ${date(l.releve_le)}` : undefined}>
        API · lu {ilYA(l.releve_le)}
      </span>
    );
  }
  return (
    <span className="cu-src" title={l.saisi_le ? `saisi le ${date(l.saisi_le)}` : undefined}>
      saisi{l.saisi_par ? ` · ${l.saisi_par}` : ""}
    </span>
  );
}

export function TableauCouts({ v, parProjet }: { v: CoutsVue; parProjet: boolean }) {
  const groupes = parProjet ? v.projets.map((p) => [p, v.lignes.filter((l) => l.projet === p)] as const).filter(([, l]) => l.length) : [["", v.lignes] as const];
  const devises = [...new Set(Object.values(v.totaux).flatMap((t) => Object.keys(t)))].sort();
  return (
    <table className="tb cu-tb">
      <thead>
        <tr>
          <th>Poste</th>
          <th>Source</th>
          {v.mois.map((m) => (
            <th key={m} className="num">
              {libelleMois(m)}
              {m === v.mois_courant ? " · en cours" : ""}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {groupes.map(([projet, lignes]) => (
          <Groupe key={projet || "_"} projet={projet} lignes={lignes} mois={v.mois} />
        ))}
        {devises.map((d) => (
          <tr key={d} className="cu-tot" data-total={d || "aucune"}>
            <td>Total {d || "sans devise"}</td>
            <td />
            {v.mois.map((m) => (
              <td key={m} className={`num${v.totaux[m]?.[d] ? "" : " vide"}`}>
                {v.totaux[m]?.[d] ? montant(v.totaux[m][d], d) : "—"}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Groupe({ projet, lignes, mois }: { projet: string; lignes: readonly LigneCout[]; mois: string[] }) {
  return (
    <>
      {projet ? (
        <tr className="cu-pj">
          <td colSpan={2 + mois.length}>{projet}</td>
        </tr>
      ) : null}
      {lignes.map((l) => (
        <tr key={`${l.projet}/${l.source}/${l.saisi_id ?? l.connecteur}/${l.devise}`} data-ligne={l.libelle} data-source={l.source}>
          <td>
            <span className="cu-li">
              <LogoPlateforme id={l.plateforme} />
              {l.libelle}
            </span>
            <span className="cu-de">
              {NOMS_PLATEFORMES[l.plateforme] ?? l.plateforme}
              {l.connecteur ? ` · connecteur ${l.connecteur}` : ""}
            </span>
          </td>
          <td>
            <Source l={l} />
          </td>
          {mois.map((m) => (
            <td key={m} className={`num${l.montants[m] ? "" : " vide"}`} title={l.details[m] || undefined}>
              {l.montants[m] ? montant(l.montants[m], l.devise) : "—"}
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

/** Ce que la page ne peut pas chiffrer, et pourquoi : jamais un chiffre inventé à la place. */
export function NotesCouts({ v }: { v: CoutsVue }) {
  return (
    <div className="cu-notes">
      {v.connecteurs.map((c) => (
        <p key={`${c.projet}/${c.name}`} className="gb-nt" data-connecteur={c.name}>
          <LogoPlateforme id={c.provider} />
          <span>
            <span className="mono">{c.name}</span> ({NOMS_PLATEFORMES[c.provider]}) :{" "}
            {c.costs_mode === "api"
              ? !c.token_set
                ? "coûts lus par API dès que son jeton sera saisi"
                : c.costs_error
                  ? `API de facturation en échec : ${c.costs_error} (aucun chiffre affiché à la place)`
                  : c.costs_at
                    ? `coûts lus par l'API de facturation ${ilYA(c.costs_at)}`
                    : "coûts pas encore lus"
              : "pas d'API de coûts prise en charge : saisissez son coût mensuel fixe s'il en a un"}
          </span>
        </p>
      ))}
      <p className="gb-nt">
        <span>
          Mois en UTC. Les montants lus par API sont ceux que le fournisseur rend, dans sa devise ; un coût saisi compte le même montant chaque mois de sa période,
          jamais au-delà du mois en cours. Aucune conversion de devise.
        </span>
      </p>
    </div>
  );
}
