"use client";
// Lot N10 : enregistrements DNS attendus. Le bloc dns de kantama.yaml dit ce que chaque nom doit résoudre ; l'agent résout
// lui-même, DEPUIS LE SERVEUR, toutes les 10 minutes (et sur « Actualiser »). Un écart ouvre une alerte « dns ».

import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi } from "@/lib/api";
import { attente, ecart, type VueDNS } from "@/lib/dns";
import { age } from "@/lib/suivi";
import "../projet.css";

function DNS() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<VueDNS | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [envoi, setEnvoi] = useState(false);
  const tic = useMinuterie(30);
  const charger = useCallback(async () => {
    try {
      setV(await api.get<VueDNS>(`/v1/projets/${encodeURIComponent(nom)}/dns`));
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : e instanceof Error ? e.message : "Lecture impossible.");
    }
  }, [nom]);
  useEffect(() => {
    charger();
  }, [charger, tic]);
  const r = v?.releve ?? null;
  const ecarts = r?.records.filter((e) => !e.ok).length ?? 0;
  useSousMenu("dns", [
    { groupe: "Enregistrements", items: (r?.records ?? []).map((e) => ({ nom: `${e.name} ${e.type}`, href: `#dns-${e.name}-${e.type}`, etat: e.ok ? ("ok" as const) : ("alerte" as const) })) },
  ]);
  const actualiser = async () => {
    setEnvoi(true);
    try {
      await api.post(`/v1/projets/${encodeURIComponent(nom)}/actualiser`, {});
    } catch {
      // l'agent relit au prochain passage
    } finally {
      setTimeout(() => (setEnvoi(false), charger()), 3000);
    }
  };
  return (
    <>
      <div className="tt">
        <div>
          <h1>DNS</h1>
          <p>
            <i className={`d ${r ? (ecarts ? "alerte" : "ok") : ""}`} />
            {r
              ? `Résolu par le serveur (résolveur ${r.resolver})${v?.recu_le ? ` ${age(v.recu_le)}` : ""} · ${r.records.length} enregistrement${r.records.length > 1 ? "s" : ""}, ${ecarts ? `${ecarts} écart${ecarts > 1 ? "s" : ""}` : "tous conformes"}`
              : "Aucun relevé : déclarez les enregistrements attendus (bloc dns de kantama.yaml)"}
          </p>
        </div>
        {r ? (
          <button type="button" className="bt sec" disabled={envoi} onClick={actualiser}>
            <Icone nom="refresh-cw" />
            {envoi ? "Résolution…" : "Actualiser"}
          </button>
        ) : null}
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {r ? (
        <section className="pn cu-pn">
          <header className="pn-t">
            <b>Enregistrements attendus</b>
            <span className="pn-d">un écart ouvre une alerte ; la première résolution conforme la ferme</span>
          </header>
          <div className="pn-c k-dns">
            <table className="tb">
              <thead>
                <tr>
                  <th>Nom</th>
                  <th>Type</th>
                  <th>Attendu</th>
                  <th>Résolu par le serveur</th>
                </tr>
              </thead>
              <tbody>
                {r.records.map((e) => (
                  <tr key={`${e.name}-${e.type}`} id={`dns-${e.name}-${e.type}`} data-dns={`${e.name} ${e.type}`} data-ok={e.ok}>
                    <td className="mono">
                      <i className={`d ${e.ok ? "ok" : "alerte"}`} /> {e.name}
                    </td>
                    <td className="mono">{e.type}</td>
                    <td className="mono k-dns-v">{attente(e)}</td>
                    <td className="mono k-dns-v">
                      {e.values.length ? e.values.join("\n") : "—"}
                      {e.ok ? null : <div className="ambre">{ecart(e)}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </>
  );
}

export default function PageDNS() {
  return (
    <Suspense>
      <DNS />
    </Suspense>
  );
}
