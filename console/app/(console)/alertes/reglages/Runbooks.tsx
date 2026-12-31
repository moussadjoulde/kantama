"use client";
// Lot N12 : procédures proposées par les alertes. Un gestionnaire relie une règle d'alerte d'un projet (et, s'il le veut, un motif
// sur le titre) à une procédure déclarée dans kantama.yaml. L'alerte la PROPOSE ; la préparer et la signer restent des gestes
// humains, l'agent revérifie tout. Rien n'est lancé automatiquement.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api } from "@/lib/api";

type Lien = { id: string; projet: string; regle: string; motif: string | null; procedure: string; label: string | null; annoncee: boolean; cree_le: number };
type Vue = { runbooks: Lien[]; regles: Record<string, string>; procedures: Record<string, { id: string; label: string }[]>; gestionnaire: boolean };

export function Runbooks() {
  const [v, setV] = useState<Vue | null>(null);
  const [saisie, setSaisie] = useState({ projet: "", regle: "sonde", motif: "", procedure: "" });
  const [erreur, setErreur] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const charger = useCallback(async () => {
    try {
      const x = await api.get<Vue>("/v1/runbooks");
      setV(x);
      setSaisie((s) => {
        const projet = s.projet && x.procedures[s.projet] ? s.projet : (Object.keys(x.procedures).find((p) => x.procedures[p].length) ?? "");
        const procs = x.procedures[projet] ?? [];
        return { ...s, projet, procedure: procs.some((p) => p.id === s.procedure) ? s.procedure : (procs[0]?.id ?? "") };
      });
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Liens illisibles.");
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  const faire = async (f: () => Promise<unknown>) => {
    setOccupe(true);
    setErreur(null);
    try {
      await f();
      await charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Opération impossible.");
    } finally {
      setOccupe(false);
    }
  };
  const projets = Object.keys(v?.procedures ?? {}).filter((p) => (v?.procedures[p] ?? []).length);
  // Rien avant la réponse : la section, en bas de page, apparaît d'un bloc sans rien déplacer.
  if (!v && !erreur) return null;
  return (
    <section className="pn k-canaux" data-runbooks>
      <header className="pn-t">
        <b>Procédures proposées</b>
        <span className="pn-d">une alerte propose la procédure qui la traite ; rien n&apos;est lancé sans signature</span>
      </header>
      <div className="pn-c">
        <p className="gc-p">
          Quand une alerte de cette règle s&apos;ouvre sur ce projet (et que son titre contient le motif, s&apos;il y en a un), elle propose la procédure
          choisie. <b>Préparer</b> ouvre la procédure ; elle ne part qu&apos;une fois relue et signée, et l&apos;agent la revérifie.
        </p>
        {v?.runbooks.length ? (
          <div className="k-canaux-tb">
            <table className="tb">
              <tbody>
                {v.runbooks.map((l) => (
                  <tr key={l.id} data-runbook={l.procedure}>
                    <td>
                      <b>{v.regles[l.regle] ?? l.regle}</b> <span className="t3">· {l.projet}</span>
                      {l.motif ? <span className="t3"> · titre contenant « {l.motif} »</span> : null}
                    </td>
                    <td>
                      {l.annoncee ? (
                        <>
                          <Icone nom="workflow" /> {l.label}
                        </>
                      ) : (
                        <span className="ambre">{l.procedure} : plus déclarée, n&apos;est plus proposée</span>
                      )}
                    </td>
                    <td className="num">
                      {v.gestionnaire ? (
                        <button type="button" className="bt disc" disabled={occupe} aria-label={`Retirer le lien vers ${l.procedure}`}
                          onClick={() => faire(() => api.delete(`/v1/runbooks/${l.id}`))}>
                          Retirer
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {v?.gestionnaire && projets.length ? (
          <form className="k-canal" onSubmit={(e) => (e.preventDefault(), faire(() => api.post("/v1/runbooks", { ...saisie, motif: saisie.motif.trim() || null })))}>
            <label className="al-champ" htmlFor="rb-regle">Nouveau lien</label>
            <div className="k-canal-l k-rb-l">
              <div className="al-saisie">
                <select id="rb-regle" aria-label="Règle d'alerte" value={saisie.regle} onChange={(e) => setSaisie({ ...saisie, regle: e.target.value })}>
                  {Object.entries(v.regles).map(([k, lib]) => (
                    <option key={k} value={k}>
                      {lib}
                    </option>
                  ))}
                </select>
              </div>
              <div className="al-saisie">
                <select aria-label="Projet" value={saisie.projet}
                  onChange={(e) => setSaisie({ ...saisie, projet: e.target.value, procedure: v.procedures[e.target.value]?.[0]?.id ?? "" })}>
                  {projets.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </div>
              <div className="al-saisie">
                <input aria-label="Motif dans le titre" placeholder="Motif dans le titre (facultatif)" value={saisie.motif} maxLength={80}
                  onChange={(e) => setSaisie({ ...saisie, motif: e.target.value })} />
              </div>
              <div className="al-saisie">
                <select aria-label="Procédure" value={saisie.procedure} onChange={(e) => setSaisie({ ...saisie, procedure: e.target.value })}>
                  {(v.procedures[saisie.projet] ?? []).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="gc-bts al-bts">
              <button type="submit" className="bt sec" disabled={occupe || !saisie.procedure}>
                <Icone nom="workflow" />
                Proposer cette procédure
              </button>
            </div>
          </form>
        ) : v && !projets.length ? (
          <p className="gc-p t4">Aucune procédure déclarée dans les projets de l&apos;espace (bloc procedures de kantama.yaml).</p>
        ) : null}
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur}
          </p>
        ) : null}
      </div>
    </section>
  );
}
