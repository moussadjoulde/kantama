"use client";
// Activité (planche v8, C:activite et C:activite-filtre) : le journal chaîné de l'espace, en direct, et sa
// vérification ; fenêtre de temps, jetons de filtre (type, projet), volume par heure et par acteur.

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos } from "@/components/marque";
import { Fantome, Graphe, Periode } from "@/components/planche";
import { api, ErreurApi, type EspaceVue, type EvenementJournal, type Verification } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { ilYA } from "@/lib/ordre";
import "./activite.css";
import { categorie, heureCourte, indexerActions, libelleJour, rendre } from "./libelles";

const PAGE = 500;
const PAGES_MAX = 20;
const FILTRES: Record<string, string> = { ordres: "ordres", deploiements: "déploiements", agents: "agents", appareils: "appareils et espace", alertes: "alertes" };
const FENETRES: Record<string, number> = { "1 h": 3600, "6 h": 6 * 3600, "24 h": 86400, "7 j": 7 * 86400, "30 j": 30 * 86400 };
const DEPLOIEMENTS = /^core\.(deploy|rollback|preview\.|compose\.)/;

/** Un événement relève-t-il d'un déploiement (ordre core.deploy, retour arrière, prévisualisation) ? */
function deDeploiement(e: Ev, actions: Map<string, { action: string }>): boolean {
  const d = e.data ?? {};
  const a = typeof d.action === "string" ? d.action : typeof d.ordre === "string" ? actions.get(d.ordre)?.action ?? "" : "";
  return DEPLOIEMENTS.test(a) || e.type.startsWith("previsualisation.");
}

type Ev = EvenementJournal | (Omit<EvenementJournal, "precedente" | "empreinte"> & { precedente?: string; empreinte?: string });

function Activite() {
  const params = useSearchParams();
  const router = useRouter();
  const filtre = params.get("f") ?? "";
  const projetFiltre = params.get("projet") ?? "";
  const [periode, setPeriode] = useState("24 h");
  const [decalage, setDecalage] = useState(0);
  const [menuType, setMenuType] = useState(false);
  const [evs, setEvs] = useState<Ev[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [verif, setVerif] = useState<(Verification & { le: number }) | null>(null);
  const [verifEnCours, setVerifEnCours] = useState(false);
  const [recherche, setRecherche] = useState("");
  // Lot D : export complet (JSON vérifiable hors ligne, CSV) selon la formule, ou pendant la lecture seule.
  const [espace, setEspace] = useState<EspaceVue | null>(null);
  const [menuExport, setMenuExport] = useState(false);
  const [exportEnCours, setExportEnCours] = useState(false);

  const charger = useCallback(async () => {
    setErreur(null);
    try {
      const tout: EvenementJournal[] = [];
      let apres = 0;
      for (let i = 0; i < PAGES_MAX; i++) {
        const lot = await api.get<EvenementJournal[]>(`/v1/journal?apres=${apres}&limite=${PAGE}`);
        tout.push(...lot);
        if (lot.length < PAGE) break;
        apres = lot[lot.length - 1].seq;
      }
      setEvs(tout);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Journal illisible.");
    }
  }, []);

  const verifier = useCallback(async () => {
    setVerifEnCours(true);
    try {
      setVerif({ ...(await api.get<Verification>("/v1/journal/verification")), le: Date.now() / 1000 });
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Vérification impossible.");
    } finally {
      setVerifEnCours(false);
    }
  }, []);

  useEffect(() => {
    charger();
    verifier();
    api.get<EspaceVue>("/v1/espace").then(setEspace, () => undefined);
  }, [charger, verifier]);

  // Le flux ne porte pas les maillons : on complète par un appel au journal pour les afficher.
  useFlux((e) => {
    setEvs((l) => (l && !l.some((x) => x.seq === e.seq) ? [...l, e] : l));
    const apres = e.seq - 1;
    api.get<EvenementJournal[]>(`/v1/journal?apres=${apres}&limite=50`).then(
      (lot) => setEvs((l) => (l ? l.map((x) => lot.find((y) => y.seq === x.seq) ?? x) : l)),
      () => undefined,
    );
  });

  const actions = useMemo(() => indexerActions(evs ?? []), [evs]);
  const fenetre = FENETRES[periode] ?? 86400;
  const fin = Date.now() / 1000 - decalage * fenetre;
  const debut = fin - fenetre;
  const dansFenetre = useMemo(() => (evs ?? []).filter((e) => e.at > debut && e.at <= fin), [evs, debut, fin]);
  const visibles = useMemo(() => {
    const q = recherche.trim().toLowerCase();
    return dansFenetre
      .filter((e) => !filtre || (filtre === "deploiements" ? deDeploiement(e, actions) : categorie(e.type) === filtre))
      .map((e) => ({ e, r: rendre(e, actions) }))
      .filter(({ r }) => !projetFiltre || r.projet === projetFiltre)
      .filter(({ e, r }) => !q || `${r.titre} ${r.projet ?? ""} ${r.detail ?? ""} ${e.type} ${e.empreinte ?? ""} ${r.ordre ?? ""}`.toLowerCase().includes(q))
      .reverse();
  }, [dansFenetre, filtre, recherche, actions, projetFiltre]);

  // Volume par tranche de la fenêtre (24 barres) : ordres, déploiements, alertes.
  const volume = useMemo(() => {
    const n = 24;
    const pas = fenetre / n;
    const series = { ordres: new Array<number>(n).fill(0), deploiements: new Array<number>(n).fill(0), alertes: new Array<number>(n).fill(0) };
    for (const e of dansFenetre) {
      const r = rendre(e, actions);
      if (projetFiltre && r.projet !== projetFiltre) continue;
      const i = Math.min(n - 1, Math.floor((e.at - debut) / pas));
      if (deDeploiement(e, actions)) series.deploiements[i]++;
      else if (categorie(e.type) === "ordres") series.ordres[i]++;
      else if (categorie(e.type) === "alertes") series.alertes[i]++;
    }
    const hm = new Intl.DateTimeFormat("fr-FR", fenetre > 86400 ? { day: "numeric", month: "short" } : { hour: "2-digit", minute: "2-digit" });
    const xs = [0, 0.25, 0.5, 0.75, 1].map((k) => hm.format(new Date((debut + k * fenetre) * 1000)));
    return { series, xs, unite: fenetre > 86400 ? "par jour" : "par heure" };
  }, [dansFenetre, actions, debut, fenetre, projetFiltre]);

  // Par acteur : chaque appareil qui a signé, les agents, les assistants, les règles du central.
  const acteurs = useMemo(() => {
    const m = new Map<string, { icone: string; n: number }>();
    const plus = (nom: string, icone: string) => m.set(nom, { icone, n: (m.get(nom)?.n ?? 0) + 1 });
    for (const e of dansFenetre) {
      const d = e.data ?? {};
      if (e.type === "ordre.signe") plus(String(d.libelle ?? "passkey"), /iphone|android|t[ée]l[ée]phone|pixel|galaxy/i.test(String(d.libelle)) ? "smartphone" : "laptop");
      else if (e.type.startsWith("agent.") || e.type === "ordre.recu_agent" || e.type === "ordre.execute" || e.type.startsWith("sauvegarde.")) plus("Agents", "server");
      else if (e.type.startsWith("assistant.")) plus("Assistants (MCP)", "bot");
      else if (e.type.startsWith("alerte.")) plus("Règles d'alerte", "bell");
    }
    return [...m.entries()].sort((a, b) => b[1].n - a[1].n);
  }, [dansFenetre]);

  function ouvrir(ordre: string) {
    const p = new URLSearchParams(params.toString());
    p.set("ordre", ordre);
    router.push(`/activite?${p}`, { scroll: false });
  }

  function enregistrer(blob: Blob, nom: string) {
    const lien = document.createElement("a");
    lien.href = URL.createObjectURL(blob);
    lien.download = nom;
    lien.click();
    // Révoquée plus tard : le navigateur lit encore l'objet quand le téléchargement démarre.
    setTimeout(() => URL.revokeObjectURL(lien.href), 30_000);
  }

  /** Le journal affiché (toutes les formules, comme avant le lot D) : ce que la page a lu, tel quel. */
  function exporter() {
    setMenuExport(false);
    const json = JSON.stringify({ verification: verif, evenements: evs }, null, 2);
    enregistrer(new Blob([json], { type: "application/json" }), `kantama-journal-${new Date().toISOString().slice(0, 10)}.json`);
  }

  /** Lot D : export complet, construit par le central (journal, ordres, reçus et résultats signés, lignes d'exécution). */
  async function exporterActivite(format: "json" | "csv") {
    setMenuExport(false);
    setExportEnCours(true);
    setErreur(null);
    try {
      const r = await fetch(`/v1/activite/export?format=${format}`, { credentials: "same-origin", cache: "no-store" });
      if (!r.ok) {
        const d = (await r.json().catch(() => null)) as { detail?: { message?: string } | string } | null;
        const message = typeof d?.detail === "object" ? d.detail?.message : typeof d?.detail === "string" ? d.detail : null;
        throw new ErreurApi(r.status, message ?? "Export refusé.");
      }
      const nom = /filename="([^"]+)"/.exec(r.headers.get("content-disposition") ?? "")?.[1] ?? `kantama-activite.${format}`;
      enregistrer(await r.blob(), nom);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Export impossible.");
    } finally {
      setExportEnCours(false);
    }
  }

  const lienFiltre = (f: string) => {
    const p = new URLSearchParams(params.toString());
    if (f) p.set("f", f);
    else p.delete("f");
    p.delete("ordre");
    return `/activite${p.toString() ? `?${p}` : ""}`;
  };

  let jour = "";
  return (
    <>
      <div className="tt">
        <div>
          <h1>Activité{projetFiltre ? ` · ${projetFiltre}` : ""}</h1>
          <p>Ordres, déploiements, alertes et appareils, dans une chaîne vérifiable</p>
        </div>
        <div className="tt-d">
          <Periode choix={["1 h", "6 h", "24 h", "7 j", "30 j"]} actif={periode} onChoix={(p) => (setPeriode(p), setDecalage(0))} decalage={decalage} onDecaler={setDecalage} onActualiser={charger} />
        </div>
      </div>

      <div className="rq k-rqb">
        <Icone nom="search" />
        {projetFiltre ? (
          <Link className="tk" href={`/activite${filtre ? `?f=${filtre}` : ""}`} title="Retirer ce filtre">
            projet : {projetFiltre}
            <Icone nom="x" />
          </Link>
        ) : null}
        <span className="k-tkm">
          <button type="button" className="tk" aria-haspopup="listbox" aria-expanded={menuType} onClick={() => setMenuType((m) => !m)}>
            type : {filtre ? FILTRES[filtre] ?? filtre : "tout"}
            <Icone nom="chevron-down" />
          </button>
          {menuType ? (
            <span className="k-menu k-tp-m" role="listbox">
              {["", "ordres", "deploiements", "alertes", "appareils", "agents"].map((f) => (
                <Link key={f || "tout"} role="option" aria-selected={f === filtre} className="k-pop-b" href={lienFiltre(f)} onClick={() => setMenuType(false)}>
                  {f ? FILTRES[f] : "tout"}
                  {f === filtre ? <Icone nom="check" className="k-menu-ok" /> : null}
                </Link>
              ))}
            </span>
          ) : null}
        </span>
        <input className="k-rq" value={recherche} onChange={(e) => setRecherche(e.target.value)} placeholder="Filtrer par ordre, appareil, empreinte…" aria-label="Filtrer les événements" />
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      {/* Une grille neuve à l'arrivée du journal : le squelette (fil et colonne) est remplacé d'un coup, à sa place ;
          au téléphone, la colonne de droite (sous le fil) n'est jamais repoussée par les événements qui arrivent. */}
      <div className="gc-2c" key={evs ? "fil" : "attente"}>
        <div className="gc-col">
          <section className="pn gc-grow">
            <header className="pn-t">
              <b>Fil des événements</b>
              <span className="pn-d">{evs ? `${visibles.length} événement${visibles.length > 1 ? "s" : ""}${projetFiltre ? ` · ${projetFiltre}` : ""}` : <Fantome>12 événements</Fantome>}</span>
            </header>
            <div className="pn-c">
              {evs === null && !erreur ? <FilAttente /> : null}
              {evs && visibles.length === 0 ? (
                <div className="vd">
                  <span className="vd-i">
                    <Icone nom="activity" />
                  </span>
                  <b>Aucun événement</b>
                  <p>{recherche || filtre ? "Rien ne correspond à ce filtre." : "Le journal de l'espace est vide."}</p>
                </div>
              ) : null}
              {visibles.map(({ e, r }) => {
                const j = libelleJour(e.at);
                const titreJour = j !== jour ? ((jour = j), <div className="gc-jour" key={`j${e.seq}`}>{j}</div>) : null;
                const cliquable = !!r.ordre;
                return (
                  <div key={e.seq} style={{ display: "contents" }}>
                    {titreJour}
                    <div
                      className={`gc-ev${cliquable ? " k-clic" : ""}`}
                      role={cliquable ? "button" : undefined}
                      tabIndex={cliquable ? 0 : undefined}
                      onClick={cliquable ? () => ouvrir(r.ordre!) : undefined}
                      onKeyDown={cliquable ? (k) => (k.key === "Enter" || k.key === " ") && (k.preventDefault(), ouvrir(r.ordre!)) : undefined}
                      title={`n° ${e.seq} · ${e.type}`}
                    >
                      <span className="mono t4">{heureCourte(e.at)}</span>
                      {r.enclos ? (
                        <Enclos taille={16} etat={r.enclos} part={r.enclos === "attente" ? 0.6 : 1} />
                      ) : (
                        <span className={`gc-evi ${r.ton === "rouge" ? "r" : r.ton === "ambre" ? "a" : ""}`}>{r.icone ? <Icone nom={r.icone} /> : null}</span>
                      )}
                      <b className={r.ton}>{r.titre}</b>
                      <span className="gc-evm">
                        {r.projet ? <span className="pa">{r.projet}</span> : null}
                        {r.detail ? <span className="t3">{r.detail}</span> : null}
                      </span>
                      <span className="mono t4 gc-emp-c">{e.empreinte ? `${e.empreinte.slice(0, 4)}…${e.empreinte.slice(-4)}` : `n° ${e.seq}`}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
        <div className="gc-col">
          <section className="pn">
            <header className="pn-t">
              <b>Chaîne vérifiable</b>
            </header>
            <div className="pn-c">
              <p className="gc-p">Chaque événement porte l&apos;empreinte du précédent : rien ne peut être retiré ou réécrit sans casser la chaîne.</p>
              <dl className="pr">
                <div>
                  <dt>Tête de chaîne</dt>
                  <dd className="mono">{verif?.tete ? `sha256:${verif.tete.slice(0, 6)}…${verif.tete.slice(-4)}` : verif ? "—" : <Fantome>sha256:000000…0000</Fantome>}</dd>
                </div>
                <div>
                  <dt>Événements</dt>
                  <dd className="mono">{verif ? verif.evenements.toLocaleString("fr-FR") : <Fantome>1 000</Fantome>}</dd>
                </div>
                <div>
                  <dt>Vérifiée</dt>
                  <dd>
                    {verif ? (
                      <>
                        <i className={`d ${verif.intact ? "ok" : "panne"}`} />
                        {verif.intact ? "Chaîne intacte" : "Chaîne rompue"} · {ilYA(verif.le)}, par le serveur central
                      </>
                    ) : (
                      <Fantome>
                        <i className="d" />
                        Chaîne intacte · à l&apos;instant, par le serveur central
                      </Fantome>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Rupture</dt>
                  <dd className={verif?.rupture ? "rouge" : undefined}>{verif ? (verif.rupture ? `n° ${verif.rupture.seq} · ${verif.rupture.raison}` : "aucune") : <Fantome>aucune</Fantome>}</dd>
                </div>
                <div>
                  <dt>Point de reprise</dt>
                  <dd data-reprise={verif?.reprise ? verif.reprise.jusqua : undefined}>
                    {verif ? (
                      verif.reprise ? (
                        <span title={verif.reprise.empreinte ? `empreinte du dernier effacé : ${verif.reprise.empreinte}` : undefined}>
                          n° 1 à {verif.reprise.jusqua.toLocaleString("fr-FR")} effacés
                          {verif.reprise.at_dernier ? ` (jusqu'au ${new Date(verif.reprise.at_dernier * 1000).toLocaleDateString("fr-FR")})` : ""} · vérifiée depuis ce point
                        </span>
                      ) : (
                        <span className="t3">aucun : la chaîne part de son premier événement</span>
                      )
                    ) : (
                      <Fantome>aucun : la chaîne part de son premier événement</Fantome>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>Conservation</dt>
                  <dd>
                    {verif?.retention ? (
                      <>
                        {verif.retention.activite_j === 365 ? "1 an" : `${verif.retention.activite_j} jours`} · <Link href="/formule">selon la formule</Link>
                      </>
                    ) : (
                      <Fantome>1 an · selon la formule</Fantome>
                    )}
                  </dd>
                </div>
              </dl>
              <div className="gc-bts">
                <button type="button" className="bt sec" onClick={verifier} disabled={verifEnCours}>
                  <Icone nom="shield-check" />
                  {verifEnCours ? "Vérification…" : "Vérifier maintenant"}
                </button>
                <span className="k-tkm">
                  <button type="button" className="bt disc" aria-haspopup="menu" aria-expanded={menuExport} onClick={() => setMenuExport((m) => !m)} disabled={!evs || exportEnCours}>
                    <Icone nom="download" />
                    {exportEnCours ? "Export…" : "Exporter"}
                    <Icone nom="chevron-down" />
                  </button>
                  {menuExport ? (
                    <span className="k-menu k-exp-m" role="menu">
                      {espace?.export ? (
                        <>
                          <button type="button" role="menuitem" className="k-pop-b" onClick={() => exporterActivite("json")}>
                            <Icone nom="shield-check" />
                            Activité vérifiable (JSON)
                          </button>
                          <button type="button" role="menuitem" className="k-pop-b" onClick={() => exporterActivite("csv")}>
                            <Icone nom="table" />
                            Activité pour un tableur (CSV)
                          </button>
                        </>
                      ) : (
                        <span className="k-exp-n">
                          L&apos;export complet (reçus signés, vérifiable hors ligne) fait partie d&apos;Équipe et d&apos;Entreprise. <Link href="/formule">Voir la formule</Link>
                        </span>
                      )}
                      <button type="button" role="menuitem" className="k-pop-b" onClick={exporter}>
                        <Icone nom="file-json" />
                        Journal affiché (JSON)
                      </button>
                    </span>
                  ) : null}
                </span>
              </div>
            </div>
          </section>
          <section className="pn">
            <header className="pn-t">
              <b>Événements par type</b>
              <span className="pn-u">{volume.unite}</span>
            </header>
            <div className="pn-c">
              <Graphe barres h={110} xs={volume.xs} unite={volume.unite}
                series={[{ nom: "ordres", vals: volume.series.ordres }, { nom: "déploiements", vals: volume.series.deploiements }, { nom: "alertes", ton: "ambre", vals: volume.series.alertes }]} />
            </div>
          </section>
          <section className="pn">
            <header className="pn-t">
              <b>Par acteur · {periode}</b>
            </header>
            <div className="pn-c">
              {acteurs.map(([nom, { icone, n }]) => (
                <div className="gc-kv" key={nom}>
                  <span>
                    <Icone nom={icone} />
                    {nom}
                  </span>
                  <b className="mono">{n}</b>
                </div>
              ))}
              {evs === null ? (
                <div className="gc-kv">
                  <Fantome>Agents</Fantome>
                  <Fantome>12</Fantome>
                </div>
              ) : acteurs.length === 0 ? (
                <p className="gc-p">Aucun acteur sur cette période.</p>
              ) : null}
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
/** Fil en attente : un jour et des rangées d'événement, aux mesures des vraies (heure, enclos, titre, maillon). */
function FilAttente() {
  return (
    <div aria-busy="true">
      <div className="gc-jour">
        <Fantome>Aujourd&apos;hui</Fantome>
      </div>
      {["Ordre signé", "Sonde rétablie", "Agent connecté", "Ordre exécuté", "Sauvegarde", "Ordre préparé", "Reçu signé", "Ordre signé"].map((l, i) => (
        <div className="gc-ev" key={i} aria-hidden="true">
          <span className="mono t4">
            <Fantome>00:00</Fantome>
          </span>
          <span className="gc-evi" />
          <b>
            <Fantome>{l}</Fantome>
          </b>
          <span className="gc-evm" />
          <span className="mono t4 gc-emp-c">
            <Fantome>abcd…ef01</Fantome>
          </span>
        </div>
      ))}
    </div>
  );
}

export default function PageActivite() {
  return (
    <Suspense>
      <Activite />
    </Suspense>
  );
}
