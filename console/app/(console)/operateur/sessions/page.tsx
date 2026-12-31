"use client";
// Back-office V3 · sessions actives de toute la plateforme (compte, espace, méthode, activité, adresse) ; fermeture
// une par une ou en masse (un espace, ou toute la plateforme) — jamais celles de l'opérateur qui agit.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import { date, depuis, depuisSuivi, gesteConfirme, LIBELLE_MODE, lireOperateur, peutAdmin, type SessionPlateforme } from "@/lib/operateur";
import { Messages, useRole } from "../communs";

export default function SessionsOperateur() {
  const role = useRole();
  const [espace, setEspace] = useState("");
  const [r, setR] = useState<{ sessions: SessionPlateforme[]; suivi_depuis: number | null } | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);

  const charger = useCallback(() => {
    setR(null);
    lireOperateur<{ sessions: SessionPlateforme[]; suivi_depuis: number | null }>(`/v1/operateur/sessions?${new URLSearchParams({ espace: espace.trim() })}`).then(
      setR,
      (e) => setErreur(e instanceof Error ? e.message : String(e)),
    );
  }, [espace]);
  useEffect(() => charger(), []); // eslint-disable-line react-hooks/exhaustive-deps

  async function geste(nom: "session" | "sessions_masse", cible: string, appel: Parameters<typeof gesteConfirme>[2], fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme(nom, cible, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      charger();
    }
  }

  const admin = peutAdmin(role);
  return (
    <>
      <Titre h1="Sessions" sous={r ? `${r.sessions.length} actives · adresses ${depuisSuivi(r.suivi_depuis)}` : "Sessions actives"} />
      <form className="op-filtres" onSubmit={(e) => (e.preventDefault(), charger())}>
        <div className="op-champ">
          <label htmlFor="ss-espace">Espace (adresse)</label>
          <div className="in-f mono">
            <input id="ss-espace" value={espace} onChange={(e) => setEspace(e.target.value)} placeholder="strack" />
          </div>
        </div>
        <button type="submit" className="bt sec">
          <Icone nom="filter" />
          Filtrer
        </button>
        {admin ? (
          <button
            type="button"
            className="bt danger"
            disabled={occupe}
            onClick={() => geste("sessions_masse", "plateforme", (confirmation) => api.post("/v1/operateur/sessions/fermeture-masse", { confirmation }), "Toutes les sessions sont fermées (sauf les vôtres).")}
          >
            <Icone nom="log-out" />
            Fermer toutes les sessions (sauf les vôtres)
          </button>
        ) : null}
      </form>
      <Messages erreur={erreur} info={info} />
      {!r ? (
        <PanneauAttente titre="Sessions" />
      ) : (
        <Panneau titre="Sessions actives" droite={String(r.sessions.length)}>
          {r.sessions.length === 0 ? (
            <p className="op-vide">Aucune session active.</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Compte</th>
                    <th>Espace</th>
                    <th>Méthode</th>
                    <th>Ouverte</th>
                    <th>Activité</th>
                    <th>Adresse</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {r.sessions.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <Link href={`/operateur/utilisateurs/${encodeURIComponent(s.compte.id)}`}>{s.compte.nom}</Link>
                        <div className="op-resume mono">{s.compte.email}</div>
                      </td>
                      <td>{s.espace}</td>
                      <td>{LIBELLE_MODE[s.mode]}</td>
                      <td className="t3">{date(s.cree_le)}</td>
                      <td className="t3">{depuis(s.vu_le)}</td>
                      <td className="mono">
                        {s.ip ?? "—"}
                        {s.navigateur ? <div className="op-resume">{s.navigateur}</div> : null}
                      </td>
                      <td>
                        {s.courante ? (
                          <span className="t4">la vôtre</span>
                        ) : admin ? (
                          <button type="button" className="bt sec" disabled={occupe}
                            onClick={() => geste("session", s.id, (confirmation) => api.post(`/v1/operateur/sessions/${s.id}/fermeture`, { confirmation }), "Session fermée.")}>
                            Fermer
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
