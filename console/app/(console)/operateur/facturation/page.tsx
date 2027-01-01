"use client";
// Back-office opérateur · facturation de toute la plateforme (lecture) : totaux du mois, factures et paiements récents.

import { useCallback, useEffect, useState } from "react";
import { Panneau, PanneauAttente, Titre } from "@/components/planche";
import { date, type FacturationOperateur, lireOperateur, peutFinance, somme } from "@/lib/operateur";
import { Messages, useRole } from "../communs";
import { ActionsFacture, CodesPromoPanneau, Exports, PrixPanneau } from "./Gestion";

const ETATS: Record<string, string> = { brouillon: "brouillon", a_regler: "à régler", payee: "payée", annulee: "annulée", abandonnee: "abandonnée", avoir: "avoir" };
const ETATS_PAIEMENT: Record<string, string> = { en_attente: "en attente", valide: "validé", echoue: "échoué", en_double: "en double" };

export default function FacturationOperateurPage() {
  const role = useRole();
  const [v, setV] = useState<FacturationOperateur | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const charger = useCallback(() => {
    lireOperateur<FacturationOperateur>("/v1/operateur/facturation").then(setV, (e) => setErreur(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => charger(), [charger]);

  return (
    <>
      <Titre h1="Facturation" sous="Toute la plateforme · montants tels que facturés (centimes d'euro, francs guinéens)" />
      <Messages erreur={erreur} info={info} />
      {!v ? (
        <PanneauAttente titre="Facturation" lignes={5} />
      ) : (
        <>
          <div className="op-tuiles">
            <div className="op-tuile">
              <b>{v.mois.payees.length ? v.mois.payees.map((x) => somme(x.total, x.devise)).join(" · ") : "—"}</b>
              <span>payé ce mois-ci ({v.mois.payees.reduce((a, x) => a + x.factures, 0)} facture(s))</span>
            </div>
            <div className="op-tuile">
              <b>{v.mois.a_regler.length ? v.mois.a_regler.map((x) => somme(x.total, x.devise)).join(" · ") : "—"}</b>
              <span>à régler ({v.mois.a_regler.reduce((a, x) => a + x.factures, 0)} facture(s))</span>
            </div>
          </div>
          <Panneau titre="Factures récentes" droite={String(v.factures.length)}>
            {v.factures.length === 0 ? (
              <p className="op-vide">Aucune facture sur la plateforme.</p>
            ) : (
              <div className="op-defile">
                <table className="tb">
                  <thead>
                    <tr>
                      <th>Numéro</th>
                      <th>Espace</th>
                      <th>Formule</th>
                      <th>Montant</th>
                      <th>État</th>
                      <th>Date</th>
                      {peutFinance(role) ? <th>Gestes</th> : null}
                    </tr>
                  </thead>
                  <tbody>
                    {v.factures.map((f) => (
                      <tr key={f.id}>
                        <td className="mono">{f.numero ?? "brouillon"}</td>
                        <td>{f.espace}</td>
                        <td>{f.formule}</td>
                        <td>{somme(f.total, f.devise)}</td>
                        <td>{ETATS[f.etat] ?? f.etat}</td>
                        <td className="t3">{date(f.payee_le ?? f.cree_le)}</td>
                        {peutFinance(role) ? (
                          <td>
                            <ActionsFacture
                              f={f}
                              onFait={(m, err) => {
                                setInfo(m);
                                setErreur(err);
                                if (m) charger();
                              }}
                            />
                          </td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panneau>
          <Panneau titre="Paiements récents" droite={String(v.paiements.length)}>
            {v.paiements.length === 0 ? (
              <p className="op-vide">Aucun paiement sur la plateforme.</p>
            ) : (
              <div className="op-defile">
                <table className="tb">
                  <thead>
                    <tr>
                      <th>Espace</th>
                      <th>Prestataire</th>
                      <th>Moyen</th>
                      <th>Montant</th>
                      <th>État</th>
                      <th>Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {v.paiements.map((p) => (
                      <tr key={p.id}>
                        <td>{p.espace}</td>
                        <td>{p.prestataire}</td>
                        <td>{p.moyen}</td>
                        <td>{somme(p.montant, p.devise)}</td>
                        <td>{ETATS_PAIEMENT[p.etat] ?? p.etat}</td>
                        <td className="t3">{date(p.cree_le)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panneau>
          <PrixPanneau role={role} />
          <CodesPromoPanneau role={role} />
          <Exports role={role} />
        </>
      )}
    </>
  );
}
