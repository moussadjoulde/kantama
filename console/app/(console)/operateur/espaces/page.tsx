"use client";
// Back-office opérateur · espaces : liste et recherche (adresse ou nom).

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { date, type EspaceLigne, LIBELLE_ETAT_ESPACE, lireOperateur, peutAdmin, TON_ETAT } from "@/lib/operateur";
import { useRole } from "../communs";
import { NouvelEspace } from "./NouvelEspace";

export default function EspacesOperateur() {
  const role = useRole();
  const [q, setQ] = useState("");
  const [lignes, setLignes] = useState<EspaceLigne[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);

  const charger = useCallback((recherche: string) => {
    setErreur(null);
    lireOperateur<{ espaces: EspaceLigne[] }>(`/v1/operateur/espaces?q=${encodeURIComponent(recherche)}`).then(
      (r) => setLignes(r?.espaces ?? []),
      (e) => setErreur(e instanceof Error ? e.message : String(e)),
    );
  }, []);
  useEffect(() => charger(""), [charger]);

  return (
    <>
      <Titre h1="Espaces" sous="Tous les espaces de la plateforme · formule ou forfait, état, membres et agents approuvés" />
      {peutAdmin(role) ? <NouvelEspace onCree={() => charger(q)} /> : null}
      <form className="op-recherche" role="search" onSubmit={(e) => (e.preventDefault(), charger(q))}>
        <div className="in-f">
          <Icone nom="search" />
          <input aria-label="Rechercher un espace (adresse ou nom)" placeholder="Adresse ou nom de l'espace" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <button type="submit" className="bt sec">
          Rechercher
        </button>
      </form>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {!lignes ? (
        <PanneauAttente titre="Espaces" />
      ) : (
        <Panneau titre="Espaces" droite={`${lignes.length}${lignes.length === 200 ? " (200 premiers)" : ""}`}>
          {lignes.length === 0 ? (
            <p className="op-vide">Aucun espace ne correspond.</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Espace</th>
                    <th>Formule</th>
                    <th>État</th>
                    <th>Membres</th>
                    <th>Agents</th>
                    <th>Créé</th>
                  </tr>
                </thead>
                <tbody>
                  {lignes.map((e) => (
                    <tr key={e.id}>
                      <td>
                        <Link href={`/operateur/espaces/${encodeURIComponent(e.id)}`}>{e.slug}</Link>
                        {e.nom !== e.slug ? <span className="t3"> · {e.nom}</span> : null}
                      </td>
                      <td>{e.formule_libelle}</td>
                      <td>
                        <Etat ton={TON_ETAT[e.etat]}>{LIBELLE_ETAT_ESPACE[e.etat]}</Etat>
                      </td>
                      <td>{e.membres}</td>
                      <td>{e.agents}</td>
                      <td className="t3">{date(e.cree_le)}</td>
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
