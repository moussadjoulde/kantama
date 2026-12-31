"use client";
// Back-office opérateur · journal : recherche avancée (V3) dans les journaux chaînés de tous les espaces — espace,
// compte, type (début), période, texte — et export CSV du résultat filtré. Lu seulement : rien n'y est jamais modifié.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Panneau, PanneauAttente, Titre } from "@/components/planche";
import { date, type EvenementRecherche, lireOperateur, versSecondes } from "@/lib/operateur";
import { Messages } from "../communs";

export default function JournalOperateur() {
  const [f, setF] = useState({ operateur_seul: true, type: "", espace: "", utilisateur: "", texte: "", du: "", au: "" });
  const [lignes, setLignes] = useState<EvenementRecherche[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);

  const parametres = useCallback(() => {
    const p = new URLSearchParams({
      operateur_seul: String(f.operateur_seul), type: f.type.trim(), espace: f.espace.trim(), utilisateur: f.utilisateur.trim(), texte: f.texte.trim(),
    });
    const du = versSecondes(f.du);
    const au = versSecondes(f.au);
    if (du) p.set("du", String(du));
    if (au) p.set("au", String(au + 86399));
    return p;
  }, [f]);

  const charger = useCallback(() => {
    setLignes(null);
    setErreur(null);
    lireOperateur<{ evenements: EvenementRecherche[] }>(`/v1/operateur/journal/recherche?${parametres()}`).then(
      (r) => setLignes(r?.evenements ?? []),
      (e) => setErreur(e instanceof Error ? e.message : String(e)),
    );
  }, [parametres]);
  useEffect(() => charger(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const champ = (cle: "type" | "espace" | "utilisateur" | "texte" | "du" | "au", libelle: string, place = "", type = "text") => (
    <div className="op-champ">
      <label htmlFor={`jr-${cle}`}>{libelle}</label>
      <div className={`in-f${type === "text" ? " mono" : ""}`}>
        <input id={`jr-${cle}`} type={type} value={f[cle]} placeholder={place} onChange={(e) => setF({ ...f, [cle]: e.target.value })} />
      </div>
    </div>
  );

  return (
    <>
      <Titre h1="Journal" sous="Recherche dans les journaux chaînés de tous les espaces · 300 premiers résultats (l'export va jusqu'à 20 000)" />
      <form className="op-filtres" onSubmit={(e) => (e.preventDefault(), charger())}>
        {champ("type", "Type (début)", "operateur.espace")}
        {champ("espace", "Espace (adresse)", "strack")}
        {champ("utilisateur", "Compte (identifiant)", "usr_…")}
        {champ("texte", "Texte", "motif, adresse…")}
        {champ("du", "Du", "", "date")}
        {champ("au", "Au", "", "date")}
        <label className="t3" style={{ display: "inline-flex", gap: 6, alignItems: "center", paddingBottom: 8 }}>
          <input type="checkbox" checked={f.operateur_seul} onChange={(e) => setF({ ...f, operateur_seul: e.target.checked })} />
          Gestes d&apos;opérateur seulement
        </label>
        <button type="submit" className="bt sec">
          <Icone nom="filter" />
          Rechercher
        </button>
        <a className="bt sec" href={`/v1/operateur/journal/export.csv?${parametres()}`} download>
          <Icone nom="download" />
          Exporter en CSV
        </a>
      </form>
      <Messages erreur={erreur} info={null} />
      {!lignes ? (
        <PanneauAttente titre="Journal" />
      ) : (
        <Panneau titre="Événements" droite={String(lignes.length)}>
          {lignes.length === 0 ? (
            <p className="op-vide">{f.operateur_seul ? "Aucun geste d'opérateur ne correspond." : "Aucun événement ne correspond."}</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Espace</th>
                    <th>Type</th>
                    <th>Opérateur</th>
                    <th>Détail</th>
                  </tr>
                </thead>
                <tbody>
                  {lignes.map((e) => (
                    <tr key={`${e.espace}-${e.seq}`}>
                      <td className="t3">{date(e.at)}</td>
                      <td>{e.espace}</td>
                      <td className="mono">{e.type}</td>
                      <td className="mono">{e.operateur ?? "—"}</td>
                      <td>
                        <div className="op-resume mono">{e.resume}</div>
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
