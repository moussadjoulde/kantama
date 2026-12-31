"use client";
// Sauvegardes de tout l'espace (planche v8 : C:sauvegardes). Lot 5.
// Une ligne par sauvegarde déclarée de chaque projet ; « Essai de restauration » prépare un ordre signé.

import Link from "next/link";
import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { Aire, Graphe, Periode } from "@/components/planche";
import { Enclos } from "@/components/marque";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, type LigneSauvegardesEspace, type OrdreVue, type SauvegardesEspace } from "@/lib/api";
import { useFlux, useInventaire } from "@/lib/flux";
import { dureeMs, heure, taille } from "@/lib/ordre";
import { EtatEssai } from "./communs";
import "./sauvegardes.css";

const JOUR = 86400;
const TONS = ["fort", "moyen", "faible"] as const;

function etatLigne(l: LigneSauvegardesEspace, t: number): "ok" | "alerte" | "panne" {
  if (l.agent?.muet || l.derniere_erreur || l.dernier_essai?.status === "failed") return "panne";
  if (!l.dernier_essai || !l.derniere || t > l.next_at + Math.min(l.every, 3600)) return "alerte";
  return "ok";
}

const GO = 1024 ** 3;

/** Taille par jour et par projet (planche : courbes Grafana en Go) ; un jour sans sauvegarde garde la taille précédente. */
function series(tailles: SauvegardesEspace["tailles"], jours: number, projets?: string[]) {
  const fin = Math.floor(Date.now() / 1000 / JOUR) * JOUR;
  const debut = fin - (jours - 1) * JOUR;
  const noms = projets ?? [...new Set(tailles.map((x) => x.projet))].slice(0, 3);
  return {
    debut,
    noms,
    series: noms.map((p) => {
      let dernier = 0;
      return {
        nom: p,
        vals: Array.from({ length: jours }, (_, k) => {
          const x = tailles.find((y) => y.projet === p && y.jour === debut + k * JOUR);
          if (x) dernier = x.octets;
          return Math.round((dernier / GO) * 100) / 100;
        }),
      };
    }),
  };
}

function Courbes({ tailles, jours }: { tailles: SauvegardesEspace["tailles"]; jours: number }) {
  if (!tailles.length) return <p className="sv-vide">Aucune sauvegarde réussie sur {jours} jours.</p>;
  const { debut, series: ss } = series(tailles, jours);
  const f = new Intl.DateTimeFormat("fr-FR", { day: "numeric", month: "short" });
  const xs = [0, 0.25, 0.5, 0.75, 1].map((k) => f.format(new Date((debut + k * (jours - 1) * JOUR) * 1000)));
  return <Graphe h={170} xs={xs} unite="Go" series={ss} />;
}

export default function SauvegardesEspacePage() {
  const [v, setV] = useState<SauvegardesEspace | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [ouvert, setOuvert] = useState<OrdreVue | null>(null);
  const [enCours, setEnCours] = useState<string | null>(null);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<SauvegardesEspace>("/v1/sauvegardes"));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Chargement impossible.");
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("ordre.execute") || e.type.startsWith("sauvegarde.")) charger();
  });
  // Les copies et essais viennent de l'inventaire de l'agent, envoyé après le résultat ou l'avis.
  useInventaire(() => charger());

  async function essayer(l: LigneSauvegardesEspace) {
    setErreur(null);
    setEnCours(`${l.projet}/${l.nom}`);
    try {
      setOuvert(await api.post<OrdreVue>("/v1/ordres/preparation", { projet: l.projet, env: l.env, action: "core.backup.test", params: { backup: l.nom } }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setEnCours(null);
    }
  }

  const t = Date.now() / 1000;
  const lignes = v?.sauvegardes ?? [];
  const aJour = lignes.filter((l) => l.derniere && t - l.derniere.at <= Math.max(JOUR, l.every)).length;
  const testees = lignes.filter((l) => l.dernier_essai?.status === "succeeded").length;
  const avecCopie = lignes.filter((l) => l.copies > 0).length;
  const stockage = lignes.reduce((n, l) => n + l.stockage, 0);
  const tailles = useMemo(() => v?.tailles ?? [], [v]);
  const [periode, setPeriode] = useState("7 j");
  const jours = periode === "30 j" ? 30 : 7;
  const total = useMemo(() => {
    const t = series(tailles, 30, [...new Set(tailles.map((x) => x.projet))]).series;
    return Array.from({ length: 30 }, (_, k) => t.reduce((n, x) => n + x.vals[k], 0));
  }, [tailles]);

  return (
    <>
      <div className="tt">
        <div>
          <h1>Sauvegardes</h1>
          <p>Une sauvegarde n&apos;existe que si sa restauration a été essayée</p>
        </div>
        <div className="tt-d">
          <Periode choix={["7 j", "30 j"]} actif={periode} onChoix={setPeriode} onActualiser={charger} />
        </div>
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {/* Tout ce qui suit est neuf à l'arrivée des sauvegardes : remplacé d'un coup, à sa place. */}
      <Fragment key={v ? "sauvegardes" : "attente"}>
      <div className="kpis" style={{ gridTemplateColumns: "repeat(4,minmax(0,1fr))" }}>
        <div className={`kpi ${aJour < lignes.length ? "st-ambre" : "st-ok"}`}>
          <span className="kpi-l">Sauvegardes · 24 h</span>
          <span className="kpi-v">
            <b>{v ? aJour : "—"}</b>
            <span>/ {lignes.length}</span>
          </span>
          <span className="kpi-n">{v ? `${v.faites_24h} réussie${v.faites_24h > 1 ? "s" : ""}, ${v.echecs_24h} échec${v.echecs_24h > 1 ? "s" : ""}` : ""}</span>
        </div>
        <div className={`kpi ${testees < avecCopie ? "st-ambre" : "st-ok"}`}>
          <span className="kpi-l">Testées par restauration</span>
          <span className="kpi-v">
            <b>{v ? testees : "—"}</b>
            <span>/ {avecCopie}</span>
          </span>
          <span className="kpi-n">{avecCopie - testees > 0 ? `${avecCopie - testees} sans essai réussi` : "toutes essayées"}</span>
        </div>
        <div className="kpi st-ok">
          <span className="kpi-l">Dernier essai</span>
          <span className="kpi-v">
            <b>{v?.dernier_essai ? heure(v.dernier_essai.at) : "—"}</b>
          </span>
          <span className="kpi-n">{v?.dernier_essai ? `${v.dernier_essai.projet} · ${v.dernier_essai.duree_ms != null ? dureeMs(v.dernier_essai.duree_ms) : ""}` : "aucun"}</span>
        </div>
        <div className="kpi st-ok">
          <span className="kpi-l">Stockage chiffré</span>
          <span className="kpi-v">
            <b>{taille(stockage)}</b>
          </span>
          {total.some((x) => x > 0) ? <Aire vals={total} c="#73BF69" /> : <span className="kpi-n">sur les serveurs des agents</span>}
        </div>
      </div>

      <section className="pn">
        <header className="pn-t">
          <b>Sauvegardes par base</b>
          <span className="pn-d">chiffrées par l&apos;agent avant d&apos;être écrites sur le serveur</span>
        </header>
        <div className="pn-c">
          <table className="tb sv-t">
            <thead>
              <tr>
                <th>Projet</th>
                <th>Sauvegarde</th>
                <th className="num">Taille</th>
                <th>Dernière</th>
                <th>Essai de restauration</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {v === null ? (
                <tr>
                  <td colSpan={6} className="k-pouls t4">
                    chargement…
                  </td>
                </tr>
              ) : null}
              {v && lignes.length === 0 ? (
                <tr>
                  <td colSpan={6} className="t4">
                    Aucun projet ne déclare de sauvegarde (bloc <span className="mono">backups</span> de kantama.yaml).
                  </td>
                </tr>
              ) : null}
              {lignes.map((l) => (
                <tr key={`${l.projet}/${l.nom}`}>
                  <td>
                    <i className={`d ${etatLigne(l, t)}`} />
                    <Link href={`/projets/${encodeURIComponent(l.projet)}/sauvegardes`}>{l.projet}</Link>
                  </td>
                  <td>
                    {l.nom} <span className="t4">· {l.kind === "postgres" ? `postgres · ${l.database}` : (l.volume ?? l.path)}</span>
                  </td>
                  <td className="num mono">{l.derniere ? taille(l.derniere.size) : "—"}</td>
                  <td className="mono">
                    {l.derniere_erreur && (!l.derniere || l.derniere_erreur.at > l.derniere.at) ? (
                      <span className="rouge">échec · {heure(l.derniere_erreur.at)}</span>
                    ) : l.derniere ? (
                      heure(l.derniere.at)
                    ) : (
                      <span className="t4">aucune</span>
                    )}
                  </td>
                  <td>
                    <EtatEssai e={l.dernier_essai} />
                  </td>
                  <td>
                    <button type="button" className="bt sec-bleu" disabled={!!enCours || !l.copies || l.running || !!l.agent?.muet} onClick={() => essayer(l)}>
                      <Enclos part={1} taille={12} etat="attente" />
                      Essai de restauration
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="gc-2e">
        <section className="pn">
          <header className="pn-t">
            <b>Taille des sauvegardes</b>
            <span className="pn-u">Go</span>
          </header>
          <div className="pn-c">
            <Courbes tailles={tailles} jours={jours} />
          </div>
        </section>
        <section className="pn">
          <header className="pn-t">
            <b>Ce que fait un essai de restauration</b>
          </header>
          <div className="pn-c">
            {[
              ["1", "Restaure dans un conteneur jetable", "sur le serveur, sans réseau, jamais sur la base en place"],
              ["2", "Compte et compare", "empreinte du fichier, tables et lignes, requête témoin déclarée"],
              ["3", "Détruit le conteneur", "et signe son résultat, inscrit dans le journal chaîné"],
            ].map(([n, ti, d]) => (
              <div className="gc-pas" key={n}>
                <b>{n}</b>
                <div>
                  <b>{ti}</b>
                  <span>{d}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
      </Fragment>

      {ouvert ? (
        <TiroirOrdre
          ordre={ouvert}
          onFermer={() => setOuvert(null)}
          onChange={(o) => {
            setOuvert(o);
            charger();
          }}
        />
      ) : null}
    </>
  );
}
