"use client";

// Assistant de diagnostic (lot 1) : « Expliquer » un ordre en échec, une alerte ou une dérive. La demande part à l'agent
// du projet, qui rassemble et MASQUE le contexte (journaux, conteneurs, sujet) puis interroge l'API Claude avec la clé du
// projet. L'assistant n'exécute rien : une action suggérée se prépare (« Préparer cet ordre ») puis se signe.

import { useCallback, useEffect, useState } from "react";
import { api, type OrdreVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { ilYA } from "@/lib/ordre";
import {
  type ActionSuggeree,
  type Diagnostic,
  type DiagnosticsVue,
  dernierPour,
  empechement,
  enCours,
  LIBELLES_CONFIANCE,
  paramsLisibles,
  type SujetDiagnostic,
} from "@/lib/diagnostics";
import { Icone } from "./Icone";
import { TiroirOrdre } from "./TiroirOrdre";
import "./expliquer.css";

type Props = {
  projet: string;
  sujet: SujetDiagnostic;
  reference: string;
  /** Environnement des actions suggérées (défaut : celui de la clé de l'assistant). */
  env?: string;
  /** Ordre préparé à partir d'une suggestion ; sans ce rappel, le composant ouvre son propre tiroir de signature. */
  onPrepare?: (o: OrdreVue) => void;
};

export function Expliquer({ projet, sujet, reference, env, onPrepare }: Props) {
  const [v, setV] = useState<DiagnosticsVue | null>(null);
  const [ouvert, setOuvert] = useState(false);
  const [question, setQuestion] = useState("");
  const [occupe, setOccupe] = useState<string | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const url = `/v1/projets/${encodeURIComponent(projet)}/diagnostics`;

  const recharger = useCallback(async () => {
    try {
      setV(await api.get<DiagnosticsVue>(`${url}?sujet=${sujet}&ref=${encodeURIComponent(reference)}`));
    } catch {
      setV(null); // central plus ancien : pas d'assistant
    }
  }, [url, sujet, reference]);
  useEffect(() => {
    recharger();
  }, [recharger]);
  useFlux((e) => {
    if (e.type.startsWith("assistant.")) recharger();
  });
  const d: Diagnostic | null = v ? dernierPour(v.diagnostics, sujet, reference) : null;
  // Filet si le flux d'événements est coupé : on relit tant que la réponse n'est pas arrivée.
  useEffect(() => {
    if (!enCours(d)) return;
    const t = setInterval(recharger, 4000);
    return () => clearInterval(t);
  }, [d, recharger]);

  if (!v) return null;
  const empeche = empechement(v.etat);

  async function demander() {
    setOccupe("demande");
    setErreur(null);
    try {
      await api.post(url, { sujet, ref: reference, question: question.trim() });
      setOuvert(true);
      await recharger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Demande impossible.");
    } finally {
      setOccupe(null);
    }
  }

  async function preparer(a: ActionSuggeree) {
    setOccupe(a.action_id);
    setErreur(null);
    try {
      const o = await api.post<OrdreVue>("/v1/ordres/preparation", { projet, env: env ?? v?.etat.env ?? undefined, action: a.action_id, params: a.params });
      if (onPrepare) onPrepare(o);
      else setOrdre(o);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setOccupe(null);
    }
  }

  const r = d?.statut === "ok" ? d.resultat : null;
  return (
    <section className="ex" data-expliquer aria-label="Assistant de diagnostic">
      <div className="ex-l">
        {ouvert || d ? null : (
          <input
            className="in ex-q"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            maxLength={1000}
            placeholder="Question facultative (ex. pourquoi maintenant ?)"
            aria-label="Question pour l'assistant"
            disabled={!!empeche}
          />
        )}
        <button
          type="button"
          className="bt sec"
          onClick={demander}
          disabled={!!empeche || !!occupe || enCours(d)}
          aria-busy={occupe === "demande" || enCours(d)}
          title={empeche ?? undefined}
        >
          <Icone nom="sparkles" />
          {enCours(d) ? "L'assistant lit les journaux…" : d ? "Expliquer à nouveau" : "Expliquer"}
        </button>
        {v.etat.restant !== null && v.etat.annonce ? <span className="t4">{v.etat.restant} diagnostic(s) restant(s) aujourd&apos;hui</span> : null}
      </div>
      {empeche ? <p className="t4">{empeche}</p> : null}
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      <div aria-live="polite">
        {d && d.statut !== "ok" && d.statut !== "en_cours" ? (
          <p className="k-err" role="status">
            <Icone nom="circle-alert" />
            {d.statut === "perdu" ? "Pas de réponse de l'agent : réessayez." : d.erreur ?? "Le diagnostic a échoué."}
          </p>
        ) : null}
        {r ? (
          <div className="ex-p">
            <div className="ex-t">
              <b>Explication</b>
              <span className="ex-c t4" data-confiance={r.confiance}>
                {LIBELLES_CONFIANCE[r.confiance]}
              </span>
              <span className="t4">· {ilYA(d?.recu_le ?? d?.demande_le ?? 0)}</span>
            </div>
            <p className="ex-r">{r.resume}</p>
            {r.causes.length ? (
              <div className="ex-s">
                <h4>Causes probables</h4>
                <ul>
                  {r.causes.map((c, i) => (
                    <li key={i}>
                      {c.cause}
                      {c.indices.length ? (
                        <ul className="ex-i">
                          {c.indices.map((x, j) => (
                            <li key={j}>{x}</li>
                          ))}
                        </ul>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {r.verifications.length ? (
              <div className="ex-s">
                <h4>À vérifier</h4>
                <ul>
                  {r.verifications.map((x, i) => (
                    <li key={i}>{x}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {r.actions.length ? (
              <div className="ex-s">
                <h4>Actions suggérées</h4>
                {r.actions.map((a, i) => (
                  <div className="ex-a" key={i}>
                    <div className="ex-ad">
                      <b>{a.label || a.action_id}</b>
                      <span className="t4 mono">
                        {a.action_id} · {paramsLisibles(a.params)}
                      </span>
                      {a.pourquoi ? <span className="t3">{a.pourquoi}</span> : null}
                    </div>
                    <button type="button" className="bt" onClick={() => preparer(a)} disabled={!!occupe} aria-busy={occupe === a.action_id}>
                      <Icone nom="file-check" />
                      {occupe === a.action_id ? "Préparation…" : "Préparer cet ordre"}
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            {r.actions_retirees.length ? (
              <p className="t4">Suggestions écartées (hors du catalogue de l&apos;agent) : {r.actions_retirees.join(" ; ")}</p>
            ) : null}
            <div className="ex-n">
              <span>
                <Icone nom="shield-check" />
                l&apos;assistant n&apos;exécute rien : vous relisez et signez
              </span>
              <span>
                <Icone nom="eye-off" />
                journaux masqués sur le serveur avant envoi
              </span>
              {d?.modele ? <span>{d.modele}</span> : null}
            </div>
          </div>
        ) : null}
      </div>
      {ordre ? <TiroirOrdre ordre={ordre} onFermer={() => setOrdre(null)} /> : null}
    </section>
  );
}
