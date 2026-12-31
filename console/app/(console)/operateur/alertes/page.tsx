"use client";
// Back-office V3 · alertes de toute la plateforme (lecture) : ouvertes, résolues ou toutes, filtrables par espace,
// gravité, règle et période. Les alertes se prennent et se résolvent dans l'espace, pas d'ici.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { type AlerteOp, date, depuis, lireOperateur, versSecondes } from "@/lib/operateur";
import { Messages } from "../communs";

export default function AlertesOperateur() {
  const [f, setF] = useState({ etat: "ouvertes", espace: "", gravite: "", regle: "", du: "", au: "" });
  const [lignes, setLignes] = useState<AlerteOp[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);

  const charger = useCallback(() => {
    setLignes(null);
    const p = new URLSearchParams({ etat: f.etat, espace: f.espace.trim(), gravite: f.gravite, regle: f.regle.trim() });
    const du = versSecondes(f.du);
    const au = versSecondes(f.au);
    if (du) p.set("du", String(du));
    if (au) p.set("au", String(au + 86399));
    lireOperateur<{ alertes: AlerteOp[] }>(`/v1/operateur/alertes?${p}`).then(
      (r) => setLignes(r?.alertes ?? []),
      (e) => setErreur(e instanceof Error ? e.message : String(e)),
    );
  }, [f]);
  useEffect(() => charger(), []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <Titre h1="Alertes" sous="Toute la plateforme · lecture seule (elles se prennent et se résolvent dans l'espace)" />
      <form className="op-filtres" onSubmit={(e) => (e.preventDefault(), charger())}>
        <div className="op-champ">
          <label htmlFor="al-etat">État</label>
          <select id="al-etat" value={f.etat} onChange={(e) => setF({ ...f, etat: e.target.value })}>
            <option value="ouvertes">ouvertes</option>
            <option value="resolues">résolues</option>
            <option value="toutes">toutes</option>
          </select>
        </div>
        <div className="op-champ">
          <label htmlFor="al-esp">Espace (adresse)</label>
          <div className="in-f mono">
            <input id="al-esp" value={f.espace} onChange={(e) => setF({ ...f, espace: e.target.value })} />
          </div>
        </div>
        <div className="op-champ">
          <label htmlFor="al-grav">Gravité</label>
          <select id="al-grav" value={f.gravite} onChange={(e) => setF({ ...f, gravite: e.target.value })}>
            <option value="">toutes</option>
            <option value="alerte">alerte</option>
            <option value="panne">panne</option>
          </select>
        </div>
        <div className="op-champ">
          <label htmlFor="al-regle">Règle</label>
          <div className="in-f mono">
            <input id="al-regle" value={f.regle} onChange={(e) => setF({ ...f, regle: e.target.value })} placeholder="agent, sonde, derive…" />
          </div>
        </div>
        <div className="op-champ">
          <label htmlFor="al-du">Du</label>
          <div className="in-f">
            <input id="al-du" type="date" value={f.du} onChange={(e) => setF({ ...f, du: e.target.value })} />
          </div>
        </div>
        <div className="op-champ">
          <label htmlFor="al-au">Au</label>
          <div className="in-f">
            <input id="al-au" type="date" value={f.au} onChange={(e) => setF({ ...f, au: e.target.value })} />
          </div>
        </div>
        <button type="submit" className="bt sec">
          <Icone nom="filter" />
          Filtrer
        </button>
      </form>
      <Messages erreur={erreur} info={null} />
      {!lignes ? (
        <PanneauAttente titre="Alertes" />
      ) : (
        <Panneau titre="Alertes" droite={String(lignes.length)}>
          {lignes.length === 0 ? (
            <p className="op-vide">Aucune alerte ne correspond.</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Ouverte</th>
                    <th>Espace</th>
                    <th>Alerte</th>
                    <th>Règle</th>
                    <th>État</th>
                    <th>Prise par</th>
                  </tr>
                </thead>
                <tbody>
                  {lignes.map((a) => (
                    <tr key={a.id}>
                      <td className="t3">{date(a.ouverte_le)}</td>
                      <td>
                        <Link href={`/operateur/espaces/${encodeURIComponent(a.espace_id)}`}>{a.espace}</Link>
                        {a.projet ? <span className="t4"> · {a.projet}</span> : null}
                      </td>
                      <td>{a.titre}</td>
                      <td className="mono">{a.regle}</td>
                      <td>
                        {a.resolue_le ? `résolue ${depuis(a.resolue_le)}` : <Etat ton={a.gravite === "panne" ? "panne" : "alerte"}>{a.gravite}</Etat>}
                      </td>
                      <td>{a.prise_par ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panneau>
      )}
    </>
  );
}
