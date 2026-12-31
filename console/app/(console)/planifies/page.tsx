"use client";
// Ordres planifiés (lot J, Entreprise) : signés maintenant, exécutés plus tard, à l'heure SIGNÉE, par l'agent lui-même
// (même sans connexion). Calendrier par jour, compte à rebours, annulation (un ordre signé core.schedule.cancel, une
// passkey). Pièces existantes (panneaux, tableaux, états), sans maquette.

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, type OrdreVue, type PlanifieVue, type PlanifiesVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { LIBELLES_STATUT } from "@/lib/ordre";
import { dans, fenetre, fuseauAppareil } from "@/lib/procedure";
import "../politiques/politiques.css";
import "./planifies.css";

const JOUR = new Intl.DateTimeFormat("fr-FR", { weekday: "long", day: "numeric", month: "long" });
const HEURE = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit" });
const cleJour = (t: number) => new Date(t * 1000).toDateString();

function Etat({ o }: { o: PlanifieVue }) {
  const classe = o.statut === "succeeded" ? "ok" : o.statut === "failed" || o.statut === "refused" ? "panne" : o.a_venir ? "bleu" : "";
  const texte =
    o.statut === "draft" ? "à signer" : o.statut === "waiting" || o.statut === "sent" ? "signé · en route vers l'agent" : o.statut === "scheduled" ? "gardé par l'agent" : LIBELLES_STATUT[o.statut] ?? o.statut;
  return (
    <span className={`et${classe ? ` et-${classe === "bleu" ? "ok" : classe}` : ""}`} title={o.resultat?.reason ?? undefined}>
      <i className={`d ${classe}`} />
      {texte}
    </span>
  );
}

export default function Planifies() {
  const [v, setV] = useState<PlanifiesVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const [t, setT] = useState(() => Math.floor(Date.now() / 1000));
  const lire = useCallback(() => {
    api.get<PlanifiesVue>("/v1/planifies").then(
      (x) => (setV(x), setErreur(null)),
      (e) => setErreur(e instanceof Error ? e.message : "Ordres planifiés illisibles."),
    );
  }, []);
  useEffect(() => lire(), [lire]);
  useFlux((e) => {
    if (e.type.startsWith("ordre.")) lire();
  });
  useEffect(() => {
    const i = setInterval(() => setT(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(i);
  }, []);

  const ouvrir = useCallback(async (id: string) => {
    try {
      setOrdre(await api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(id)}`));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Ordre illisible.");
    }
  }, []);
  const annuler = useCallback(async (o: PlanifieVue) => {
    setErreur(null);
    try {
      setOrdre(await api.post<OrdreVue>(`/v1/ordres/${encodeURIComponent(o.id)}/annulation`));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Annulation impossible.");
    }
  }, []);

  const aVenir = useMemo(() => (v?.ordres ?? []).filter((o) => o.a_venir && o.fin > t), [v, t]);
  const passes = useMemo(() => (v?.ordres ?? []).filter((o) => !(o.a_venir && o.fin > t)).sort((a, b) => b.planifie_a - a.planifie_a), [v, t]);
  const jours = useMemo(() => {
    const m = new Map<string, PlanifieVue[]>();
    for (const o of aVenir) m.set(cleJour(o.planifie_a), [...(m.get(cleJour(o.planifie_a)) ?? []), o]);
    return [...m.entries()];
  }, [aVenir]);
  const prochain = aVenir.find((o) => o.statut === "scheduled" && o.planifie_a > t);

  return (
    <>
      <div className="tt">
        <div>
          <h1>Ordres planifiés</h1>
          <p>Signés maintenant, exécutés à l&apos;heure signée par l&apos;agent lui-même · heures de cet appareil ({fuseauAppareil()})</p>
        </div>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {v && !v.droit ? (
        <div className="gb-ban" data-formule>
          <Icone nom="lock" />
          <div>
            <b>Ordres planifiés : formule Entreprise</b>
            <p>
              Ceux déjà signés s&apos;exécutent à leur heure et s&apos;annulent toujours. <Link href="/formule">Voir les formules</Link>
            </p>
          </div>
        </div>
      ) : null}
      {!v ? (
        erreur ? null : <div className="k-pouls" style={{ height: 160, borderRadius: 8, background: "var(--n2)" }} />
      ) : (
        <>
          {prochain ? (
            <section className="pn pl-pro" data-prochain={prochain.id}>
              <div className="pl-cr">
                <span className="t3">Prochain ordre</span>
                <b className="mono" data-rebours>
                  {dans(prochain.planifie_a - t).replace(/^dans /, "")}
                </b>
                <span>
                  {prochain.libelle} · {prochain.projet} · {prochain.env} · {HEURE.format(new Date(prochain.planifie_a * 1000))}
                </span>
              </div>
            </section>
          ) : null}
          <section className="pn">
            <header className="pn-t">
              <b>Calendrier</b>
              <span className="pn-d">
                {aVenir.length} à venir · fenêtre d&apos;exécution de {fenetre(v.fenetre_defaut_s)} par défaut, 1 h au plus
              </span>
            </header>
            <div className="pn-c">
              {jours.length ? (
                jours.map(([cle, ordres]) => (
                  <div className="pl-j" key={cle}>
                    <div className="lb">{JOUR.format(new Date(ordres[0].planifie_a * 1000))}</div>
                    <table className="tb po-e pl-t">
                      <tbody>
                        {ordres.map((o) => (
                          <tr key={o.id} data-planifie={o.id}>
                            <td className="mono pl-h">
                              {HEURE.format(new Date(o.planifie_a * 1000))}
                              <span className="t4"> → {HEURE.format(new Date(o.fin * 1000))}</span>
                            </td>
                            <td>
                              <button type="button" className="lien pl-o" onClick={() => ouvrir(o.id)}>
                                <b>{o.libelle}</b>
                              </button>
                              <span className="t4">
                                {" "}
                                · {o.projet} · {o.env}
                                {o.etapes ? ` · procédure, ${o.etapes} étapes` : ""}
                              </span>
                            </td>
                            <td className="mono t3" data-dans>
                              {o.planifie_a > t ? dans(o.planifie_a - t) : "fenêtre ouverte"}
                            </td>
                            <td>
                              <Etat o={o} />
                            </td>
                            <td className="pl-a">
                              {o.annulation ? (
                                <button type="button" className="bt sec" onClick={() => ouvrir(o.annulation!.id)} data-annulation={o.annulation.statut}>
                                  {o.annulation.statut === "draft" ? "Annulation à signer" : "Annulation transmise"}
                                </button>
                              ) : o.statut === "draft" ? (
                                <button type="button" className="bt sec" onClick={() => ouvrir(o.id)}>
                                  Relire et signer
                                </button>
                              ) : (
                                <button type="button" className="bt sec" onClick={() => annuler(o)} data-annuler={o.id}>
                                  <Icone nom="ban" />
                                  Annuler
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))
              ) : (
                <p className="t3 pl-vide">
                  Aucun ordre planifié. Pour en créer un, choisissez « Planifier » au moment de préparer une procédure, ou dans le tiroir d&apos;un ordre pas encore signé.
                </p>
              )}
            </div>
          </section>
          {passes.length ? (
            <section className="pn">
              <header className="pn-t">
                <b>Passés · 7 derniers jours</b>
                <span className="pn-d">résultat signé par l&apos;agent</span>
              </header>
              <div className="pn-c">
                <table className="tb po-e pl-t">
                  <tbody>
                    {passes.map((o) => (
                      <tr key={o.id} data-passe={o.id}>
                        <td className="mono pl-h">{new Date(o.planifie_a * 1000).toLocaleString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</td>
                        <td>
                          <button type="button" className="lien pl-o" onClick={() => ouvrir(o.id)}>
                            <b>{o.libelle}</b>
                          </button>
                          <span className="t4"> · {o.projet} · {o.env}</span>
                        </td>
                        <td>
                          <Etat o={o} />
                        </td>
                        <td className="t3 pl-r">{o.resultat?.reason ?? ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
          <p className="gb-nt">
            <Icone nom="info" />
            L&apos;agent garde chaque ordre planifié sur son disque et l&apos;exécute à son heure, une seule fois, même redémarré entre-temps. Arrêté pendant toute la
            fenêtre signée, il ne l&apos;exécute jamais. Sa politique est jugée à l&apos;heure de l&apos;exécution.
          </p>
        </>
      )}
      {ordre ? (
        <TiroirOrdre
          ordre={ordre}
          onFermer={() => {
            setOrdre(null);
            lire();
          }}
        />
      ) : null}
    </>
  );
}
