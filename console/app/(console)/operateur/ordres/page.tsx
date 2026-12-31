"use client";
// Back-office V3 · ordres de toute la plateforme (métadonnées seulement : jamais les octets signés, les paramètres ni le
// résultat). Un ordre pas encore remis à l'agent peut être BLOQUÉ (abandonné, motif au journal) : il ne partira jamais.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import { date, gesteConfirme, LIBELLE_STATUT_ORDRE, lireOperateur, type OrdreOp, peutAdmin, versSecondes } from "@/lib/operateur";
import { Messages, useRole } from "../communs";

export default function OrdresOperateur() {
  const role = useRole();
  const [f, setF] = useState({ espace: "", projet: "", action: "", statut: "", du: "", au: "" });
  const [lignes, setLignes] = useState<OrdreOp[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [motif, setMotif] = useState("");
  const [occupe, setOccupe] = useState(false);

  const charger = useCallback(() => {
    setLignes(null);
    const p = new URLSearchParams({ espace: f.espace.trim(), projet: f.projet.trim(), action: f.action.trim(), statut: f.statut });
    const du = versSecondes(f.du);
    const au = versSecondes(f.au);
    if (du) p.set("du", String(du));
    if (au) p.set("au", String(au + 86399));
    lireOperateur<{ ordres: OrdreOp[] }>(`/v1/operateur/ordres?${p}`).then(
      (r) => setLignes(r?.ordres ?? []),
      (e) => setErreur(e instanceof Error ? e.message : String(e)),
    );
  }, [f]);
  useEffect(() => charger(), []); // eslint-disable-line react-hooks/exhaustive-deps

  async function bloquer(o: OrdreOp) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme("ordre", o.id, (confirmation) => api.post(`/v1/operateur/ordres/${encodeURIComponent(o.id)}/blocage`, { motif, confirmation }));
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo("Ordre bloqué : il ne sera jamais remis à l'agent.");
      charger();
    }
  }

  const champ = (cle: keyof typeof f, libelle: string, type = "text", place = "") => (
    <div className="op-champ">
      <label htmlFor={`of-${cle}`}>{libelle}</label>
      <div className="in-f">
        <input id={`of-${cle}`} type={type} value={f[cle]} placeholder={place} onChange={(e) => setF({ ...f, [cle]: e.target.value })} />
      </div>
    </div>
  );

  return (
    <>
      <Titre h1="Ordres" sous="Toute la plateforme · métadonnées seulement, jamais le contenu signé · 200 derniers" />
      <form className="op-filtres" onSubmit={(e) => (e.preventDefault(), charger())}>
        {champ("espace", "Espace (adresse)", "text", "strack")}
        {champ("projet", "Projet")}
        {champ("action", "Action (début)", "text", "core.")}
        <div className="op-champ">
          <label htmlFor="of-statut">Statut</label>
          <select id="of-statut" value={f.statut} onChange={(e) => setF({ ...f, statut: e.target.value })}>
            <option value="">tous</option>
            {Object.entries(LIBELLE_STATUT_ORDRE).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>
        {champ("du", "Du", "date")}
        {champ("au", "Au", "date")}
        <button type="submit" className="bt sec">
          <Icone nom="filter" />
          Filtrer
        </button>
      </form>
      <Messages erreur={erreur} info={info} />
      {peutAdmin(role) ? (
        <div className="op-champ" style={{ maxWidth: 420 }}>
          <label htmlFor="op-motif-ordre">Motif de blocage</label>
          <div className="in-f">
            <input id="op-motif-ordre" value={motif} onChange={(e) => setMotif(e.target.value)} placeholder="ordre suspect signalé par le client…" />
          </div>
        </div>
      ) : null}
      {!lignes ? (
        <PanneauAttente titre="Ordres" />
      ) : (
        <Panneau titre="Ordres" droite={String(lignes.length)}>
          {lignes.length === 0 ? (
            <p className="op-vide">Aucun ordre ne correspond.</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Créé</th>
                    <th>Espace</th>
                    <th>Projet</th>
                    <th>Action</th>
                    <th>Statut</th>
                    <th>Signatures</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {lignes.map((o) => (
                    <tr key={o.id}>
                      <td className="t3">{date(o.cree_le)}</td>
                      <td>
                        <Link href={`/operateur/espaces/${encodeURIComponent(o.espace_id)}`}>{o.espace}</Link>
                      </td>
                      <td>
                        {o.projet} · {o.env}
                      </td>
                      <td className="mono">{o.action}</td>
                      <td>{LIBELLE_STATUT_ORDRE[o.statut] ?? o.statut}</td>
                      <td>{o.signatures}</td>
                      <td>
                        {o.bloquable && peutAdmin(role) ? (
                          <button type="button" className="bt danger" disabled={occupe || motif.trim().length < 3} onClick={() => bloquer(o)}>
                            Bloquer
                          </button>
                        ) : null}
                      </td>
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
