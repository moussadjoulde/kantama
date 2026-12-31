"use client";
// Back-office · documentation publique (docs.<principal>) : ce que les lecteurs en pensent. Avis « utile ? » par page sur
// 7 et 30 jours (les moins utiles d'abord) et signalements d'erreur (à traiter d'abord). Rien n'identifie un lecteur :
// seul le contact laissé volontairement dans un signalement est montré. Traiter un signalement : administrateur, passkey.

import { useCallback, useEffect, useState } from "react";
import { Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import { date, depuis, type DocumentationOp, gesteConfirme, lireOperateur, peutAdmin, type PeriodeAvis } from "@/lib/operateur";
import { Messages, useRole } from "../communs";

function taux(p: PeriodeAvis): string {
  return p.utile_pct === null ? "—" : `${p.utile_pct} %`;
}

export default function DocumentationOperateur() {
  const role = useRole();
  const [v, setV] = useState<DocumentationOp | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);

  const charger = useCallback(() => {
    lireOperateur<DocumentationOp>("/v1/operateur/documentation").then(setV, (e) => setErreur(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => charger(), [charger]);

  async function marquer(id: string, traite: boolean) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme("signalement_doc", id, (confirmation) =>
      api.post(`/v1/operateur/documentation/signalements/${encodeURIComponent(id)}/etat`, { traite, confirmation }),
    );
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(traite ? "Signalement marqué traité." : "Signalement remis à traiter.");
      charger();
    }
  }

  if (!v) return erreur ? <Messages erreur={erreur} info={null} /> : <PanneauAttente titre="Documentation" lignes={6} />;
  const admin = peutAdmin(role);

  return (
    <>
      <Titre h1="Documentation" sous="Avis des lecteurs et erreurs signalées sur la documentation publique · aucun lecteur n'est identifié" />
      <Messages erreur={erreur} info={info} />

      <Panneau titre="Signalements" droite={v.a_traiter ? `${v.a_traiter} à traiter` : `${v.signalements.length}`}>
        {v.signalements.length === 0 ? (
          <p className="op-vide">Aucun signalement pour l&apos;instant.</p>
        ) : (
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Reçu</th>
                  <th>Page</th>
                  <th>Message</th>
                  <th>Contact</th>
                  <th>État</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {v.signalements.map((s) => (
                  <tr key={s.id}>
                    <td className="t3" title={date(s.cree_le)}>
                      {depuis(s.cree_le)}
                    </td>
                    <td>
                      <a className="mono" href={s.url} target="_blank" rel="noreferrer">
                        {s.page || "accueil"}
                      </a>
                    </td>
                    <td className="op-msg">{s.message}</td>
                    <td className="mono">{s.contact ?? <span className="t4">—</span>}</td>
                    <td>{s.etat === "traite" ? <span className="t3">traité</span> : <b>à traiter</b>}</td>
                    <td>
                      {admin ? (
                        <button type="button" className="bt sec" disabled={occupe} onClick={() => marquer(s.id, s.etat !== "traite")}>
                          {s.etat === "traite" ? "Remettre à traiter" : "Marquer traité"}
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

      <Panneau titre="Avis par page" droite="les moins utiles d'abord (30 jours)">
        {v.pages.length === 0 ? (
          <p className="op-vide">Aucun avis pour l&apos;instant.</p>
        ) : (
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Page</th>
                  <th>Utile · 7 j</th>
                  <th>Oui / Non · 7 j</th>
                  <th>Utile · 30 j</th>
                  <th>Oui / Non · 30 j</th>
                </tr>
              </thead>
              <tbody>
                {v.pages.map((p) => (
                  <tr key={p.page}>
                    <td>
                      <a className="mono" href={p.url} target="_blank" rel="noreferrer">
                        {p.page || "accueil"}
                      </a>
                    </td>
                    <td>{taux(p.j7)}</td>
                    <td className="t3">
                      {p.j7.oui} / {p.j7.non}
                    </td>
                    <td>
                      <b>{taux(p.j30)}</b>
                    </td>
                    <td className="t3">
                      {p.j30.oui} / {p.j30.non}
                    </td>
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
