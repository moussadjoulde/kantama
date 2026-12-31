"use client";
// Observer un service (planche v8 : C:projet-tableaux) : tableau à la Grafana, séries RÉELLES servies par le
// central (relevés de l'agent toutes les 30 s : docker stats, requêtes vues par kamal-proxy, latences des
// sondes). Les ordres signés sont gravés dans les courbes. Un panneau sans source le dit, à sa place.

import { useParams, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Enclos } from "@/components/marque";
import { Fantome } from "@/components/planche";
import { type Annotation, Graphe, GrapheAttente, Kpi, Panneau, PanneauVide, Periode, useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi, type ProjetVue } from "@/lib/api";
import { hhmm, type Mesures, moyenne, nombre, reperes, type Serie, total } from "@/lib/observation";
import "../projet.css";

function Observer() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const base = `/projets/${encodeURIComponent(nom)}`;
  const q = useSearchParams();
  const [p, setP] = useState<ProjetVue | null>(null);
  const [m, setM] = useState<Mesures | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [fenetre, setFenetre] = useState(6 * 3600);
  const [decalage, setDecalage] = useState(0);
  const [intervalle, setIntervalle] = useState(30);
  const tic = useMinuterie(decalage ? 0 : intervalle);
  const [force, setForce] = useState(0);

  useEffect(() => {
    api.get<ProjetVue>(`/v1/projets/${encodeURIComponent(nom)}`).then(setP, (e) => setErreur(e instanceof ErreurApi && e.statut === 404 ? "Projet inconnu." : String(e.message)));
  }, [nom, tic]);

  const services = useMemo(() => {
    const s = new Set<string>();
    for (const x of p?.topologie?.containers ?? []) s.add(x.service);
    for (const x of p?.sondes ?? []) if (x.service) s.add(x.service);
    for (const d of p?.deploiements ?? []) s.add(d.service);
    return [...s].sort();
  }, [p]);
  const sondes = p?.sondes ?? [];
  const service = q.get("service") ?? sondes[0]?.service ?? services[0] ?? null;

  const charger = useCallback(async () => {
    if (!service) return;
    try {
      const fin = decalage ? `&fin=${Math.floor(Date.now() / 1000 - decalage)}` : "";
      setM(await api.get<Mesures>(`/v1/projets/${encodeURIComponent(nom)}/mesures?fenetre=${fenetre}&service=${encodeURIComponent(service)}${fin}`));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Séries illisibles.");
    }
  }, [nom, service, fenetre, decalage]);
  useEffect(() => {
    charger();
  }, [charger, tic, force]);

  useSousMenu("observer", [
    {
      groupe: "Services",
      items: services.map((s) => {
        const so = sondes.filter((x) => x.service === s);
        return { nom: s, href: `${base}/observer?service=${encodeURIComponent(s)}`, etat: so.some((x) => x.ok === false && !x.perimee) ? "panne" : "ok", actif: s === service };
      }),
    },
    { groupe: "Tableaux enregistrés", items: [{ nom: "aucun pour l'instant", href: `${base}/observer${service ? `?service=${encodeURIComponent(service)}` : ""}` }] },
  ], !!p);

  const series = (cle: Serie["cle"]) => (m?.series ?? []).filter((s) => s.cle === cle);
  const une = (cle: Serie["cle"]) => series(cle)[0];
  const xs = m ? reperes(m.debut, m.fin) : [];
  const req = une("req");
  const err = une("err");
  const aRequetes = !!req && total(req.somme) > 0;
  const sondesOk = une("sonde_ok");
  const sondeLat = une("sonde");
  const lat = aRequetes ? { p50: une("p50")?.moy ?? [], p95: une("p95")?.moy ?? [], p99: une("p99")?.moy ?? [] } : { p50: sondeLat?.p50 ?? [], p95: sondeLat?.p95 ?? [], p99: sondeLat?.p99 ?? [] };
  const tauxErreur = aRequetes
    ? req!.somme.map((v, i) => (v ? ((err?.somme[i] ?? 0) / v) * 100 : null))
    : (sondesOk?.moy ?? []).map((v) => (v === null ? null : (1 - v) * 100));
  const routes = series("route").sort((a, b) => total(b.somme) - total(a.somme)).slice(0, 4);
  const dispo = m?.disponibilite_30j;
  const dispoPct = dispo && dispo.mesures ? (1 - dispo.echecs / dispo.mesures) * 100 : null;
  const p95v = moyenne(lat.p95);
  const errPct = aRequetes ? (total(err?.somme ?? []) / total(req!.somme)) * 100 : sondesOk ? (1 - (moyenne(sondesOk.moy) ?? 1)) * 100 : null;
  const ordres = (m?.ordres ?? []).filter((o) => !o.service || o.service === service);
  const annotations: Annotation[] = m
    ? ordres.map((o, i) => ({
        pos: Math.min(1, Math.max(0, (o.at - m.debut) / (m.fin - m.debut))),
        libelle: i === ordres.length - 1 ? `${hhmm(o.at)} · ${o.libelle} signé` : "",
        etat: ["draft", "waiting"].includes(o.statut) ? "attente" : "signe",
      }))
    : [];
  const cpu = series("cpu");
  const mem = series("mem");
  const sonde = sondes.find((x) => x.service === service);
  const casesBarres = m ? Math.max(1, Math.round(m.cases / 2)) : 30;
  const regrouper = (v: (number | null)[]) => Array.from({ length: casesBarres }, (_, i) => v.slice(i * 2, i * 2 + 2).reduce<number | null>((a, b) => (b === null ? a : (a ?? 0) + b), null));
  const reussies = sondesOk ? regrouper(sondesOk.somme) : [];
  const echecs = sondesOk ? regrouper(sondesOk.n.map((n, i) => (n === null ? null : n - (sondesOk.somme[i] ?? 0)))) : [];

  if (erreur && !p) return <p className="k-err">{erreur}</p>;
  return (
    <>
      <div className="tt">
        <div>
          <h1>{service ?? "Observer"}</h1>
          <p>
            {p ? (
              <>
                <i className={`d ${sonde ? (sonde.ok ? "ok" : sonde.perimee ? "" : "panne") : ""}`} />
                {sonde
                  ? `${sonde.ok ? "En ligne" : sonde.perimee ? "Mesure trop ancienne" : "En panne"} · vérifié toutes les ${sonde.intervalle} s depuis le serveur, par l'agent`
                  : "Aucune sonde déclarée pour ce service (health.http dans kantama.yaml) · relevés des conteneurs seulement"}
              </>
            ) : (
              <Fantome>
                <i className="d" />
                En ligne · vérifié toutes les 30 s depuis le serveur, par l&apos;agent
              </Fantome>
            )}
          </p>
        </div>
        <Periode fenetre={fenetre} decalage={decalage} onFenetre={setFenetre} onDecalage={setDecalage} intervalle={intervalle} onIntervalle={setIntervalle} onActualiser={() => setForce((x) => x + 1)} />
      </div>
      {p && !service ? <p className="k-ok">Aucun service relevé : l&apos;agent n&apos;a encore envoyé ni sonde ni mesure de conteneur.</p> : null}
      <div className="kpis k5">
        <Kpi lib="Disponibilité · 30 j" val={dispoPct === null ? "—" : nombre(dispoPct, 2)} unite={dispoPct === null ? "" : "%"} ton={dispoPct !== null && dispoPct < 99 ? "ambre" : ""} sp={sondesOk?.moy} />
        <Kpi
          lib="Requêtes"
          val={aRequetes ? nombre(total(req!.somme) / (m!.fin - m!.debut), 1) : "—"}
          unite={aRequetes ? "r/s" : ""}
          sp={req?.somme}
          note={aRequetes ? undefined : "aucune requête vue par kamal-proxy"}
        />
        <Kpi lib="Latence p95" val={p95v === null ? "—" : nombre(p95v, 0)} unite={p95v === null ? "" : "ms"} sp={lat.p95} note={p95v === null ? "aucune mesure" : undefined} />
        <Kpi lib="Erreurs" val={errPct === null ? "—" : nombre(errPct, 2)} unite={errPct === null ? "" : "%"} ton={errPct !== null && errPct > 5 ? "rouge" : errPct ? "ambre" : ""} sp={tauxErreur} />
        <Kpi
          lib="Erreurs signalées · 24 h"
          val={String(m?.erreurs_24h.total ?? 0)}
          unite={m?.erreurs_24h.total ? "occurrences" : "au format Sentry"}
          ton={m?.erreurs_24h.total ? "ambre" : ""}
          note={m?.erreurs_24h.groupes.length ? m.erreurs_24h.groupes.map((g) => g.titre).join(" · ") : "aucune erreur reçue"}
        />
      </div>
      <div className="g3">
        <Panneau titre="Requêtes par route" unite="r/s">
          {!m && (!p || service) ? (
            <GrapheAttente />
          ) : routes.length ? (
            <>
              {routes.map((r) => (
                <div className="sm" key={r.etiquette}>
                  <span className="sm-l mono">{r.etiquette}</span>
                  <Etincelle valeurs={r.somme} />
                  <span className="sm-v mono">{nombre(total(r.somme) / (m!.fin - m!.debut), 1)} r/s</span>
                </div>
              ))}
              <div className="gr-x sm-x">
                {reperes(m!.debut, m!.fin, 4).map((x, i) => (
                  <span key={i}>{x}</span>
                ))}
              </div>
            </>
          ) : (
            <PanneauVide texte="Les routes viennent des journaux de kamal-proxy : seuls les services « app » déployés par l'agent en ont." />
          )}
        </Panneau>
        <Panneau titre="Latence" coeur unite="ms" droite={<span className="t4">{aRequetes ? "requêtes vues par kamal-proxy" : "sondes de santé"}</span>}>
          {!m && (!p || service) ? (
            <GrapheAttente />
          ) : lat.p50.some((v) => v !== null) ? (
            <Graphe xs={xs} unite="ms" annotations={annotations} series={[{ nom: "p50", valeurs: lat.p50 }, { nom: "p95", valeurs: lat.p95 }, { nom: "p99", valeurs: lat.p99 }]} />
          ) : (
            <PanneauVide texte="Aucune latence mesurée sur cette fenêtre." />
          )}
        </Panneau>
        <Panneau titre="Taux d'erreur" coeur unite="%" droite={<span className="t4">{aRequetes ? "réponses 5xx" : "sondes en échec"}</span>}>
          {!m && (!p || service) ? (
            <GrapheAttente />
          ) : tauxErreur.some((v) => v !== null) ? (
            <Graphe xs={xs} unite="%" maxi={Math.max(1, ...tauxErreur.map((v) => v ?? 0))} annotations={annotations.map((a) => ({ ...a, libelle: "" }))} series={[{ nom: service ?? "", ton: undefined, valeurs: tauxErreur }]} />
          ) : (
            <PanneauVide texte="Ni requêtes ni sondes sur cette fenêtre." />
          )}
        </Panneau>
        <Panneau titre="Sondes par résultat" unite={m ? `par ${Math.round((m.pas * 2) / 60)} min` : ""}>
          {!m && (!p || service) ? (
            <GrapheAttente />
          ) : sondesOk ? (
            <Graphe xs={xs} unite="nombre" barres series={[{ nom: "réussies", valeurs: reussies }, { nom: "en échec", ton: "rouge", valeurs: echecs }]} />
          ) : (
            <PanneauVide texte="Aucune sonde déclarée pour ce service." />
          )}
        </Panneau>
        <Panneau titre="Processeur · conteneurs" unite="%">
          {!m && (!p || service) ? (
            <GrapheAttente />
          ) : cpu.length ? (
            <Graphe xs={xs} unite="%" annotations={annotations.map((a) => ({ ...a, libelle: "" }))} series={cpu.map((s) => ({ nom: s.etiquette, valeurs: s.moy }))} />
          ) : (
            <PanneauVide texte="Aucun conteneur relevé (docker stats) pour ce service." />
          )}
        </Panneau>
        <Panneau titre="Mémoire · conteneurs" unite="Mo">
          {!m && (!p || service) ? (
            <GrapheAttente />
          ) : mem.length ? (
            <Graphe xs={xs} unite="Mo" series={mem.map((s) => ({ nom: s.etiquette, valeurs: s.moy.map((v) => (v === null ? null : v / 2 ** 20)) }))} />
          ) : (
            <PanneauVide texte="Aucun conteneur relevé (docker stats) pour ce service." />
          )}
        </Panneau>
      </div>
      <Panneau titre="Ordres sur ce service">
        <div className="fr">
          {m
            ? ordres.map((o) => (
                <span key={o.id} className={`fr-o${(o.at - m.debut) / (m.fin - m.debut) > 0.7 ? " k-fr-d" : ""}`} style={{ left: `${(((o.at - m.debut) / (m.fin - m.debut)) * 100).toFixed(1)}%` }}>
                  <Enclos part={["draft", "waiting"].includes(o.statut) ? o.signees / o.requises : 1} taille={12} etat={["draft", "waiting"].includes(o.statut) ? "attente" : "signe"} />
                  <span>
                    {hhmm(o.at)} · {o.action}
                    {["draft", "waiting"].includes(o.statut) ? ` · ${o.signees}/${o.requises}` : ""}
                  </span>
                </span>
              ))
            : null}
          <i className="fr-l" />
        </div>
        <div className="gr-x">
          {m ? reperes(m.debut, m.fin, 4).map((x, i) => <span key={i}>{x}</span>) : null}
        </div>
        {m && ordres.length === 0 ? <p className="k-fr-vide">Aucun ordre signé sur cette fenêtre.</p> : null}
      </Panneau>
      {erreur ? <p className="k-err">{erreur}</p> : null}
    </>
  );
}

function Etincelle({ valeurs }: { valeurs: (number | null)[] }) {
  const v = valeurs.map((x) => x ?? 0);
  const mx = Math.max(...v, 0.0001) * 1.1;
  const d = v.map((x, i) => `${((i * 600) / Math.max(v.length - 1, 1)).toFixed(1)},${(30 - (x / mx) * 30).toFixed(1)}`).join(" L");
  return (
    <svg className="sp" viewBox="0 0 600 30" preserveAspectRatio="none">
      <path d={`M${d}`} />
    </svg>
  );
}

export default function PageObserver() {
  return (
    <Suspense>
      <Observer />
    </Suspense>
  );
}
