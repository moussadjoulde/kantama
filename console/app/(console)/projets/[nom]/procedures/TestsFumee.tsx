"use client";

// Tests de fumée après déploiement (source.smoke). L'agent les lance depuis le serveur après chaque déploiement réussi.
// En échec : l'encart rouge montre ce qui a échoué et propose le retour arrière au commit d'avant ; rien ne revient
// en arrière tout seul : « Relire et signer le retour arrière » prépare l'ordre MAINTENANT, pré-rempli, et l'ouvre
// dans le tiroir de signature. Sans tests déclarés, l'encart ne s'affiche pas.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { ListeFumee } from "@/components/ListeFumee";
import { api, type FumeeVue, type OrdreVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { ilYA } from "@/lib/ordre";

export function TestsFumee({ projet, onPrepare }: { projet: string; onPrepare: (o: OrdreVue) => void }) {
  const [v, setV] = useState<FumeeVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState<"" | "retour" | "relance">("");
  const url = `/v1/projets/${encodeURIComponent(projet)}/fumee`;

  const recharger = useCallback(async () => {
    try {
      setV(await api.get<FumeeVue>(url));
    } catch {
      setV(null); // central plus ancien : pas d'encart
    }
  }, [url]);
  useEffect(() => {
    recharger();
  }, [recharger]);
  useFlux((e) => {
    if (e.type.startsWith("fumee.") || e.type.startsWith("alerte.") || e.type.startsWith("ordre.")) recharger();
  });

  if (!v || (!v.echec && v.declares.length === 0)) return null;
  const e = v.echec;

  async function retour() {
    setOccupe("retour");
    setErreur(null);
    try {
      onPrepare(await api.post<OrdreVue>(`${url}/retour`, {}));
    } catch (x) {
      setErreur(x instanceof Error ? x.message : "Préparation impossible.");
    } finally {
      setOccupe("");
    }
  }

  async function relancer() {
    setOccupe("relance");
    setErreur(null);
    setInfo(null);
    try {
      await api.post(`${url}/verification`, {});
      setInfo("Vérifications relancées : le résultat arrive dans quelques secondes.");
    } catch (x) {
      setErreur(x instanceof Error ? x.message : "Relance impossible.");
    } finally {
      setOccupe("");
    }
  }

  return (
    <section className={`pn gb-pl gp tf${e ? " tf-ko" : ""}`} data-fumee aria-labelledby="tf-titre">
      <header className="pn-t">
        <b id="tf-titre">{e ? "Tests de fumée en échec" : "Tests de fumée"}</b>
        <span className="pn-d">lancés par l&apos;agent après chaque déploiement · rien ne revient en arrière tout seul</span>
      </header>
      <div className="pn-c" aria-live="polite">
        {e ? (
          <div className="gp-p">
            <p className="gp-ti">
              Après le déploiement de <span className="mono">{(e.commit || "").slice(0, 7)}</span>
              <span className="t4"> · {ilYA(e.ouverte_le)}</span>
            </p>
            {e.rapport ? <ListeFumee rapport={e.rapport} /> : <p className="t3 gp-d">{e.detail}</p>}
            {e.retour ? (
              <p className="t3 gp-d">
                Retour arrière proposé vers <span className="mono">{e.retour.commit.slice(0, 7)}</span> (le commit d&apos;avant) · services{" "}
                <span className="mono">{e.retour.services}</span>
                {e.retour.after_deploy ? <> puis {e.retour.after_deploy}</> : null}
              </p>
            ) : (
              <p className="t3 gp-d">Aucun retour arrière proposé (commit d&apos;avant inconnu, ou c&apos;était déjà un retour arrière).</p>
            )}
          </div>
        ) : (
          <p className="t3 gp-d">
            Vérifications déclarées : <span className="mono">{v.declares.join(", ")}</span>. Aucun échec en cours.
          </p>
        )}
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur}
          </p>
        ) : null}
        {info ? (
          <p className="k-ok" role="status">
            {info}
          </p>
        ) : null}
        <div className="gp-ac">
          {e?.retour ? (
            <button type="button" className="bt danger" onClick={retour} disabled={!!occupe} aria-busy={occupe === "retour"}>
              <Icone nom="undo-2" />
              {occupe === "retour" ? "Préparation…" : "Relire et signer le retour arrière"}
            </button>
          ) : null}
          {v.declares.length ? (
            <button type="button" className="bt sec" onClick={relancer} disabled={!!occupe} aria-busy={occupe === "relance"}>
              <Icone nom="refresh-cw" />
              {occupe === "relance" ? "Relance…" : "Relancer les vérifications"}
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
