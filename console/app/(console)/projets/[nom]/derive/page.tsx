"use client";
// Dérive du projet (lot K) : ce qui a changé en production HORS de Kantama, constaté et signé par l'agent (image ou
// conteneur remplacé, redémarrage à la main, variables d'environnement — noms seulement —, fichier compose, kantama.yaml,
// liste de confiance, politique). Rien n'est corrigé seul : « Reprendre l'état signé » prépare un redéploiement à
// signer ; « Accepter comme nouvelle référence » prépare un ordre core.drift.accept (deux appareils).

import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Expliquer } from "@/components/Expliquer";
import { Point } from "@/components/marque";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { useSousMenu } from "@/components/projet/SousMenu";
import { api, ErreurApi, type DeploiementDerive, type DeriveProjetVue, type DeriveVue, type ImageVue, type OrdreVue } from "@/lib/api";
import { comparaison, LIBELLES_TRAITEMENT, sujetLisible } from "@/lib/derive";
import { useFlux, useInventaire } from "@/lib/flux";
import { date, ilYA } from "@/lib/ordre";
import "../actions/actions.css";
import "../projet.css";
import "./derive.css";

function Gravite({ d }: { d: DeriveVue }) {
  return (
    <span className="dv-g">
      <Point etat={d.gravite === "outage" ? "panne" : "alerte"} />
      {d.gravite === "outage" ? "panne" : "alerte"}
    </span>
  );
}

function Ecart({ d }: { d: DeriveVue }) {
  const lignes = comparaison(d.attendu, d.observe);
  if (!lignes.length) return null;
  return (
    <table className="tb dv-cmp" data-comparaison={d.id}>
      <thead>
        <tr>
          <th />
          <th>État signé</th>
          <th>Observé par l&apos;agent</th>
        </tr>
      </thead>
      <tbody>
        {lignes.map((l) => (
          <tr key={l.champ}>
            <td className="t3">{l.champ}</td>
            <td className="mono">{l.attendu || "—"}</td>
            <td className={`mono${l.differe ? " ambre" : ""}`}>{l.observe || "—"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** §66 : un déploiement fait sur le serveur, hors de Kantama, et les écarts qu'il explique. */
function Deploiement({ g, max, occupe, aJour, onAccepter, onChoisir }: {
  g: DeploiementDerive; max: number; occupe: boolean; aJour: boolean; onAccepter: (ids: string[]) => void; onChoisir: (ids: string[]) => void;
}) {
  const o = g.origine;
  const ids = g.derives.slice(0, max);
  return (
    <div className={`dv-dep${g.reconnu ? " ok" : ""}`} data-deploiement={g.groupe}>
      <span className="dv-dep-i">
        <Icone nom={g.reconnu ? "git-branch" : "container"} />
      </span>
      <div className="dv-dep-c">
        <b>
          {g.reconnu ? (o.earlier ? "Déploiement précédent reconnu" : "Déploiement reconnu") : "Redéploiement hors Kantama"}
          {g.reconnu && o.commit ? (
            <>
              {" · "}
              <span className="mono" title={o.commit}>{o.commit.slice(0, 7)}</span> sur <span className="mono">{o.branch}</span>
            </>
          ) : (
            <>
              {" · projet compose "}
              <span className="mono">{o.project}</span>
            </>
          )}
        </b>
        {g.reconnu && o.title ? <span className="dv-dep-t">« {o.title} »{o.committed_at ? ` · commit du ${date(o.committed_at)}` : ""}</span> : null}
        <span className="t3">
          {g.derives.length} écart{g.derives.length > 1 ? "s" : ""} sur {g.services.join(", ")} · depuis {ilYA(g.depuis)}
          {o.dir ? (
            <>
              {" · "}
              <span className="mono">{o.dir}</span>
            </>
          ) : null}
        </span>
        <span className={g.reconnu ? "t4" : "ambre"}>
          {g.reconnu
            ? o.earlier
              ? "Service non reconstruit au dernier déploiement : ce commit de la branche suivie était en place quand ses conteneurs ont démarré (historique de la copie Git)."
              : "Copie Git propre, commit présent sur la branche suivie, conteneurs démarrés après ce commit : c'est une mise en production, pas une intrusion."
            : `Origine non vérifiable : ${o.reason ?? "aucun dépôt Git relu"}. Vérifiez sur le serveur avant d'accepter.`}
        </span>
      </div>
      <div className="dv-dep-a">
        <button type="button" className="bt sec" disabled={occupe} onClick={() => onChoisir(g.derives)}>
          Voir les écarts
        </button>
        <button type="button" className="bt sec-bleu" disabled={occupe || !aJour} onClick={() => onAccepter(ids)} data-accepter-deploiement>
          <Icone nom="check-check" />
          {g.derives.length > max ? `Accepter les ${max} premiers` : g.reconnu ? "Accepter ce déploiement" : "Accepter ces écarts"}
        </button>
      </div>
    </div>
  );
}

function Analyse({ im, v }: { im: ImageVue; v: DeriveProjetVue }) {
  if (!v.scanner) return <span className="t4">aucun outil déclaré</span>;
  const s = im.scan;
  if (!s) return <span className="t4">en attente</span>;
  if (s.error) return <span className="ambre" title={s.error}>non analysée</span>;
  const c = s.counts ?? {};
  return (
    <span className="mono" title={`${s.tool} ${s.version ?? ""} · base du ${s.db_updated_at ?? "?"} · ${date(s.at)}`}>
      {s.total === 0 ? "aucune" : ["critical", "high", "medium", "low"].filter((k) => c[k]).map((k) => `${c[k]} ${k}`).join(" · ") || `${s.total}`}
    </span>
  );
}

export default function Derive() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [v, setV] = useState<DeriveProjetVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [choix, setChoix] = useState<Set<string>>(new Set());
  const [ouverte, setOuverte] = useState<string | null>(null);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  const [enCours, setEnCours] = useState<string | null>(null);
  const [demande, setDemande] = useState<number | null>(null);
  const base = `/projets/${encodeURIComponent(nom)}`;

  const recharger = useCallback(async () => {
    try {
      const x = await api.get<DeriveProjetVue>(`/v1${base}/derive`);
      setV(x);
      setChoix((c) => new Set([...c].filter((id) => x.ouvertes.some((d) => d.id === id))));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? `Projet « ${nom} » inconnu dans cet espace.` : e instanceof Error ? e.message : "Dérive illisible.");
    }
  }, [base, nom]);
  useEffect(() => {
    recharger();
  }, [recharger]);
  useFlux((e) => {
    if (e.type.startsWith("derive.") || e.type.startsWith("ordre.")) recharger();
  });
  useInventaire((i) => {
    if (!i || i.projet === nom) recharger();
  });
  useSousMenu("derive", [
    {
      groupe: "Dérives ouvertes",
      items: (v?.ouvertes ?? []).map((d) => ({ nom: sujetLisible(d.sujet), href: `${base}/derive#${d.id}`, etat: d.gravite === "outage" ? "panne" : "alerte" })),
    },
  ], !!v);

  async function verifier() {
    setEnCours("verifier");
    try {
      await api.post(`/v1${base}/derive/verification`);
      setDemande(Date.now() / 1000);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Vérification impossible.");
    }
    setEnCours(null);
  }
  async function reprendre(d: DeriveVue) {
    setEnCours(`r:${d.id}`);
    try {
      setOrdre(await api.post<OrdreVue>(`/v1${base}/derive/reprise`, { derive: d.id }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    }
    setEnCours(null);
  }
  async function accepter(ids: string[] = [...choix]) {
    setEnCours("accepter");
    try {
      setOrdre(await api.post<OrdreVue>(`/v1${base}/derive/acceptation`, { derives: ids }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    }
    setEnCours(null);
  }
  const basculer = (id: string) => setChoix((c) => (c.has(id) ? new Set([...c].filter((x) => x !== id)) : new Set([...c, id])));

  return (
    <>
      <div className="tt">
        <div>
          <h1>Dérive</h1>
          <p>L&apos;agent compare l&apos;état réel du serveur à l&apos;état laissé par le dernier ordre signé, et signe chaque écart</p>
        </div>
        {v?.surveille ? (
          <button type="button" className="bt sec" onClick={verifier} disabled={enCours !== null} data-verifier>
            <Icone nom="refresh-cw" />
            {enCours === "verifier" ? "Demande envoyée…" : "Vérifier maintenant"}
          </button>
        ) : null}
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
          {!v.surveille ? (
            <div className="gb-ban" data-agent-ancien>
              <Icone nom="unplug" />
              <div>
                <b>Agent à mettre à jour</b>
                <p>Cet agent ne surveille pas la dérive : mettez-le à jour pour qu&apos;il compare son serveur à l&apos;état signé et signe chaque écart.</p>
              </div>
            </div>
          ) : (
            <div className="dv-et" data-etat-derive>
              <span>
                <Point etat={v.ouvertes.some((d) => d.gravite === "outage") ? "panne" : v.ouvertes.length ? "alerte" : "ok"} />
                <b>{v.ouvertes.length ? `${v.ouvertes.length} dérive${v.ouvertes.length > 1 ? "s" : ""} ouverte${v.ouvertes.length > 1 ? "s" : ""}` : "Conforme à l'état signé"}</b>
              </span>
              <span className="t3">
                {v.derniere_verification ? `vérifié ${ilYA(v.derniere_verification)}` : "première vérification en cours"}
                {v.intervalle ? ` · toutes les ${v.intervalle < 60 ? `${v.intervalle} s` : `${Math.round(v.intervalle / 60)} min`}` : ""}
                {demande && (!v.derniere_verification || v.derniere_verification < demande) ? " · vérification demandée" : ""}
              </span>
              {v.attestation ? (
                <span className={v.attestation.verifiee ? "t3" : "rouge"} title="Attestation du dernier passage, signée par l'agent et revérifiée ici">
                  <Icone nom={v.attestation.verifiee ? "badge-check" : "shield-alert"} />
                  {v.attestation.verifiee ? `attestation signée par l'agent ${v.agent?.empreinte.slice(0, 8) ?? ""}` : "attestation invalide"}
                </span>
              ) : null}
              {v.saute ? <span className="t4">dernier passage sauté : {v.saute}</span> : null}
              {v.erreur ? <span className="ambre">{v.erreur}</span> : null}
            </div>
          )}

          {v.deploiements?.length ? (
            <section className="pn gb-pl" id="deploiements" data-deploiements>
              <header className="pn-t">
                <b>Déploiements à l&apos;origine des écarts</b>
                <span className="pn-d">relus par l&apos;agent sur le serveur · une alerte par déploiement</span>
              </header>
              <div className="pn-c dv-deps">
                {v.deploiements.map((g) => (
                  <Deploiement
                    key={g.groupe}
                    g={g}
                    max={v.acceptation_max}
                    occupe={enCours !== null}
                    aJour={v.agent_a_jour}
                    onAccepter={accepter}
                    onChoisir={(ids) => {
                      setChoix(new Set(ids));
                      document.getElementById(ids[0])?.scrollIntoView({ block: "center", behavior: "smooth" });
                    }}
                  />
                ))}
                <p className="t4 dv-dep-n">
                  Accepter fait de l&apos;état observé la nouvelle référence, sans rien changer sur le serveur. Deux appareils, comme toute acceptation : la reconnaissance aide à
                  décider, elle ne signe rien.
                </p>
              </div>
            </section>
          ) : null}

          <section className="pn gb-pl" data-ouvertes>
            <header className="pn-t">
              <b>Dérives ouvertes</b>
              <span className="pn-d">constatées et signées par l&apos;agent</span>
            </header>
            <div className="pn-c">
              {v.ouvertes.length ? (
                <>
                  <table className="tb dv-tb gb-act">
                    <thead>
                      <tr>
                        <th />
                        <th>Sujet</th>
                        <th>Constat de l&apos;agent</th>
                        <th>Depuis</th>
                        <th>Gravité</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {v.ouvertes.map((d) => (
                        <FragmentDerive
                          key={d.id}
                          d={d}
                          choisie={choix.has(d.id)}
                          deplie={ouverte === d.id}
                          onChoisir={() => basculer(d.id)}
                          onDeplier={() => setOuverte(ouverte === d.id ? null : d.id)}
                          onReprendre={() => reprendre(d)}
                          occupe={enCours !== null}
                          aJour={v.agent_a_jour}
                          projet={nom}
                          onPrepare={setOrdre}
                        />
                      ))}
                    </tbody>
                  </table>
                  <div className="dv-ac">
                    <p className="t3">
                      Accepter fait de l&apos;état observé la nouvelle référence : rien n&apos;est changé sur le serveur. L&apos;ordre désigne l&apos;état exact que vous voyez ;
                      s&apos;il a encore changé, l&apos;agent le refuse. Deux appareils.
                    </p>
                    <button type="button" className="bt sec-bleu" disabled={!choix.size || enCours !== null || !v.agent_a_jour} onClick={() => accepter()} data-accepter>
                      <Icone nom="check-check" />
                      {enCours === "accepter" ? "Préparation…" : `Accepter comme nouvelle référence${choix.size ? ` (${choix.size})` : ""}`}
                    </button>
                  </div>
                </>
              ) : (
                <p className="t3 dv-vide">{v.surveille ? "Aucune dérive : le serveur est dans l'état laissé par le dernier ordre signé." : "Aucune donnée : agent à mettre à jour."}</p>
              )}
            </div>
          </section>

          <div className="gb-g3">
            <section className="pn gb-pl" data-images>
              <header className="pn-t">
                <b>Images en service</b>
                <span className="pn-d">{v.scanner ? `analyse ${v.scanner.tool}, hors ligne` : "sans analyse de vulnérabilités"}</span>
              </header>
              <div className="pn-c">
                {v.images.length ? (
                  <table className="tb dv-im">
                    <thead>
                      <tr>
                        <th>Service</th>
                        <th>Image</th>
                        <th>Construite</th>
                        <th>Système</th>
                        <th>Vulnérabilités</th>
                      </tr>
                    </thead>
                    <tbody>
                      {v.images.map((im) => (
                        <tr key={im.subject}>
                          <td>{sujetLisible(im.subject)}</td>
                          <td>
                            <span className="mono">{im.image}</span>
                            <span className="mono t4 dv-id" title={im.image_id}>
                              {im.image_id.slice(0, 19)}
                            </span>
                          </td>
                          <td className="t3">{im.created ? new Date(im.created).toLocaleDateString("fr-FR") : "—"}</td>
                          <td className="t3" title={im.os ? undefined : "l'image ne déclare pas son système (/etc/os-release absent)"}>
                            {im.os?.pretty_name ?? (im.os ? `${im.os.id ?? ""} ${im.os.version_id ?? ""}` : "non déclaré par l'image")}
                          </td>
                          <td>
                            <Analyse im={im} v={v} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="t3 dv-vide">Aucun conteneur du projet n&apos;est observé.</p>
                )}
                {!v.scanner ? (
                  <p className="gb-nt">
                    <Icone nom="info" />
                    <span>
                      Kantama ne télécharge aucune base de vulnérabilités. Pour analyser ces images, installez trivy ou grype et sa base sur le serveur, puis déclarez-le
                      dans le bloc <span className="mono">drift.scanner</span> de kantama.yaml : l&apos;agent l&apos;appellera hors ligne.
                    </span>
                  </p>
                ) : v.scanner.error ? (
                  <p className="gb-nt ambre">
                    <Icone nom="alert-triangle" />
                    <span>{v.scanner.error}</span>
                  </p>
                ) : null}
              </div>
            </section>
            <section className="pn gb-pl" data-reference>
              <header className="pn-t">
                <b>Référence</b>
                <span className="pn-d">{v.reference ? (v.reference.origin === "initial" ? `prise au premier passage, ${date(v.reference.created_at)}` : date(v.reference.set_at)) : "—"}</span>
              </header>
              <div className="pn-c">
                <ul className="dv-ref">
                  {v.sujets.map((s) => (
                    <li key={s.subject}>
                      <span>{sujetLisible(s.subject)}</span>
                      <span className="t4">{s.set_by_order ? `ordre ${s.set_by_order.slice(0, 12)}…` : "référence initiale"}</span>
                    </li>
                  ))}
                </ul>
                {v.reference?.set_by_order ? <p className="t4">Dernier changement de référence : ordre {v.reference.set_by_order}, {date(v.reference.set_at)}.</p> : null}
              </div>
            </section>
          </div>

          {v.closes.length ? (
            <section className="pn gb-pl" data-closes>
              <header className="pn-t">
                <b>Dérives closes</b>
                <span className="pn-d">{v.closes.length} dernière{v.closes.length > 1 ? "s" : ""}</span>
              </header>
              <div className="pn-c">
                <table className="tb dv-tb">
                  <tbody>
                    {v.closes.map((d) => (
                      <tr key={d.id} data-close={d.id}>
                        <td>{sujetLisible(d.sujet)}</td>
                        <td className="t3">{d.libelle}</td>
                        <td>
                          {LIBELLES_TRAITEMENT[d.resolution ?? ""] ?? "close"}
                          {d.ordre_id ? (
                            <button type="button" className="lien mono t4" onClick={() => api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(d.ordre_id!)}`).then(setOrdre).catch(() => undefined)}>
                              {" "}
                              {d.ordre_id.slice(0, 12)}…
                            </button>
                          ) : null}
                        </td>
                        <td className="t3">{d.close_le ? ilYA(d.close_le) : ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
        </>
      )}
      {ordre ? (
        <TiroirOrdre
          ordre={ordre}
          onFermer={() => {
            setOrdre(null);
            setChoix(new Set());
            recharger();
          }}
        />
      ) : null}
    </>
  );
}

function FragmentDerive(p: {
  d: DeriveVue;
  choisie: boolean;
  deplie: boolean;
  onChoisir: () => void;
  onDeplier: () => void;
  onReprendre: () => void;
  occupe: boolean;
  aJour: boolean;
  projet: string;
  onPrepare: (o: OrdreVue) => void;
}) {
  const { d } = p;
  return (
    <>
      <tr id={d.id} data-derive={d.id} data-sujet={d.sujet} data-controle={d.controle} className={p.choisie ? "ac-sel" : undefined} onClick={p.onDeplier}>
        <td onClick={(e) => e.stopPropagation()}>
          <label className="gb-cb">
            <input type="checkbox" checked={p.choisie} onChange={p.onChoisir} aria-label={`Choisir ${sujetLisible(d.sujet)}`} disabled={!p.aJour} />
            <span className={`cb${p.choisie ? " on" : ""}`}>{p.choisie ? <Icone nom="check" /> : null}</span>
          </label>
        </td>
        <td>
          <b>{sujetLisible(d.sujet)}</b>
          <span className="t4 dv-ct">
            {d.libelle}
            {d.origine ? (
              <span className={d.origine.kind === "git" ? "dv-dep-tag ok" : "dv-dep-tag"} title={d.origine.reason ?? d.origine.title ?? ""}>
                {d.origine.kind === "git" && d.origine.commit ? `déploiement ${d.origine.commit.slice(0, 7)}` : "redéploiement hors Kantama"}
              </span>
            ) : null}
          </span>
        </td>
        <td className="dv-dt">{d.detail}</td>
        <td className="t3">{ilYA(d.depuis)}</td>
        <td>
          <Gravite d={d} />
        </td>
        <td onClick={(e) => e.stopPropagation()}>
          {d.reprise ? (
            <button type="button" className="bt sec" disabled={p.occupe} onClick={p.onReprendre} data-reprendre>
              Reprendre l&apos;état signé
            </button>
          ) : null}
        </td>
      </tr>
      {p.deplie ? (
        <tr className="dv-pl">
          <td />
          <td colSpan={5}>
            <Ecart d={d} />
            <p className="t4">
              {d.reprise
                ? `Reprendre l'état signé prépare ${d.reprise.action} de ${d.reprise.params.service} au commit ${d.reprise.params.commit.slice(0, 12)} en ${d.reprise.env} : un ordre à relire et à signer.`
                : "Kantama n'a pas de version signée à remettre ici : corrigez sur le serveur (la dérive se fermera d'elle-même) ou acceptez l'état observé."}{" "}
              État observé · empreinte <span className="mono">{d.empreinte_observee}</span> · {d.avis} avis signé{d.avis > 1 ? "s" : ""}.
            </p>
            {/* Assistant de diagnostic : pourquoi cet écart (journaux masqués sur le serveur) ; n'exécute rien. */}
            <div onClick={(e) => e.stopPropagation()}>
              <Expliquer projet={p.projet} sujet="drift" reference={d.id} onPrepare={p.onPrepare} />
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}
