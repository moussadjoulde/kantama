"use client";
// Lot N3 : interrupteurs signés. Chaque interrupteur (maintenance, coupure d'une fonction) est déclaré dans kantama.yaml ;
// son état est LU par l'agent. Le basculer prépare l'ordre core.switch.set, relu et signé dans le tiroir : l'agent relit
// l'état avant et après, et le signe dans son résultat.

import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, ErreurApi, type OrdreVue } from "@/lib/api";
import { age } from "@/lib/suivi";
import "../../../plateformes.css";
import "../projet.css";

type Interrupteur = {
  id: string; label: string; description: string; environments: string[]; kind: "file" | "actions"; target: string;
  state: "on" | "off" | "inconnu"; error: string | null; at: number | null;
};
type Vue = { interrupteurs: Interrupteur[]; lu_le: number | null; pris_en_charge: boolean; droit: boolean; environnements: string[] };

const LIBELLE = { on: "activé", off: "désactivé", inconnu: "état illisible" } as const;

function Interrupteurs() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<Vue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const tic = useMinuterie(30);
  const charger = useCallback(async () => {
    try {
      setV(await api.get<Vue>(`/v1/projets/${encodeURIComponent(nom)}/interrupteurs`));
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : e instanceof Error ? e.message : "Lecture impossible.");
    }
  }, [nom]);
  useEffect(() => {
    charger();
  }, [charger, tic]);
  useSousMenu("interrupteurs", [
    {
      groupe: "Interrupteurs",
      items: (v?.interrupteurs ?? []).map((i) => ({ nom: i.label, href: `#interrupteur-${i.id}`, etat: i.state === "on" ? ("alerte" as const) : i.state === "inconnu" ? ("panne" as const) : ("ok" as const) })),
    },
  ]);

  const basculer = async (i: Interrupteur) => {
    setErreur(null);
    try {
      const env = i.environments[0] ?? v?.environnements[0] ?? "production";
      setOrdre(await api.post<OrdreVue>("/v1/ordres/preparation", { projet: nom, env, action: "core.switch.set", params: { switch: i.id, state: i.state === "on" ? "off" : "on" } }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    }
  };

  return (
    <>
      <div className="tt">
        <div>
          <h1>Interrupteurs</h1>
          <p>
            <i className={`d ${v?.interrupteurs.some((i) => i.state === "on") ? "alerte" : v?.interrupteurs.length ? "ok" : ""}`} />
            {v?.interrupteurs.length
              ? `État lu par l'agent${v.lu_le ? ` ${age(v.lu_le)}` : ""} · chaque bascule est un ordre signé, relu par l'agent avant et après`
              : "Aucun interrupteur déclaré (bloc switches de kantama.yaml)"}
          </p>
        </div>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {v && v.interrupteurs.length === 0 ? (
        <p className="gc-p">
          Déclarez dans kantama.yaml un interrupteur par réglage d&apos;exploitation : un fichier témoin (présent = activé) ou deux actions déclarées et une
          commande qui lit l&apos;état. {v.pris_en_charge ? "" : "L'agent de ce projet doit aussi être à jour."}
        </p>
      ) : null}
      {(v?.interrupteurs ?? []).map((i) => (
        <section className="pn cu-pn" key={i.id} id={`interrupteur-${i.id}`} data-interrupteur={i.id}>
          <header className="pn-t">
            <b>{i.label}</b>
            <span className="pn-d">
              <i className={`d ${i.state === "on" ? "alerte" : i.state === "inconnu" ? "panne" : "ok"}`} /> <span className="mono">{LIBELLE[i.state]}</span>
              {i.environments.length ? ` · ${i.environments.join(", ")}` : ""}
            </span>
          </header>
          <div className="pn-c k-int">
            <div>
              {i.description ? <p className="gc-p">{i.description}</p> : null}
              <p className="gc-p">
                {i.kind === "file" ? (
                  <>
                    Fichier témoin <span className="mono">{i.target}</span> : présent = activé. L&apos;agent le crée ou le retire, rien d&apos;autre.
                  </>
                ) : (
                  <>
                    Actions déclarées <span className="mono">{i.target}</span> ; état lu par la commande déclarée.
                  </>
                )}
              </p>
              {i.error ? <p className="k-err">{i.error}</p> : null}
            </div>
            <button type="button" className="bt sec" disabled={!v?.pris_en_charge || !v.droit || i.state === "inconnu"} onClick={() => basculer(i)}>
              <Icone nom="power" />
              {i.state === "on" ? "Désactiver…" : "Activer…"}
            </button>
          </div>
        </section>
      ))}
      {ordre ? (
        <TiroirOrdre
          ordre={ordre}
          onChange={setOrdre}
          onFermer={() => {
            setOrdre(null);
            charger();
          }}
        />
      ) : null}
    </>
  );
}

export default function PageInterrupteurs() {
  return (
    <Suspense>
      <Interrupteurs />
    </Suspense>
  );
}
