"use client";
// Vue du projet (planche v8 : C:projet-vue, C:projet-hors-ligne), d'après l'inventaire de son agent.
// Lot 6 : plateformes lues par l'agent (Plateformes.tsx), sous les sondes et les certificats.

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Point } from "@/components/marque";
import { api, type CertificatVue, ErreurApi, type ProjetVue, type SondeVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { date, decoderOrdre, heure, idCourt, ilYA } from "@/lib/ordre";
import "../../alertes/alertes.css";
import { Enclos } from "@/components/marque";
import { Graphe, Kpi, PanneauVide, Panneau, Periode, useMinuterie } from "@/components/projet/Graphes";
import { useSousMenu } from "@/components/projet/SousMenu";
import { derniere, FENETRES, type Mesures, moyenne, nombre, reperes, total, type ConteneurTopo } from "@/lib/observation";
import type { OrdreVue, SauvegardesProjet, Service } from "@/lib/api";
import "./projet.css";
import { Plateformes } from "./Plateformes";

const MUET_S = 60;

function etatService(s: { state: string; health: string }): { cls: string; point: "ok" | "alerte" | "panne" | ""; texte: string } {
  if (s.state !== "running") return { cls: "et-panne", point: "panne", texte: s.state || "arrêté" };
  if (s.health === "unhealthy") return { cls: "et-alerte", point: "alerte", texte: "en échec de santé" };
  if (s.health === "starting") return { cls: "et-alerte", point: "alerte", texte: "démarrage" };
  return { cls: "et-ok", point: "ok", texte: s.health === "healthy" ? "en ligne · sain" : "en ligne" };
}

/** Lot 5 : état d'une sonde (vert/rouge = production ; gris = mesure trop ancienne pour conclure). */
function etatSonde(s: SondeVue): { point: "ok" | "panne" | ""; texte: string; cls: string } {
  if (s.perimee) return { point: "", texte: `pas de mesure depuis ${heure(s.derniere).slice(0, 5)}`, cls: "et-n" };
  if (s.ok) return { point: "ok", texte: `répond · ${s.latence_ms ?? "?"} ms`, cls: "et-ok" };
  return { point: "panne", texte: `${s.erreur ?? "échec"} · ${s.echecs} de suite`, cls: "et-panne" };
}

function etatCertificat(c: CertificatVue, t: number): { point: "ok" | "alerte" | "panne" | ""; texte: string } {
  if (!c.expire_le) return { point: c.tls ? "alerte" : "", texte: c.erreur ?? "illisible" };
  const j = Math.floor((c.expire_le - t) / 86400);
  const quand = c.expire_le <= t ? "expiré" : `${j} j restants`;
  if (c.gravite) return { point: c.gravite, texte: c.valide ? quand : `${quand} · ${c.erreur ?? "refusé"}` };
  return { point: c.valide ? "ok" : "", texte: c.valide ? quand : `${quand} · ${c.erreur ?? "non vérifié"}` };
}

const libelleCourt = (s: number) => FENETRES.find((f) => f.s === s)?.court ?? `${Math.round(s / 3600)} h`;

/** Une ligne par service : conteneurs du projet (carte de l'agent), sinon l'inventaire docker ps. */
function lignesServices(p: ProjetVue, conteneurs: ConteneurTopo[]): { nom: string; image: string; s: Service }[] {
  if (conteneurs.length) {
    const noms = [...new Set(conteneurs.map((c) => c.service))].sort();
    return noms.map((n) => {
      const cs = conteneurs.filter((c) => c.service === n);
      return { nom: n, image: cs[0].image, s: { name: n, image: cs[0].image, state: cs.every((c) => c.state === "running") ? "running" : cs[0].state, health: "" } };
    });
  }
  return p.services.map((s) => ({ nom: s.name, image: s.image, s }));
}

/** Libellé court d'un ordre pour « Derniers ordres » (déclaration lue par la console, paramètres signés). */
function libelleOrdre(o: OrdreVue): string {
  let params: Record<string, unknown> = {};
  try {
    params = decoderOrdre(o.octets).params;
  } catch {
    params = {};
  }
  const v = Object.values(params).filter((x) => typeof x === "string" || typeof x === "number").slice(0, 1).join(" ");
  return `${o.libelle ?? o.action}${v ? ` ${v}` : ""}`;
}

export default function VueProjet() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const base = `/projets/${encodeURIComponent(nom)}`;
  const [p, setP] = useState<ProjetVue | null>(null);
  const [inconnu, setInconnu] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [t, setT] = useState(() => Date.now() / 1000);
  // Partie B : séries de la fenêtre, ordres du projet, sauvegardes (indicateur « Sauvegarde testée »).
  const [m, setM] = useState<Mesures | null>(null);
  const [ordres, setOrdres] = useState<OrdreVue[]>([]);
  const [sauvegardes, setSauvegardes] = useState<SauvegardesProjet | null>(null);
  const [fenetre, setFenetre] = useState(24 * 3600);
  const [decalage, setDecalage] = useState(0);
  const [intervalle, setIntervalle] = useState(30);
  const tic = useMinuterie(decalage ? 0 : intervalle);

  const recharger = useCallback(async () => {
    try {
      const enc = encodeURIComponent(nom);
      const fin = decalage ? `&fin=${Math.floor(Date.now() / 1000 - decalage)}` : "";
      const [pv, mv, ov, sv] = await Promise.all([
        api.get<ProjetVue>(`/v1/projets/${enc}`),
        api.get<Mesures>(`/v1/projets/${enc}/mesures?fenetre=${fenetre}${fin}`).catch(() => null),
        api.get<OrdreVue[]>("/v1/ordres").catch(() => [] as OrdreVue[]),
        api.get<SauvegardesProjet>(`/v1/projets/${enc}/sauvegardes`).catch(() => null),
      ]);
      setM(mv);
      setOrdres(ov.filter((o) => o.projet === nom));
      setSauvegardes(sv);
      setP(pv);
      setInconnu(false); // annoncé entre-temps par son agent
      setErreur(null);
    } catch (e) {
      if (e instanceof ErreurApi && e.statut === 404) setInconnu(true);
      else setErreur(e instanceof Error ? e.message : "Projet illisible.");
    }
  }, [nom, fenetre, decalage]);

  useEffect(() => {
    recharger();
  }, [recharger, tic]);

  useEffect(() => {
    const i = setInterval(() => {
      setT(Date.now() / 1000);
      recharger();
    }, 15000);
    return () => clearInterval(i);
  }, [recharger]);

  useFlux((e) => {
    if (e.type.startsWith("agent.") || e.type.startsWith("projet.") || e.type.startsWith("alerte.")) recharger();
    // Lot 6 : après un geste ou un jeton appliqué, l'agent relit la plateforme puis renvoie son inventaire.
    if (e.type === "ordre.execute") {
      recharger();
      setTimeout(recharger, 1500);
    }
  });

  useSousMenu("vue", [
    { groupe: "Environnements", items: (p?.environnements ?? []).map((e, i) => ({ nom: e, href: base, etat: p?.agent?.statut === "approved" ? "ok" : "", actif: i === 0 })) },
    { groupe: "Serveurs", items: p?.agent ? [{ nom: p.agent.hote, href: `${base}/architecture`, etat: p.agent.statut === "approved" ? "ok" : "alerte" }] : [] },
  ], !!p);

  if (inconnu) {
    return (
      <>
        <div className="tt">
          <div>
            <h1>{nom}</h1>
            <p>Projet inconnu dans cet espace</p>
          </div>
        </div>
        <div className="gb-ban">
          <Icone nom="circle-help" />
          <div>
            <b>Aucun agent n&apos;a annoncé de projet « {nom} »</b>
            <p>Un projet apparaît quand l&apos;agent de son serveur se connecte avec son kantama.yaml. Vérifiez le nom du projet dans le manifeste, ou rattachez le serveur.</p>
          </div>
          <span className="gb-ban-d">
            <Link href="/agents" className="bt sec">
              <Icone nom="server" />
              Agents
            </Link>
          </span>
        </div>
      </>
    );
  }

  if (!p) {
    return (
      <>
        <div className="tt">
          <div>
            <h1>{nom}</h1>
            <p>Chargement…</p>
          </div>
        </div>
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur}
          </p>
        ) : (
          <div className="k-pouls" style={{ height: 160, borderRadius: 8, background: "var(--n2)" }} />
        )}
      </>
    );
  }

  const a = p.agent;
  const sondes = p.sondes ?? [];
  const certificats = p.certificats ?? [];
  const sondesKo = sondes.filter((s) => s.ok === false && !s.perimee).length;
  const approuve = a?.statut === "approved";
  const muet = !a?.dernier_signe || t - a.dernier_signe > MUET_S;
  const horsLigne = !a || !approuve || muet;
  const etat: "ok" | "panne" = horsLigne || sondesKo > 0 ? "panne" : "ok";
  const sous = horsLigne
    ? a
      ? approuve
        ? `hors ligne depuis ${heure(a.dernier_signe).slice(0, 5)} · état daté`
        : `agent ${a.statut === "revoked" ? "révoqué" : a.statut === "pending" ? "en attente d'approbation" : "refusé"}`
      : "aucun agent"
    : `${lignesServices(p, p.topologie?.containers ?? []).length} service${lignesServices(p, p.topologie?.containers ?? []).length > 1 ? "s" : ""} · agent en ligne · état à ${heure(a?.dernier_signe)}`;

  // Partie B (planche C:projet-vue) : indicateurs, services, agent et certificat, courbe, derniers ordres.
  const seriesDe = (cle: string) => (m?.series ?? []).filter((x) => x.cle === cle);
  const req = seriesDe("req");
  const aRequetes = req.some((x) => total(x.somme) > 0);
  const sondeOk = seriesDe("sonde_ok");
  const dispo = m?.disponibilite_30j;
  const dispoPct = dispo && dispo.mesures ? (1 - dispo.echecs / dispo.mesures) * 100 : null;
  const p95s = seriesDe(aRequetes ? "p95" : "sonde").flatMap((x) => (aRequetes ? x.moy : x.p95));
  const p95 = moyenne(p95s);
  const errTotal = total(seriesDe("err").flatMap((x) => x.somme));
  const reqTotal = total(req.flatMap((x) => x.somme));
  const echecsSondes = sondeOk.length ? 1 - (moyenne(sondeOk.flatMap((x) => x.moy)) ?? 1) : null;
  const errPct = aRequetes ? (errTotal / reqTotal) * 100 : echecsSondes === null ? null : echecsSondes * 100;
  const deploye = (p.deploiements ?? []).filter((d) => d.current).sort((x, y) => (y.current!.at ?? 0) - (x.current!.at ?? 0))[0];
  const ordreDeploy = deploye?.current?.order_id ? ordres.find((o) => o.id === deploye.current!.order_id) : undefined;
  const essai = (sauvegardes?.historique ?? []).find((h) => h.sorte === "essai" && h.statut === "succeeded");
  const conteneurs = p.topologie?.containers ?? [];
  const parService = (svc: string, cle: string) => seriesDe(cle).filter((x) => x.service === svc);
  const certificat = certificats[0];
  const xs = m ? reperes(m.debut, m.fin) : [];
  const courbes = aRequetes
    ? [...new Set(req.map((x) => x.service))].sort().map((svc) => ({ nom: svc, valeurs: (req.find((x) => x.service === svc)?.somme ?? []).map((v) => (v === null ? null : v / (m!.pas || 1))) }))
    : [...new Set(seriesDe("cpu").map((x) => x.service))].sort().map((svc) => {
        const ss = parService(svc, "cpu");
        return { nom: svc, valeurs: Array.from({ length: m?.cases ?? 0 }, (_, i) => (ss.some((x) => x.moy[i] !== null) ? ss.reduce((acc, x) => acc + (x.moy[i] ?? 0), 0) : null)) };
      });
  const finDeploy = ordreDeploy?.resultat?.finished_at;
  const annotations = horsLigne && m && a?.dernier_signe
    ? [{ pos: Math.max(0, (a.dernier_signe - m.debut) / (m.fin - m.debut)), libelle: `${heure(a.dernier_signe).slice(0, 5)} · dernier battement` }]
    : m && finDeploy ? [{ pos: (finDeploy - m.debut) / (m.fin - m.debut), libelle: `${heure(finDeploy).slice(0, 5)} · déploiement ${deploye!.current!.commit.slice(0, 7)}` }] : [];
  const derniers = ordres.slice(0, 6);
  const quand = (at: number) => {
    const j = Math.floor(t / 86400) - Math.floor(at / 86400);
    return j === 0 ? heure(at).slice(0, 5) : j === 1 ? "hier" : new Date(at * 1000).toLocaleDateString("fr-FR", { weekday: "short" });
  };

  return (
    <>
      <div className="tt">
        <div>
          <h1>{p.libelle}</h1>
          <p>
            <Point etat={etat} />
            {p.environnements.join(" · ") || "aucun environnement"} · {sous}
          </p>
        </div>
        <div className="tt-d">
          <Periode fenetre={fenetre} decalage={decalage} onFenetre={setFenetre} onDecalage={setDecalage} intervalle={intervalle} onIntervalle={setIntervalle} onActualiser={recharger} />
          {horsLigne ? null : (
            <Link href={`${base}/actions`} className="bt sec-bleu">
              <Icone nom="zap" />
              Préparer une action
            </Link>
          )}
        </div>
      </div>

      {horsLigne && a ? (
        <div className="gb-ban">
          <Icone nom="unplug" />
          <div>
            <b>
              {approuve ? `L'agent ${idCourt(a.id)} ne répond plus depuis ${heure(a.dernier_signe)}` : `L'agent ${idCourt(a.id)} n'est pas approuvé`}
            </b>
            <p>
              {approuve
                ? `Tout ce qui suit date de ${heure(a.dernier_signe).slice(0, 5)}. Aucun ordre ne peut être exécuté tant que l'agent est muet : il n'y a personne pour vérifier la signature. Les ordres déjà signés partiront à sa reconnexion s'ils n'ont pas expiré (5 minutes).`
                : "Aucun ordre ne lui sera transmis tant qu'il n'est pas approuvé."}
            </p>
          </div>
          <span className="gb-ban-d">
            <Link href="/agents" className="bt sec">
              <Icone nom="server" />
              Agents
            </Link>
          </span>
        </div>
      ) : null}

      {horsLigne ? (
        <div className="kpis gb-k4">
          <Kpi lib="Disponibilité · 30 j" val={dispoPct === null ? "—" : nombre(dispoPct, 2)} unite={dispoPct === null ? "" : "%"} ton="rouge"
            note={a?.dernier_signe ? `dernière mesure à ${heure(a.dernier_signe).slice(0, 5)}` : "aucune mesure"} />
          <Kpi lib="Requêtes" val={aRequetes ? "0" : "—"} unite={aRequetes ? "r/s" : ""} ton="rouge" note={a?.dernier_signe ? `depuis ${heure(a.dernier_signe).slice(0, 5)}` : "aucune"} />
          <Kpi lib="Dernier état connu" val={a?.dernier_signe ? heure(a.dernier_signe).slice(0, 5) : "—"} note={ilYA(a?.dernier_signe, t)} />
          <Kpi lib="Ordres possibles" val="0" ton="rouge" note={approuve ? "agent muet : rien ne passe" : "agent non approuvé"} />
        </div>
      ) : (
      <div className="kpis">
        <Kpi lib="Disponibilité · 30 j" val={dispoPct === null ? "—" : nombre(dispoPct, 2)} unite={dispoPct === null ? "" : "%"} ton={dispoPct !== null && dispoPct < 99 ? "ambre" : ""}
          sp={sondeOk[0]?.moy} note={dispoPct === null ? "aucune sonde déclarée" : undefined} />
        <Kpi lib={`Requêtes · ${libelleCourt(fenetre)}`} val={aRequetes ? (reqTotal >= 1000 ? nombre(reqTotal / 1000, 1) : nombre(reqTotal, 0)) : "—"} unite={aRequetes && reqTotal >= 1000 ? "k" : ""}
          sp={req[0]?.somme} note={aRequetes ? undefined : "aucune requête vue par kamal-proxy"} />
        <Kpi lib="Latence p95" val={p95 === null ? "—" : nombre(p95, 0)} unite={p95 === null ? "" : "ms"} sp={p95s} note={p95 === null ? "aucune mesure" : undefined} />
        <Kpi lib={`Erreurs · ${libelleCourt(fenetre)}`} val={errPct === null ? "—" : nombre(errPct, 2)} unite={errPct === null ? "" : "%"} ton={errPct && errPct > 1 ? "ambre" : ""}
          sp={aRequetes ? seriesDe("err")[0]?.somme : sondeOk[0]?.moy.map((v) => (v === null ? null : 1 - v))} note={errPct === null ? "ni requêtes ni sondes" : undefined} />
        <Kpi lib="Dernier déploiement" val={deploye?.current ? deploye.current.commit.slice(0, 7) : "—"}
          note={deploye?.current ? `${ilYA(deploye.current.at, t)}${ordreDeploy?.signataires[0]?.libelle ? ` · signé ${ordreDeploy.signataires[0].libelle}` : ""}` : "aucun service déployé par l'agent"} />
        <Kpi lib="Sauvegarde testée" val={essai ? ilYA(essai.at, t).replace(/^il y a /, "") : "—"} ton={!essai && (sauvegardes?.sauvegardes.length ?? 0) > 0 ? "ambre" : ""}
          note={essai ? `essai réussi à ${heure(essai.at).slice(0, 5)}` : (sauvegardes?.sauvegardes.length ?? 0) > 0 ? "jamais testée" : "aucune sauvegarde déclarée"} />
      </div>
      )}

      <div className="gb-g2">
        <section className="pn">
          <header className="pn-t">
            <b>{horsLigne ? `Services · dernier état connu à ${heure(a?.dernier_signe)}` : "Services"}</b>
            {a ? <span className="pn-d">{a.hote}</span> : null}
          </header>
          <div className="pn-c">
            {p.services.length === 0 && conteneurs.length === 0 ? (
              <p className="gc-p">L&apos;agent n&apos;a annoncé aucun conteneur Docker.</p>
            ) : (
              <div className={horsLigne ? "gb-mut" : undefined}>
                <table className="tb">
                  <thead>
                    <tr>
                      <th>Service</th>
                      <th>Image</th>
                      <th>État</th>
                      <th className="num">p95</th>
                      <th className="num">Répliques</th>
                      <th className="num">CPU</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lignesServices(p, conteneurs).map(({ nom: svc, image, s }) => {
                      const e = horsLigne ? { cls: "et-n", point: "" as const, texte: `à ${heure(a?.dernier_signe)}` } : etatService(s);
                      const lat = moyenne(parService(svc, aRequetes ? "p95" : "sonde").flatMap((x) => (aRequetes ? x.moy : x.p95)));
                      const cpus = parService(svc, "cpu");
                      const cpu = cpus.reduce((acc, x) => acc + (derniere(x.moy) ?? 0), 0);
                      const repliques = conteneurs.filter((c) => c.service === svc).length;
                      return (
                        <tr key={svc}>
                          <td>
                            <Point etat={e.point} />
                            {svc}
                          </td>
                          <td className="mono t3">{image}</td>
                          <td>
                            <span className={`et ${e.cls}`}>
                              <Point etat={e.point} />
                              {e.texte}
                            </span>
                          </td>
                          <td className="num mono">{lat === null ? "—" : `${nombre(lat, 0)} ms`}</td>
                          <td className="num mono">{repliques || (s.state === "running" ? 1 : 0)}</td>
                          <td className="num mono">{cpus.length ? `${nombre(cpu, cpu < 10 ? 1 : 0)} %` : "—"}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
        {horsLigne && a ? (
          <section className="pn">
            <header className="pn-t">
              <b>Que faire</b>
            </header>
            <div className="pn-c">
              <ol className="gb-pas">
                <li>
                  <b>Le serveur répond-il ?</b>
                  <span>Console de votre hébergeur → {a.hote} : état, CPU, disque.</span>
                </li>
                <li>
                  <b>L&apos;agent tourne-t-il ?</b>
                  <span className="mono">ssh {a.hote} systemctl status kantama-agent</span>
                </li>
                <li>
                  <b>Ses journaux</b>
                  <span className="mono">journalctl -u kantama-agent --since {a.dernier_signe ? heure(a.dernier_signe - 300).slice(0, 5) : "-1h"}</span>
                </li>
                <li>
                  <b>Il revient seul</b>
                  <span>Dès le premier battement, l&apos;état se met à jour et les ordres en attente reprennent.</span>
                </li>
              </ol>
            </div>
          </section>
        ) : (
        <section className="pn">
          <header className="pn-t">
            <b>Agent et certificat</b>
          </header>
          <div className="pn-c">
            <dl className="pr">
              <div>
                <dt>Agent</dt>
                <dd>
                  <span className="mono">{a ? `${idCourt(a.id)}${a.version ? ` · v${a.version}` : ""}` : "—"}</span>
                </dd>
              </div>
              <div>
                <dt>Battement</dt>
                <dd>
                  <Point etat={horsLigne ? "panne" : "ok"} />
                  {ilYA(a?.dernier_signe, t)} · sortant
                </dd>
              </div>
              <div>
                <dt>Serveur</dt>
                <dd>
                  {a?.hote ?? "—"}
                  {p.topologie?.machine ? ` · ${p.topologie.machine.cpus} vCPU` : ""}
                </dd>
              </div>
              <div>
                <dt>Certificat</dt>
                <dd>
                  {certificat
                    ? `${certificat.hote} · ${certificat.expire_le ? (certificat.expire_le > t ? `expire dans ${Math.floor((certificat.expire_le - t) / 86400)} j` : "expiré") : certificat.erreur ?? "illisible"}`
                    : "aucun domaine déclaré"}
                </dd>
              </div>
              <div>
                <dt>Manifeste</dt>
                <dd>
                  <span className="mono">
                    kantama.yaml · {p.actions.length} action{p.actions.length > 1 ? "s" : ""}
                  </span>
                </dd>
              </div>
              <div>
                <dt>Empreinte</dt>
                <dd className="mono">{a ? a.empreinte.replace(/(.{4})(?=.)/g, "$1 ") : "—"}</dd>
              </div>
            </dl>
          </div>
        </section>
        )}
      </div>

      <div className="gb-g2 gb-fill">
        <Panneau titre={aRequetes ? "Requêtes par service" : "Processeur par service"} unite={aRequetes ? "r/s" : "%"} cls="gb-pl">
          {courbes.length ? (
            <Graphe xs={xs} unite={aRequetes ? "r/s" : "%"} annotations={annotations} series={courbes} h={176} />
          ) : (
            <PanneauVide h={176} texte="Aucune mesure reçue sur cette fenêtre : l'agent relève ses conteneurs toutes les 30 s." />
          )}
        </Panneau>
        {horsLigne ? (
          <Panneau titre="Actions" cls="gb-pl">
            <div className="vd gb-vd">
              <span className="vd-i">
                <Icone nom="lock" />
              </span>
              <b>Aucune action possible</b>
              <p>Les actions de {p.libelle} reviendront avec l&apos;agent. Préparer un ordre maintenant ne servirait à rien : il expirerait sans être exécuté.</p>
            </div>
          </Panneau>
        ) : (
        <Panneau titre="Derniers ordres" droite={`${derniers.length} sur ${ordres.length}`} cls="gb-pl">
          {derniers.map((o) => (
            <Link key={o.id} className="od-h" href={`${base}/activite`}>
              <Enclos part={o.statut === "draft" || o.statut === "waiting" ? o.signees / o.requises : 1} taille={12} etat={o.statut === "draft" || o.statut === "waiting" ? "attente" : "signe"} />
              <span className="mono">{quand(o.cree_le)}</span>
              <span>{libelleOrdre(o)}</span>
              <span className="t4">{o.statut === "draft" || o.statut === "waiting" ? `${o.signees}/${o.requises}` : o.signataires.map((x) => x.libelle ?? "passkey").join(" + ")}</span>
            </Link>
          ))}
          {ordres.length === 0 ? <p className="k-in-vide">Aucun ordre signé pour ce projet.</p> : null}
        </Panneau>
        )}
      </div>

      <div className="al-pile">
        <section className="pn">
          <header className="pn-t">
            <b>Sondes</b>
            <span className="pn-d">mesurées par l&apos;agent depuis le serveur{sondes[0] ? ` · toutes les ${sondes[0].intervalle} s` : ""}</span>
          </header>
          <div className="pn-c">
            {sondes.length === 0 ? (
              <p className="gc-p">
                Aucune sonde : déclarez <span className="mono">health.http</span> sur un service, ou <span className="mono">deploy.health</span> sur un service « app » en
                ligne.
              </p>
            ) : (
              <table className="tb">
                <thead>
                  <tr>
                    <th>Sonde</th>
                    <th>Adresse</th>
                    <th>État</th>
                    <th>Mesures récentes</th>
                    <th>Depuis</th>
                  </tr>
                </thead>
                <tbody>
                  {sondes.map((s) => {
                    const e = etatSonde(s);
                    return (
                      <tr key={s.id} data-sonde={s.service}>
                        <td>
                          <Point etat={e.point} />
                          {s.service}
                          {s.env ? <span className="t3"> · {s.env}</span> : null}
                        </td>
                        <td className="mono t3 al-cible">{s.cible}</td>
                        <td>
                          <span className={`et ${e.cls}`}>
                            <Point etat={e.point} />
                            {e.texte}
                          </span>
                        </td>
                        <td>
                          <span className="al-m al-m-p" aria-hidden="true">
                            {s.recentes.slice(-30).map((m) => (
                              <i key={m[0]} className={m[1] ? "ok" : "ko"} />
                            ))}
                          </span>
                        </td>
                        <td className="t3">{ilYA(s.depuis, t)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
        <section className="pn">
          <header className="pn-t">
            <b>Certificats</b>
            <span className="pn-d">domaines de deploy.hosts</span>
          </header>
          <div className="pn-c">
            {certificats.length === 0 ? (
              <p className="gc-p">Aucun domaine déclaré (deploy.hosts) ou pas encore relevé : l&apos;agent relève les certificats à sa connexion puis toutes les 6 h.</p>
            ) : (
              <table className="tb">
                <thead>
                  <tr>
                    <th>Domaine</th>
                    <th>Échéance</th>
                    <th>Émetteur</th>
                  </tr>
                </thead>
                <tbody>
                  {certificats.map((c) => {
                    const e = etatCertificat(c, t);
                    return (
                      <tr key={c.hote}>
                        <td className="mono">
                          <Point etat={e.point} />
                          {c.hote}
                        </td>
                        <td>
                          <span className={`et et-${e.point || "n"}`}>
                            {c.expire_le ? `${date(c.expire_le)} · ` : ""}
                            {e.texte}
                          </span>
                        </td>
                        <td className="t3">{c.emetteur ?? "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </div>

      <div id="plateformes">
        <Plateformes p={p} horsLigne={horsLigne} onChange={recharger} />
      </div>
    </>
  );
}
