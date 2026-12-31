"use client";
// Back-office opérateur · comptes : recherche par e-mail ou nom, tous espaces confondus.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { type CompteLigne, date, LIBELLE_ETAT_COMPTE, lireOperateur, TON_ETAT } from "@/lib/operateur";

export default function ComptesOperateur() {
  const [q, setQ] = useState("");
  const [lignes, setLignes] = useState<CompteLigne[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);

  const charger = useCallback((recherche: string) => {
    setErreur(null);
    lireOperateur<{ utilisateurs: CompteLigne[] }>(`/v1/operateur/utilisateurs?q=${encodeURIComponent(recherche)}`).then(
      (r) => setLignes(r?.utilisateurs ?? []),
      (e) => setErreur(e instanceof Error ? e.message : String(e)),
    );
  }, []);
  useEffect(() => charger(""), [charger]);

  return (
    <>
      <Titre h1="Comptes" sous="Tous les comptes de la plateforme · un compte appartient à un seul espace" />
      <form className="op-recherche" role="search" onSubmit={(e) => (e.preventDefault(), charger(q))}>
        <div className="in-f">
          <Icone nom="search" />
          <input aria-label="Rechercher un compte (e-mail ou nom)" placeholder="E-mail ou nom" value={q} onChange={(e) => setQ(e.target.value)} />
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
        <PanneauAttente titre="Comptes" />
      ) : (
        <Panneau titre="Comptes" droite={`${lignes.length}${lignes.length === 200 ? " (200 premiers)" : ""}`}>
          {lignes.length === 0 ? (
            <p className="op-vide">Aucun compte ne correspond.</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Nom</th>
                    <th>E-mail</th>
                    <th>Espace</th>
                    <th>État</th>
                    <th>Créé</th>
                  </tr>
                </thead>
                <tbody>
                  {lignes.map((u) => (
                    <tr key={u.id}>
                      <td>
                        <Link href={`/operateur/utilisateurs/${encodeURIComponent(u.id)}`}>{u.nom}</Link>
                      </td>
                      <td className="mono">{u.email}</td>
                      <td>
                        <Link href={`/operateur/espaces/${encodeURIComponent(u.espace.id)}`}>{u.espace.slug}</Link>
                      </td>
                      <td>
                        <Etat ton={TON_ETAT[u.etat]}>{LIBELLE_ETAT_COMPTE[u.etat]}</Etat>
                      </td>
                      <td className="t3">{date(u.cree_le)}</td>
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
