"use client";
// §67 : sondes extérieures. Le CENTRAL interroge les adresses publiques du projet depuis Internet (et non depuis le serveur,
// comme les sondes de l'agent) : il voit ce que voient les visiteurs, même quand le serveur, son tunnel ou son DNS est tombé.
// Panne après 2 échecs de suite ; l'alerte dit si l'agent est muet aussi (serveur coupé) ou connecté (injoignable d'Internet).

import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi, type SondeExterieure, type VueExterieur } from "@/lib/api";
import { ilYA } from "@/lib/ordre";
import "../projet.css";
import "./exterieur.css";

const INTERVALLES: [number, string][] = [
  [60, "toutes les minutes"],
  [300, "toutes les 5 min"],
  [900, "toutes les 15 min"],
  [3600, "toutes les heures"],
];

type Formulaire = { url: string; nom: string; attendu: string; mot_cle: string; intervalle: number };
const VIDE: Formulaire = { url: "https://", nom: "", attendu: "200-399", mot_cle: "", intervalle: 60 };

function message(e: unknown): string {
  if (e instanceof ErreurApi && e.statut === 403) return "Réservé au propriétaire de l'espace et aux membres qui signent dans tous les environnements.";
  return e instanceof Error ? e.message : "Opération impossible.";
}

function etat(x: SondeExterieure): "ok" | "alerte" | "panne" | "" {
  if (!x.active || x.ok === null) return "";
  if (x.ok) return "ok";
  return x.echecs >= 2 ? "panne" : "alerte";
}

function Barres({ x }: { x: SondeExterieure }) {
  const max = Math.max(200, ...x.recentes.map((r) => r[2] ?? 0));
  return (
    <span className="ex-bar" aria-label={`${x.recentes.length} dernières mesures`}>
      {x.recentes.slice(-30).map(([at, ok, lat]) => (
        <i key={at} className={ok ? "" : "ko"} style={{ height: `${ok ? Math.max(12, ((lat ?? 0) / max) * 100) : 100}%` }} title={`${new Date(at * 1000).toLocaleTimeString("fr-FR")} · ${ok ? `${lat} ms` : "échec"}`} />
      ))}
    </span>
  );
}

function Certificat({ x }: { x: SondeExterieure }) {
  if (!x.url.startsWith("https://")) return <span className="t4">http</span>;
  if (!x.cert_expire_le) return <span className="t4">—</span>;
  const j = Math.floor((x.cert_expire_le - Date.now() / 1000) / 86400);
  return <span className={j <= 3 ? "rouge" : j <= 14 ? "ambre" : "t3"}>{j <= 0 ? "expiré" : `${j} j`}</span>;
}

export default function Exterieur() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const base = `/v1/projets/${encodeURIComponent(nom)}/exterieur`;
  const [v, setV] = useState<VueExterieur | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [f, setF] = useState<Formulaire | null>(null);
  const [enCours, setEnCours] = useState<string | null>(null);
  const [aRetirer, setARetirer] = useState<string | null>(null);
  const tic = useMinuterie(20);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<VueExterieur>(base));
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : message(e));
    }
  }, [base]);
  useEffect(() => {
    charger();
  }, [charger, tic]);
  useSousMenu("exterieur", [
    { groupe: "Adresses sondées", items: (v?.sondes ?? []).map((x) => ({ nom: x.nom || x.hote, href: `#sx-${x.id}`, etat: etat(x) || undefined })) },
  ]);

  async function geste(cle: string, f: () => Promise<unknown>) {
    setEnCours(cle);
    setErreur(null);
    try {
      await f();
      await charger();
    } catch (e) {
      setErreur(message(e));
    } finally {
      setEnCours(null);
    }
  }
  const ajouter = () =>
    f &&
    geste("ajout", async () => {
      await api.post(base, { ...f, mot_cle: f.mot_cle || null });
      setF(null);
    });
  const basculer = (x: SondeExterieure) =>
    geste(`a:${x.id}`, () => api.put(`${base}/${x.id}`, { url: x.url, nom: x.nom, attendu: x.attendu, mot_cle: x.mot_cle, intervalle: x.intervalle, active: !x.active }));

  const pannes = (v?.sondes ?? []).filter((x) => etat(x) === "panne").length;
  return (
    <>
      <div className="tt">
        <div>
          <h1>Vu d&apos;Internet</h1>
          <p>
            <i className={`d ${v?.sondes.length ? (pannes ? "panne" : "ok") : ""}`} />
            {v?.sondes.length
              ? `${v.sondes.length} adresse${v.sondes.length > 1 ? "s" : ""} interrogée${v.sondes.length > 1 ? "s" : ""} par Kantama depuis Internet · ${pannes ? `${pannes} injoignable${pannes > 1 ? "s" : ""}` : "toutes joignables"}`
              : "Kantama interroge vos adresses publiques depuis Internet, et non depuis le serveur"}
          </p>
        </div>
        {v && !f && v.sondes.length < v.max ? (
          <button type="button" className="bt sec" onClick={() => setF(VIDE)}>
            <Icone nom="plus" />
            Ajouter une adresse
          </button>
        ) : null}
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      {f ? (
        <section className="pn gb-pl" data-formulaire>
          <header className="pn-t">
            <b>Nouvelle adresse</b>
            <span className="pn-d">publique seulement : une adresse privée ou locale est refusée</span>
          </header>
          <div className="pn-c ex-form">
            <label>
              <span>Adresse</span>
              <input className="mono" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} placeholder="https://boutique.exemple.com/" autoFocus />
            </label>
            <label>
              <span>Nom (facultatif)</span>
              <input value={f.nom} maxLength={60} onChange={(e) => setF({ ...f, nom: e.target.value })} placeholder="Boutique" />
            </label>
            <label>
              <span>Codes attendus</span>
              <input className="mono" value={f.attendu} onChange={(e) => setF({ ...f, attendu: e.target.value })} placeholder="200-399" />
            </label>
            <label>
              <span>Texte attendu dans la page (facultatif)</span>
              <input value={f.mot_cle} maxLength={100} onChange={(e) => setF({ ...f, mot_cle: e.target.value })} placeholder="ex. Ajouter au panier" />
            </label>
            <label>
              <span>Fréquence</span>
              <select value={f.intervalle} onChange={(e) => setF({ ...f, intervalle: Number(e.target.value) })}>
                {INTERVALLES.map(([s, t]) => (
                  <option key={s} value={s}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
            <div className="ex-form-a">
              <button type="button" className="bt disc" onClick={() => setF(null)} disabled={enCours !== null}>
                Annuler
              </button>
              <button type="button" className="bt sec-bleu" onClick={ajouter} disabled={enCours !== null || f.url.length < 9}>
                {enCours === "ajout" ? "Vérification…" : "Ajouter"}
              </button>
            </div>
          </div>
        </section>
      ) : null}

      <section className="pn gb-pl">
        <header className="pn-t">
          <b>Adresses sondées</b>
          <span className="pn-d">{v ? `${v.sondes.length} sur ${v.max} · panne après 2 échecs de suite` : ""}</span>
        </header>
        <div className="pn-c">
          {!v ? (
            <div className="k-pouls" style={{ height: 120, borderRadius: 8, background: "var(--n2)" }} />
          ) : v.sondes.length ? (
            <table className="tb ex-tb">
              <thead>
                <tr>
                  <th>Adresse</th>
                  <th>État</th>
                  <th>Réponse</th>
                  <th>Dernières mesures</th>
                  <th title="Échéance du certificat servi à l'extérieur">Certificat</th>
                  <th>Mesurée</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {v.sondes.map((x) => {
                  const e = etat(x);
                  return (
                    <tr key={x.id} id={`sx-${x.id}`} className={x.active ? undefined : "ex-off"}>
                      <td>
                        <b>{x.nom || x.hote}</b>
                        <span className="mono t4 ex-url">{x.url}</span>
                        {x.mot_cle ? <span className="t4 ex-url">attend « {x.mot_cle} »</span> : null}
                      </td>
                      <td>
                        <span className={`et ${e === "ok" ? "et-ok" : e === "panne" ? "et-panne" : e === "alerte" ? "et-alerte" : "et-n"}`}>
                          <i className={`d ${e}`} />
                          {!x.active ? "en pause" : x.ok === null ? "en attente" : x.ok ? "joignable" : e === "panne" ? "injoignable" : "1 échec"}
                        </span>
                        {x.ok !== null && x.active ? <span className="t4 ex-url">depuis {ilYA(x.depuis)}</span> : null}
                      </td>
                      <td>
                        {x.code ? <span className="mono">{x.code}</span> : null}
                        {x.latence_ms !== null ? <span className="mono t3"> · {x.latence_ms} ms</span> : null}
                        {x.erreur ? <span className="ambre ex-url">{x.erreur}</span> : null}
                      </td>
                      <td>
                        <Barres x={x} />
                      </td>
                      <td>
                        <Certificat x={x} />
                      </td>
                      <td className="t3">{x.derniere ? ilYA(x.derniere) : "—"}</td>
                      <td>
                        {aRetirer === x.id ? (
                          <span className="ex-act">
                            <button type="button" className="bt disc" onClick={() => setARetirer(null)}>
                              Garder
                            </button>
                            <button type="button" className="bt danger" disabled={enCours !== null} onClick={() => geste(`r:${x.id}`, () => api.delete(`${base}/${x.id}`)).then(() => setARetirer(null))}>
                              Retirer
                            </button>
                          </span>
                        ) : (
                          <span className="ex-act">
                            <button type="button" className="bt sec" disabled={enCours !== null || !x.active} onClick={() => geste(`m:${x.id}`, () => api.post(`${base}/${x.id}/essai`, {}))}>
                              <Icone nom="refresh-cw" />
                              {enCours === `m:${x.id}` ? "Mesure…" : "Mesurer"}
                            </button>
                            <button type="button" className="bt disc" disabled={enCours !== null} onClick={() => basculer(x)}>
                              {x.active ? "Pause" : "Reprendre"}
                            </button>
                            <button type="button" className="bt disc" disabled={enCours !== null} onClick={() => setARetirer(x.id)} aria-label={`Retirer ${x.nom || x.hote}`}>
                              <Icone nom="trash-2" />
                            </button>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p className="t3 ex-vide">Aucune adresse : ajoutez l&apos;adresse publique du site ou de l&apos;API pour savoir ce que voient vos visiteurs.</p>
          )}
          {v?.suggestions.length && !f ? (
            <div className="ex-sug">
              <span className="t3">Domaines dont l&apos;agent relève déjà le certificat :</span>
              {v.suggestions.map((u) => (
                <button key={u} type="button" className="bt disc mono" onClick={() => setF({ ...VIDE, url: u })}>
                  <Icone nom="plus" />
                  {u.replace(/^https:\/\//, "").replace(/\/$/, "")}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </section>

      <p className="gb-nt">
        <Icone nom="info" />
        <span>
          Les sondes de l&apos;agent partent du serveur ; celles-ci partent de Kantama, sur Internet. Si le serveur, son tunnel ou son DNS tombe, l&apos;alerte
          « Injoignable depuis Internet » le dit, et précise si l&apos;agent est muet aussi
          {v?.agent ? ` (agent ${v.agent.hote} ${v.agent.connecte ? "connecté en ce moment" : "muet en ce moment"})` : ""}. Seuls le code, la latence et
          l&apos;échéance du certificat sont gardés ; aucune redirection n&apos;est suivie.
        </span>
      </p>
    </>
  );
}
