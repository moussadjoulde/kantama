"use client";
// Back-office opérateur · agents de tous les espaces ; filtre « hors ligne » : approuvés sans battement depuis 2 min.
// V2 : révocation depuis le central (serveur compromis, client parti), confirmée par passkey et motivée.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import { type AgentLigne, depuis, gesteConfirme, lireOperateur, peutAdmin } from "@/lib/operateur";
import { Messages, useRole } from "../communs";

function Revoquer({ a, onFait }: { a: AgentLigne; onFait: (m: string | null, e: string | null) => void }) {
  const [ouvert, setOuvert] = useState(false);
  const [motif, setMotif] = useState("");
  const [occupe, setOccupe] = useState(false);
  if (!ouvert) {
    return (
      <button type="button" className="op-lien" onClick={() => setOuvert(true)}>
        révoquer
      </button>
    );
  }
  return (
    <form
      className="op-ligne"
      style={{ gap: 6 }}
      onSubmit={async (e) => {
        e.preventDefault();
        setOccupe(true);
        const err = await gesteConfirme("agent", a.id, (confirmation) => api.post(`/v1/operateur/agents/${encodeURIComponent(a.id)}/revocation`, { motif, confirmation }));
        setOccupe(false);
        onFait(err ? null : `Agent ${a.hote} révoqué : sa connexion est fermée et refusée désormais.`, err);
        if (!err) setOuvert(false);
      }}
    >
      <div className="in-f" style={{ width: 180 }}>
        <input aria-label={`Motif de la révocation de ${a.hote}`} value={motif} onChange={(e) => setMotif(e.target.value)} placeholder="Serveur compromis" />
      </div>
      <button type="submit" className="bt danger" disabled={occupe || motif.trim().length < 3}>
        <Icone nom="key-round" />
        Révoquer
      </button>
      <button type="button" className="op-lien" onClick={() => setOuvert(false)}>
        annuler
      </button>
    </form>
  );
}

export default function AgentsOperateur() {
  const role = useRole();
  const [info, setInfo] = useState<string | null>(null);
  const [horsLigne, setHorsLigne] = useState(false);
  const [v, setV] = useState<{ maintenant: number; agents: AgentLigne[] } | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);

  const charger = useCallback((h: boolean) => {
    setV(null);
    lireOperateur<{ maintenant: number; agents: AgentLigne[] }>(`/v1/operateur/agents?hors_ligne=${h}`).then(setV, (e) => setErreur(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => charger(horsLigne), [charger, horsLigne]);

  return (
    <>
      <Titre
        h1="Agents"
        sous="Agents de tous les espaces · en ligne : dernier battement de moins de 2 minutes"
        droite={
          <label className="t3" style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            <input type="checkbox" checked={horsLigne} onChange={(e) => setHorsLigne(e.target.checked)} />
            Hors ligne seulement
          </label>
        }
      />
      <Messages erreur={erreur} info={info} />
      {!v ? (
        <PanneauAttente titre="Agents" />
      ) : (
        <Panneau titre="Agents" droite={String(v.agents.length)}>
          {v.agents.length === 0 ? (
            <p className="op-vide">{horsLigne ? "Aucun agent approuvé hors ligne." : "Aucun agent."}</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Hôte</th>
                    <th>Espace</th>
                    <th>Statut</th>
                    <th>Version</th>
                    <th>Système</th>
                    <th>Dernier battement</th>
                    {peutAdmin(role) ? <th /> : null}
                  </tr>
                </thead>
                <tbody>
                  {v.agents.map((a) => (
                    <tr key={a.id}>
                      <td className="mono">{a.hote}</td>
                      <td>
                        <Link href={`/operateur/espaces/${encodeURIComponent(a.espace.id)}`}>{a.espace.slug}</Link>
                      </td>
                      <td>
                        <Etat ton={a.statut !== "approved" ? "" : a.en_ligne ? "ok" : "panne"}>{a.statut === "approved" ? (a.en_ligne ? "en ligne" : "hors ligne") : a.statut}</Etat>
                      </td>
                      <td className="mono">{a.version}</td>
                      <td>{a.systeme}</td>
                      <td className="t3">{depuis(a.dernier_signe, v.maintenant)}</td>
                      {peutAdmin(role) ? (
                        <td>
                          {a.statut === "approved" || a.statut === "pending" ? (
                            <Revoquer
                              a={a}
                              onFait={(m, err) => {
                                setInfo(m);
                                setErreur(err);
                                if (m) charger(horsLigne);
                              }}
                            />
                          ) : null}
                        </td>
                      ) : null}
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
