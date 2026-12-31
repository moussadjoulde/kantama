"use client";
// Back-office · retours : ce que les clients écrivent depuis « Retours » dans le cadre de la console. Ils restent dans le
// journal chaîné de leur espace ; cet écran les lit tous, les plus récents d'abord, filtrables par espace.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Panneau, PanneauAttente, Titre } from "@/components/planche";
import { date, depuis, lireOperateur, type RetoursOp } from "@/lib/operateur";
import { Messages } from "../communs";

export default function RetoursOperateur() {
  const [v, setV] = useState<RetoursOp | null>(null);
  const [espace, setEspace] = useState("");
  const [erreur, setErreur] = useState<string | null>(null);

  const charger = useCallback((filtre: string) => {
    const q = filtre.trim() ? `?espace=${encodeURIComponent(filtre.trim())}` : "";
    lireOperateur<RetoursOp>(`/v1/operateur/retours${q}`).then(
      (x) => (setV(x), setErreur(null)),
      (e) => setErreur(e instanceof Error ? e.message : String(e)),
    );
  }, []);
  useEffect(() => charger(""), [charger]);

  if (!v) return erreur ? <Messages erreur={erreur} info={null} /> : <PanneauAttente titre="Retours" lignes={6} />;

  return (
    <>
      <Titre h1="Retours" sous="Ce que les clients écrivent depuis « Retours » dans la console · gardé dans le journal de leur espace" />
      <Messages erreur={erreur} info={null} />
      <Panneau titre="Retours reçus" droite={`${v.retours.length} · ${v.sept_jours} sur 7 jours`}>
        <form
          className="op-filtres"
          onSubmit={(e) => {
            e.preventDefault();
            charger(espace);
          }}
        >
          <div className="op-champ">
            <label htmlFor="rt-espace">Espace</label>
            <div className="in-f mono">
              <input id="rt-espace" value={espace} onChange={(e) => setEspace(e.target.value)} placeholder="tous (slug de l'espace)" />
            </div>
          </div>
          <button type="submit" className="bt sec">
            Filtrer
          </button>
        </form>
        {v.retours.length === 0 ? (
          <p className="op-vide">{espace.trim() ? "Aucun retour pour cet espace." : "Aucun retour pour l'instant."}</p>
        ) : (
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Reçu</th>
                  <th>Espace</th>
                  <th>De</th>
                  <th>Message</th>
                </tr>
              </thead>
              <tbody>
                {v.retours.map((x) => (
                  <tr key={`${x.espace}-${x.seq}`}>
                    <td className="t3" title={date(x.at)}>
                      {depuis(x.at)}
                    </td>
                    <td>
                      <span className="mono">{x.espace}</span>
                      {x.espace_nom && x.espace_nom !== x.espace ? <span className="t4"> · {x.espace_nom}</span> : null}
                    </td>
                    <td>{x.par ? <Link href={`/operateur/utilisateurs/${encodeURIComponent(x.par)}`}>{x.nom || x.par}</Link> : (x.nom ?? "—")}</td>
                    <td className="op-msg">{x.texte}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panneau>
    </>
  );
}
