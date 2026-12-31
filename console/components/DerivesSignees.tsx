"use client";
// Lot K : relecture d'un ordre core.drift.accept dans le tiroir. Les dérives et les états observés viennent des OCTETS
// SIGNÉS (jamais d'un résumé du central) ; la console les rapproche des dérives ouvertes du projet pour les nommer, et
// dit si l'état observé a changé depuis (l'agent refuserait alors l'ordre).

import { useEffect, useState } from "react";
import { api, type DeriveProjetVue } from "@/lib/api";
import { derivesDeLOrdre, sujetLisible } from "@/lib/derive";
import { Icone } from "./Icone";

export function DerivesSignees({ projet, params }: { projet: string; params: Record<string, unknown> }) {
  const paires = derivesDeLOrdre(params);
  const [v, setV] = useState<DeriveProjetVue | null>(null);
  useEffect(() => {
    api
      .get<DeriveProjetVue>(`/v1/projets/${encodeURIComponent(projet)}/derive`)
      .then(setV)
      .catch(() => setV(null));
  }, [projet]);
  if (!paires.length) {
    return (
      <p className="k-err" role="alert">
        <Icone nom="alert-triangle" />
        Ordre illisible : dérives et états observés ne correspondent pas.
      </p>
    );
  }
  return (
    <>
      <div className="lb">Dérives acceptées comme nouvelle référence</div>
      <ul className="ds-l" data-derives-signees>
        {paires.map((p) => {
          const d = v?.ouvertes.find((x) => x.cle === p.cle);
          const meme = d ? d.empreinte_observee === p.observe : null;
          return (
            <li key={p.cle} data-cle={p.cle}>
              <b>{d ? `${sujetLisible(d.sujet)} · ${d.libelle}` : `dérive ${p.cle}`}</b>
              <span className="t3">{d?.detail ?? (v ? "plus ouverte : l'agent refusera cet ordre" : "")}</span>
              <span className={meme === false ? "ambre" : "t4"}>
                état observé <span className="mono">{p.observe}</span>
                {meme === false ? " · a changé depuis : l'agent refusera cet ordre" : meme ? " · celui que l'agent constate" : ""}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="gb-nt">
        <Icone nom="info" />
        Rien n&apos;est changé sur le serveur : l&apos;agent prend cet état exact comme référence, et refuse l&apos;ordre s&apos;il a changé depuis votre relecture.
      </p>
    </>
  );
}
