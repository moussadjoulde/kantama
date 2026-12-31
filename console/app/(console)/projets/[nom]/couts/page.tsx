"use client";
// Lot 6 : coûts d'un projet. Lus par API quand le connecteur le permet (Vercel, GitHub), sinon saisis ici
// comme un coût mensuel fixe (donnée non secrète, inscrite au journal chaîné). Saisir un coût n'ordonne
// rien à personne : aucun ordre signé, aucun appel à une plateforme.

import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { LogoPlateforme, NOMS_PLATEFORMES } from "@/components/Plateforme";
import { api, ErreurApi, type CoutsVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { libelleMois, montant, NotesCouts, TableauCouts } from "../../../couts/Couts";
import "../../../plateformes.css";

type Saisie = { plateforme: string; libelle: string; montant: string; devise: string; depuis: string; jusqua: string };

export default function CoutsProjet() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<CoutsVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [erreurChamp, setErreurChamp] = useState<{ champ?: string; message: string } | null>(null);
  const [envoi, setEnvoi] = useState(false);
  const [s, setS] = useState<Saisie | null>(null);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<CoutsVue>(`/v1/projets/${encodeURIComponent(nom)}/couts`));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? `Projet « ${nom} » inconnu dans cet espace.` : e instanceof Error ? e.message : "Coûts illisibles.");
    }
  }, [nom]);

  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("cout.") || e.type.startsWith("agent.") || e.type === "ordre.execute") charger();
  });

  const nouvelle = (): Saisie => ({ plateforme: "serveur", libelle: "", montant: "", devise: "", depuis: v?.mois_courant ?? "", jusqua: "" });
  const champ = (k: keyof Saisie, val: string) => (setS((x) => (x ? { ...x, [k]: val } : x)), setErreurChamp(null));

  async function enregistrer() {
    if (!s) return;
    setEnvoi(true);
    setErreurChamp(null);
    try {
      await api.post(`/v1/projets/${encodeURIComponent(nom)}/couts`, { ...s, montant: s.montant.trim(), devise: s.devise.trim().toUpperCase(), jusqua: s.jusqua || null });
      setS(null);
      charger();
    } catch (e) {
      setErreurChamp(e instanceof ErreurApi ? { champ: e.champ, message: e.message } : { message: "Enregistrement impossible." });
    } finally {
      setEnvoi(false);
    }
  }

  async function terminer(id: string) {
    if (!v) return;
    try {
      await api.post(`/v1/projets/${encodeURIComponent(nom)}/couts/${encodeURIComponent(id)}/fin`, { jusqua: v.mois_courant });
      charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Modification impossible.");
    }
  }

  async function retirer(id: string) {
    try {
      await api.delete(`/v1/projets/${encodeURIComponent(nom)}/couts/${encodeURIComponent(id)}`);
      charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Retrait impossible.");
    }
  }

  const err = (k: string) => (erreurChamp?.champ === k ? erreurChamp.message : null);

  return (
    <>
      <div className="tt">
        <div>
          <h1>Coûts</h1>
          <p>{nom} · par plateforme et par mois · chaque chiffre avec sa source</p>
        </div>
        <button type="button" className="bt sec" disabled={!v || s !== null} onClick={() => setS(nouvelle())}>
          <Icone nom="plus" />
          Saisir un coût mensuel
        </button>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {!v ? (
        erreur ? null : <div className="k-pouls" style={{ height: 200, borderRadius: 8, background: "var(--n2)" }} />
      ) : (
        <>
          {s ? (
            <section className="pn cu-pn">
              <header className="pn-t">
                <b>Nouveau coût mensuel fixe</b>
                <span className="pn-d">donnée non secrète · inscrite au journal</span>
              </header>
              <form className="cu-form" onSubmit={(e) => (e.preventDefault(), enregistrer())}>
                <div className="ch">
                  <label htmlFor="cu-pl">Plateforme</label>
                  <div className={`in-f${err("plateforme") ? " err" : ""}`}>
                    <LogoPlateforme id={s.plateforme} />
                    <select id="cu-pl" value={s.plateforme} onChange={(e) => champ("plateforme", e.target.value)}>
                      {v.plateformes_saisissables.map((p) => (
                        <option key={p} value={p}>
                          {NOMS_PLATEFORMES[p] ?? p}
                        </option>
                      ))}
                    </select>
                  </div>
                  <small className={err("plateforme") ? "err" : undefined}>{err("plateforme") ?? " "}</small>
                </div>
                <div className="ch">
                  <label htmlFor="cu-li">Libellé</label>
                  <div className={`in-f${err("libelle") ? " err" : ""}`}>
                    <input id="cu-li" value={s.libelle} onChange={(e) => champ("libelle", e.target.value)} placeholder="VPS Hetzner CX22" maxLength={80} autoFocus />
                  </div>
                  <small className={err("libelle") ? "err" : undefined}>{err("libelle") ?? "Ce que couvre ce montant."}</small>
                </div>
                <div className="ch">
                  <label htmlFor="cu-mt">Montant mensuel</label>
                  <div className={`in-f mono${err("montant") ? " err" : ""}`}>
                    <input id="cu-mt" value={s.montant} onChange={(e) => champ("montant", e.target.value)} placeholder="4,51" inputMode="decimal" />
                  </div>
                  <small className={err("montant") ? "err" : undefined}>{err("montant") ?? "Tel que facturé."}</small>
                </div>
                <div className="ch">
                  <label htmlFor="cu-dv">Devise</label>
                  <div className={`in-f mono${err("devise") ? " err" : ""}`}>
                    <input id="cu-dv" value={s.devise} onChange={(e) => champ("devise", e.target.value.toUpperCase())} placeholder="EUR" maxLength={3} />
                  </div>
                  <small className={err("devise") ? "err" : undefined}>{err("devise") ?? "Code ISO."}</small>
                </div>
                <div className="ch">
                  <label htmlFor="cu-de">Depuis</label>
                  <div className={`in-f mono${err("depuis") ? " err" : ""}`}>
                    <input id="cu-de" type="month" value={s.depuis} onChange={(e) => champ("depuis", e.target.value)} />
                  </div>
                  <small className={err("depuis") ? "err" : undefined}>{err("depuis") ?? "Premier mois."}</small>
                </div>
                <div className="ch">
                  <label htmlFor="cu-ju">Jusqu&apos;à</label>
                  <div className={`in-f mono${err("jusqua") ? " err" : ""}`}>
                    <input id="cu-ju" type="month" value={s.jusqua} onChange={(e) => champ("jusqua", e.target.value)} />
                  </div>
                  <small className={err("jusqua") ? "err" : undefined}>{err("jusqua") ?? "Vide : en cours."}</small>
                </div>
                <div className="cu-bt">
                  <button type="button" className="bt disc" onClick={() => (setS(null), setErreurChamp(null))}>
                    Annuler
                  </button>
                  <button type="submit" className="bt sec" disabled={envoi}>
                    {envoi ? "Enregistrement…" : "Enregistrer"}
                  </button>
                </div>
              </form>
              {erreurChamp && !erreurChamp.champ ? (
                <p className="k-err" role="alert">
                  <Icone nom="alert-triangle" />
                  {erreurChamp.message}
                </p>
              ) : null}
            </section>
          ) : null}

          <section className="pn cu-pn">
            <header className="pn-t">
              <b>Par plateforme et par mois</b>
              <span className="pn-d">
                {libelleMois(v.mois[0])} → {libelleMois(v.mois[v.mois.length - 1])}
              </span>
            </header>
            <div className="pn-c">
              {v.lignes.length === 0 ? (
                <p className="gc-p">
                  Aucun coût connu pour ce projet : ni lu par API, ni saisi. Rien n&apos;est estimé à la place.
                </p>
              ) : (
                <TableauCouts v={v} parProjet={false} />
              )}
              <NotesCouts v={v} />
            </div>
          </section>

          {v.saisis.length ? (
            <section className="pn cu-pn">
              <header className="pn-t">
                <b>Coûts saisis</b>
                <span className="pn-d">montants fixes, comptés chaque mois de leur période</span>
              </header>
              <div className="pn-c">
                <table className="tb">
                  <thead>
                    <tr>
                      <th>Poste</th>
                      <th className="num">Par mois</th>
                      <th>Période</th>
                      <th>Saisi par</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {v.saisis.map((x) => (
                      <tr key={x.id} data-saisi={x.libelle}>
                        <td>
                          <span className="cu-li">
                            <LogoPlateforme id={x.plateforme} />
                            {x.libelle}
                          </span>
                        </td>
                        <td className="num mono">{montant(x.montant, x.devise)}</td>
                        <td className="t3">
                          {libelleMois(x.depuis)} → {x.jusqua ? libelleMois(x.jusqua) : "en cours"}
                        </td>
                        <td className="t3">{x.par ?? "—"}</td>
                        <td className="num">
                          {!x.jusqua || x.jusqua > v.mois_courant ? (
                            <button type="button" className="bt disc" onClick={() => terminer(x.id)} title={`Dernier mois facturé : ${libelleMois(v.mois_courant)}`}>
                              Arrêter après {libelleMois(v.mois_courant)}
                            </button>
                          ) : null}
                          <button type="button" className="bt disc" onClick={() => retirer(x.id)} aria-label={`Retirer ${x.libelle}`} title="Retirer (saisie erronée)">
                            <Icone nom="trash-2" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </>
      )}
    </>
  );
}
