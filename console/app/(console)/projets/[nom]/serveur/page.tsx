"use client";
// Lot N1 : ressources du SERVEUR du projet (processeur, mémoire, charge, disques, inodes, réseau), lues par l'agent
// dans /proc et par statfs, toutes les 30 s. Les séries, la prévision « disque plein » et les alertes viennent du
// central (GET /v1/projets/{nom}/hote). Les seuils se règlent ici, par un gestionnaire. Rien ici n'ordonne quoi que
// ce soit : agir reste un ordre signé.

import { useParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Graphe, Kpi, Panneau, PanneauVide, Periode, useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi } from "@/lib/api";
import {
  chargeParCoeur, debit, detailPrevision, type DisqueHote, dureeDepuis, etatDisque, etatPrevision, phrasePrevision, serieHote, type SeuilsHote, type VueHote,
} from "@/lib/hote";
import { nombre, octets, reperes } from "@/lib/observation";
import { Securite } from "./Securite";
import "../../../plateformes.css";
import "../projet.css";

const CHAMPS: { k: keyof SeuilsHote; lib: string; unite: string; aide: string }[] = [
  { k: "disque", lib: "Disque · alerte", unite: "%", aide: "espace utilisé d'un point de montage" },
  { k: "disque_panne", lib: "Disque · panne", unite: "%", aide: "au-delà : panne (SMS si choisi)" },
  { k: "inodes", lib: "Inodes", unite: "%", aide: "fichiers impossibles à créer à 100 %" },
  { k: "memoire", lib: "Mémoire", unite: "%", aide: "soutenue pendant la durée ci-dessous" },
  { k: "processeur", lib: "Processeur", unite: "%", aide: "soutenu pendant la durée ci-dessous" },
  { k: "charge", lib: "Charge par cœur", unite: "", aide: "charge sur 1 min ÷ nombre de cœurs" },
  { k: "soutien_s", lib: "Durée de soutien", unite: "s", aide: "processeur, mémoire, charge" },
  { k: "prevision_j", lib: "Prévision · alerte", unite: "j", aide: "disque plein dans N jours ou moins" },
  { k: "prevision_panne_j", lib: "Prévision · panne", unite: "j", aide: "disque plein très bientôt" },
];

const ton = (e: "ok" | "alerte" | "panne") => (e === "panne" ? "rouge" : e === "alerte" ? "ambre" : "");

function Serveur() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<VueHote | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [fenetre, setFenetre] = useState(6 * 3600);
  const [decalage, setDecalage] = useState(0);
  const [intervalle, setIntervalle] = useState(30);
  const [force, setForce] = useState(0);
  const tic = useMinuterie(decalage ? 0 : intervalle);
  const [saisie, setSaisie] = useState<Record<string, string> | null>(null);
  const [erreurChamp, setErreurChamp] = useState<{ champ?: string; message: string } | null>(null);
  const [envoi, setEnvoi] = useState(false);

  const charger = useCallback(async () => {
    try {
      const fin = decalage ? `&fin=${Math.floor(Date.now() / 1000 - decalage)}` : "";
      setV(await api.get<VueHote>(`/v1/projets/${encodeURIComponent(nom)}/hote?fenetre=${fenetre}${fin}`));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : e instanceof Error ? e.message : "Relevé illisible.");
    }
  }, [nom, fenetre, decalage]);
  useEffect(() => {
    charger();
  }, [charger, tic, force]);

  const r = v?.releve ?? null;
  const s = v?.seuils;
  useSousMenu("serveur", [
    {
      groupe: "Disques",
      items: (r?.disks ?? []).map((d) => ({ nom: d.mount, href: `#disque-${encodeURIComponent(d.mount)}`, etat: s ? etatDisque(d, s) : "" })),
    },
  ]);

  const enregistrer = async (defauts = false) => {
    if (!saisie && !defauts) return;
    setEnvoi(true);
    setErreurChamp(null);
    try {
      const corps: Record<string, number | boolean> = {};
      if (defauts) corps.defauts = true;
      else
        for (const [k, x] of Object.entries(saisie ?? {})) {
          const n = Number(String(x).replace(",", "."));
          if (String(x).trim() === "" || !Number.isFinite(n)) throw new ErreurApi(422, "nombre attendu", k);
          corps[k] = n;
        }
      await api.put(`/v1/projets/${encodeURIComponent(nom)}/hote/seuils`, corps);
      setSaisie(null);
      setForce((x) => x + 1);
    } catch (e) {
      setErreurChamp(e instanceof ErreurApi ? { champ: e.champ, message: e.message } : { message: "Enregistrement impossible." });
    } finally {
      setEnvoi(false);
    }
  };

  if (erreur && !v) return <p className="k-err">{erreur}</p>;
  const xs = v ? reperes(v.debut, v.fin) : [];
  const disquePlein = (r?.disks ?? []).reduce<DisqueHote | null>((a, d) => (a === null || (d.used_pct ?? 0) > (a.used_pct ?? 0) ? d : a), null);
  const charge = chargeParCoeur(r);
  const age = v?.releve_le ? Math.max(0, Math.round(Date.now() / 1000 - v.releve_le)) : null;
  const ifaces = r?.net.map((n) => n.iface) ?? [];
  const montages = r?.disks.map((d) => d.mount) ?? [];

  return (
    <>
      <div className="tt">
        <div>
          <h1>Serveur</h1>
          <p>
            <i className={`d ${r && !r.unavailable && age !== null && age < 180 ? "ok" : ""}`} />
            {v?.agent ? `${v.agent.hote} · agent ${v.agent.version}` : "Aucun agent pour ce projet"}
            {age !== null ? ` · relevé il y a ${age < 120 ? `${age} s` : `${Math.round(age / 60)} min`}` : ""}
            {r?.uptime ? ` · démarré depuis ${dureeDepuis(r.uptime)}` : ""}
          </p>
        </div>
        <Periode fenetre={fenetre} decalage={decalage} onFenetre={setFenetre} onDecalage={setDecalage} intervalle={intervalle} onIntervalle={setIntervalle} onActualiser={() => setForce((x) => x + 1)} />
      </div>

      <div className="kpis k5">
        <Kpi lib="Processeur" val={r?.cpu == null ? "—" : nombre(r.cpu, 1)} unite={r?.cpu == null ? "" : "%"} sp={serieHote(v, "h_cpu")}
          ton={r?.cpu != null && s && r.cpu >= s.processeur ? "ambre" : ""} note={r?.cores ? undefined : "en attente du 2e relevé"} />
        <Kpi lib="Mémoire" val={r?.mem_pct == null ? "—" : nombre(r.mem_pct, 1)} unite={r?.mem_pct == null ? "" : "%"} sp={serieHote(v, "h_mem")}
          ton={r?.mem_pct != null && s && r.mem_pct >= s.memoire ? "ambre" : ""} />
        <Kpi lib="Charge · 1 min" val={r?.load1 == null ? "—" : nombre(r.load1, 2)} unite={r?.cores ? `${r.cores} cœurs` : ""} sp={serieHote(v, "h_load1")}
          ton={charge !== null && s && charge >= s.charge ? "ambre" : ""} />
        <Kpi lib={disquePlein ? `Disque ${disquePlein.mount}` : "Disque"} val={disquePlein?.used_pct == null ? "—" : nombre(disquePlein.used_pct, 1)}
          unite={disquePlein?.used_pct == null ? "" : "%"} sp={disquePlein ? serieHote(v, "h_disk", disquePlein.mount) : []}
          ton={disquePlein && s ? ton(etatDisque(disquePlein, s)) : ""} />
        <Kpi lib="Mémoire installée" val={r?.mem_total ? octets(r.mem_total) : "—"}
          note={r?.mem_available != null ? `${octets(r.mem_available)} disponibles${r.swap_total ? ` · échange ${nombre(r.swap_pct ?? 0, 0)} %` : " · sans échange"}` : "—"} />
      </div>

      <div className="g3">
        <Panneau titre="Processeur" unite="%">
          {serieHote(v, "h_cpu").some((x) => x !== null) ? (
            <Graphe xs={xs} unite="%" maxi={100} seuil={s?.processeur} series={[{ nom: "occupé", valeurs: serieHote(v, "h_cpu") }]} />
          ) : (
            <PanneauVide texte="Aucun relevé du processeur sur cette fenêtre." />
          )}
        </Panneau>
        <Panneau titre="Mémoire" unite="%">
          {serieHote(v, "h_mem").some((x) => x !== null) ? (
            <Graphe xs={xs} unite="%" maxi={100} seuil={s?.memoire}
              series={[{ nom: "utilisée", valeurs: serieHote(v, "h_mem") }, ...(r?.swap_total ? [{ nom: "échange", valeurs: serieHote(v, "h_swap") }] : [])]} />
          ) : (
            <PanneauVide texte="Aucun relevé de la mémoire sur cette fenêtre." />
          )}
        </Panneau>
        <Panneau titre="Charge" unite={r?.cores ? `${r.cores} cœurs` : ""}>
          {serieHote(v, "h_load1").some((x) => x !== null) ? (
            <Graphe xs={xs} unite="" seuil={s && r?.cores ? s.charge * r.cores : undefined}
              series={[{ nom: "1 min", valeurs: serieHote(v, "h_load1") }, { nom: "5 min", valeurs: serieHote(v, "h_load5") }, { nom: "15 min", valeurs: serieHote(v, "h_load15") }]} />
          ) : (
            <PanneauVide texte="Aucun relevé de la charge sur cette fenêtre." />
          )}
        </Panneau>
        <Panneau titre="Disques" unite="% utilisé">
          {montages.length ? (
            <Graphe xs={xs} unite="%" maxi={100} seuil={s?.disque} series={montages.map((m) => ({ nom: m, valeurs: serieHote(v, "h_disk", m) }))} />
          ) : (
            <PanneauVide texte="Aucun disque relevé (statfs)." />
          )}
        </Panneau>
        <Panneau titre="Réseau" unite="Ko/s">
          {ifaces.length ? (
            <Graphe xs={xs} unite="Ko/s"
              series={ifaces.flatMap((i) => [
                { nom: `${i} reçu`, valeurs: serieHote(v, "h_rx", i).map((x) => (x === null ? null : x / 1024)) },
                { nom: `${i} envoyé`, valeurs: serieHote(v, "h_tx", i).map((x) => (x === null ? null : x / 1024)) },
              ])} />
          ) : (
            <PanneauVide texte="Aucune interface relevée (boucle locale et interfaces des conteneurs exclues)." />
          )}
        </Panneau>
        <Panneau titre="Alertes du serveur" droite={<span className="t4">{v?.alertes.length ? `${v.alertes.length} en cours` : "aucune"}</span>}>
          {v?.alertes.length ? (
            <ul className="k-hote-al">
              {v.alertes.map((a) => (
                <li key={a.id}>
                  <i className={`d ${a.gravite === "panne" ? "panne" : "alerte"}`} />
                  <span>
                    <b>{a.titre}</b>
                    <small>{a.detail}</small>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <PanneauVide texte="Aucun seuil franchi." />
          )}
        </Panneau>
      </div>

      <section className="pn cu-pn">
        <header className="pn-t">
          <b>Disques</b>
          <span className="pn-d">comme df : la réserve de root ne compte pas comme disponible</span>
        </header>
        <div className="pn-c">
          {r?.disks.length ? (
            <table className="tb">
              <thead>
                <tr>
                  <th>Point de montage</th>
                  <th>Type</th>
                  <th className="num">Utilisé</th>
                  <th className="num">Disponible</th>
                  <th className="num">Taille</th>
                  <th className="num">Inodes</th>
                  <th>Prévision</th>
                </tr>
              </thead>
              <tbody>
                {r.disks.map((d) => {
                  const p = v?.previsions[d.mount];
                  const e = s ? etatDisque(d, s) : "ok";
                  const ep = s ? etatPrevision(p, s) : "ok";
                  return (
                    <tr key={d.mount} id={`disque-${encodeURIComponent(d.mount)}`} data-disque={d.mount}>
                      <td className="mono">
                        <i className={`d ${e === "ok" ? "ok" : e}`} /> {d.mount}
                      </td>
                      <td className="t3">{d.fs}</td>
                      <td className="num mono">
                        {d.used != null ? octets(d.used) : "—"} · {d.used_pct != null ? `${nombre(d.used_pct, 1)} %` : "—"}
                      </td>
                      <td className="num mono">{d.avail != null ? octets(d.avail) : "—"}</td>
                      <td className="num mono">{d.total != null ? octets(d.total) : "—"}</td>
                      <td className="num mono">{d.inodes ? `${nombre(d.inodes_pct ?? 0, 1)} %` : "—"}</td>
                      <td title={p?.methode}>
                        <span className={ep === "ok" ? "t2" : `k-hote-${ep}`}>{phrasePrevision(p)}</span>
                        {detailPrevision(p) ? <small className="t4"> · {detailPrevision(p)}</small> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <p className="gc-p">Aucun disque relevé.</p>
          )}
          <p className="gc-p">
            Prévision : moindres carrés sur la moyenne horaire de l&apos;espace utilisé, 7 jours au plus ; rien n&apos;est estimé avant 24 h et 12 heures
            relevées.
          </p>
        </div>
      </section>

      <section className="pn cu-pn">
        <header className="pn-t">
          <b>Seuils d&apos;alerte</b>
          <span className="pn-d">
            {v?.gestionnaire ? "réglés par un gestionnaire · inscrits au journal" : "réglables par un gestionnaire de l'espace"}
          </span>
        </header>
        {s && v ? (
          <form className="cu-form k-hote-seuils" onSubmit={(e) => (e.preventDefault(), enregistrer())}>
            {CHAMPS.map((c) => {
              const err = erreurChamp?.champ === c.k ? erreurChamp.message : null;
              const val = saisie?.[c.k] ?? String(s[c.k]).replace(".", ",");
              return (
                <div className="ch" key={c.k}>
                  <label htmlFor={`hs-${c.k}`}>{c.lib}</label>
                  <div className={`in-f mono${err ? " err" : ""}`}>
                    <input id={`hs-${c.k}`} value={val} inputMode="decimal" disabled={!v.gestionnaire || !v.droit}
                      onChange={(e) => (setSaisie((x) => ({ ...(x ?? {}), [c.k]: e.target.value })), setErreurChamp(null))} />
                    {c.unite ? <span className="t4">{c.unite}</span> : null}
                  </div>
                  <small className={err ? "err" : undefined}>
                    {err ?? `${c.aide} · défaut ${String(v.defauts[c.k]).replace(".", ",")}`}
                  </small>
                </div>
              );
            })}
            {v.gestionnaire && v.droit ? (
              <div className="cu-bt">
                <button type="button" className="bt disc" disabled={envoi} onClick={() => enregistrer(true)}>
                  Valeurs par défaut
                </button>
                <button type="submit" className="bt sec" disabled={envoi || !saisie}>
                  {envoi ? "Enregistrement…" : "Enregistrer"}
                </button>
              </div>
            ) : null}
            {erreurChamp && !erreurChamp.champ ? (
              <p className="k-err" role="alert">
                <Icone nom="alert-triangle" />
                {erreurChamp.message}
              </p>
            ) : null}
          </form>
        ) : null}
      </section>
      {erreur ? <p className="k-err">{erreur}</p> : null}

      {/* Avis sur le relevé : sous les graphes, pour que leur arrivée ne déplace pas les mesures. */}
      {v && !r ? (
        <p className="k-ok">
          Aucun relevé du serveur pour l&apos;instant. L&apos;agent le joint à ses mesures toutes les 30 s depuis sa version qui lit /proc ; un agent plus
          ancien est à mettre à jour.
        </p>
      ) : null}
      {r?.unavailable ? <p className="k-err">{r.unavailable}</p> : null}
      {r && r.errors.length ? <p className="k-ok">Lectures incomplètes : {r.errors.join(" · ")}</p> : null}

      {/* Lot N9 : sécurité de l'hôte, lue par l'agent sans commande ; en dernier, et seulement une fois la page chargée : son
          arrivée ne déplace rien. */}
      {v ? <Securite nom={nom} tic={tic + force} /> : null}
    </>
  );
}

export default function PageServeur() {
  return (
    <Suspense>
      <Serveur />
    </Suspense>
  );
}
