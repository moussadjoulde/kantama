"use client";
// Activité du projet (planche v8 : C:projet-activite) : le fil global de l'espace (journal chaîné), filtré sur
// ce projet ; la chaîne vérifiée par le central ; le volume par type sur 7 jours ; l'export JSONL.

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos } from "@/components/marque";
import { Fantome } from "@/components/planche";
import { Graphe } from "@/components/projet/Graphes";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, type EvenementJournal, type OrdreVue, type Verification } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { heure } from "@/lib/ordre";
import { heureCourte, indexerActions, libelleJour, rendre } from "../../../activite/libelles";
import "../projet.css";

const PAGE = 500;
const PAGES_MAX = 20;

const qui = (e: EvenementJournal): string => {
  const d = e.data ?? {};
  if (typeof d.libelle === "string") return d.libelle;
  if (e.type.startsWith("alerte.") || e.type.startsWith("sonde")) return "sonde";
  if (e.type.startsWith("ordre.execute") || e.type.startsWith("ordre.recu") || e.type.startsWith("agent.") || e.type.startsWith("sauvegarde")) return "agent";
  if (typeof d.par === "string") return "vous";
  return "";
};

/** Fil en attente : un jour et des rangées du fil, aux mesures des vraies (heure, icône, texte, qui, maillon). */
function FilAttente() {
  return (
    <div aria-busy="true">
      <div className="gb-fg">
        <Fantome>Aujourd&apos;hui</Fantome>
      </div>
      {["Ordre signé", "Sonde rétablie", "Agent connecté", "Ordre exécuté", "Sauvegarde", "Ordre préparé", "Reçu signé", "Ordre signé"].map((l, i) => (
        <div className="gb-fe gb-n" key={i} aria-hidden="true">
          <span className="mono t4">
            <Fantome>00:00</Fantome>
          </span>
          <span className="gb-fi" />
          <span className="gb-ft">
            <Fantome>{l}</Fantome>
          </span>
          <span className="t3">
            <Fantome>agent</Fantome>
          </span>
          <span className="mono t4 gb-fh">
            <Fantome>#abcd…ef01</Fantome>
          </span>
        </div>
      ))}
    </div>
  );
}

export default function ActiviteProjet() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [evs, setEvs] = useState<EvenementJournal[] | null>(null);
  const [verif, setVerif] = useState<(Verification & { le: number }) | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [recherche, setRecherche] = useState("");
  const [ouvert, setOuvert] = useState<OrdreVue | null>(null);

  const charger = useCallback(async () => {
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
      setVerif({ ...(await api.get<Verification>("/v1/journal/verification")), le: Date.now() / 1000 });
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Journal illisible.");
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  useFlux(() => charger());

  const actions = useMemo(() => indexerActions(evs ?? []), [evs]);
  const duProjet = useMemo(
    () => (evs ?? []).map((e) => ({ e, r: rendre(e, actions) })).filter(({ r }) => r.projet === nom).reverse(),
    [evs, actions, nom],
  );
  const visibles = recherche ? duProjet.filter(({ e, r }) => `${r.titre} ${r.detail ?? ""} ${e.type} ${e.empreinte}`.toLowerCase().includes(recherche.toLowerCase())) : duProjet;

  // Par type sur 7 jours : ordres, déploiements, alertes (une barre par jour).
  const jours = Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 6 + i);
    return d.getTime() / 1000;
  });
  const compte = (filtre: (t: string, a?: string) => boolean) =>
    jours.map((j) => duProjet.filter(({ e, r }) => e.at >= j && e.at < j + 86400 && filtre(e.type, r.ordre ? actions.get(r.ordre)?.action : undefined)).length);
  const deploiement = (a?: string) => !!a && /^core\.(deploy|rollback|preview\.)/.test(a);
  const series = [
    { nom: "ordres", valeurs: compte((t, a) => t.startsWith("ordre.") && !deploiement(a)) },
    { nom: "déploiements", valeurs: compte((t, a) => t.startsWith("ordre.") && deploiement(a)) },
    { nom: "alertes", ton: "ambre" as const, valeurs: compte((t) => t.startsWith("alerte.")) },
  ];

  const exporter = () => {
    const lignes = duProjet.map(({ e }) => JSON.stringify(e)).reverse().join("\n");
    const url = URL.createObjectURL(new Blob([`${lignes}\n`], { type: "application/x-ndjson" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `activite-${nom}.jsonl`;
    a.click();
    URL.revokeObjectURL(url);
  };
  const ouvrir = async (id: string) => {
    try {
      setOuvert(await api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(id)}`));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Ordre illisible.");
    }
  };

  let jour = "";
  const dernier = duProjet[0]?.e;
  return (
    <>
      <div className="tt">
        <div>
          <h1>Activité · {nom}</h1>
          <p>Le fil global, filtré sur ce projet · chaque ligne est chaînée à la précédente</p>
        </div>
        <div className="tt-d">
          <button type="button" className="bt sec" onClick={exporter} disabled={!duProjet.length}>
            <Icone nom="download" />
            Exporter la chaîne
          </button>
        </div>
      </div>
      <div className="rq">
        <Icone nom="search" />
        <span className="tk">
          projet : {nom}
          <Link href="/activite" aria-label="Voir tout le fil de l'espace">
            <Icone nom="x" />
          </Link>
        </span>
        <input className="rq-p k-rq" value={recherche} onChange={(e) => setRecherche(e.target.value)} placeholder="Filtrer par type, appareil, ordre…" aria-label="Filtrer le fil" />
      </div>
      {erreur ? <p className="k-err">{erreur}</p> : null}
      {/* Une grille neuve à l'arrivée du journal : le squelette (fil et colonne) est remplacé d'un coup, à sa place ;
          au téléphone, la colonne (sous le fil) n'est jamais repoussée par les événements qui arrivent. */}
      <div className="gb-g3b gb-fill" key={evs ? "fil" : "attente"}>
        <section className="pn gb-pl">
          <header className="pn-t">
            <b>Fil</b>
            <span className="pn-d">{evs ? `${visibles.length} sur ${evs.length.toLocaleString("fr-FR")}` : <Fantome>12 sur 1 000</Fantome>}</span>
          </header>
          <div className="pn-c">
            {evs === null && !erreur ? <FilAttente /> : null}
            {visibles.map(({ e, r }) => {
              const j = libelleJour(e.at);
              const titreJour = j !== jour ? ((jour = j), <div className="gb-fg" key={`j${e.seq}`}>{j}</div>) : null;
              const ton = r.ton === "bleu" ? "gb-attente" : r.ton === "rouge" ? "gb-panne" : r.ton === "ambre" ? "gb-alerte" : e.type.includes("reussi") ? "gb-ok" : "gb-n";
              return (
                <div key={e.seq} style={{ display: "contents" }}>
                  {titreJour}
                  <div
                    className={`gb-fe ${ton}${r.ordre ? " k-clic" : ""}`}
                    role={r.ordre ? "button" : undefined}
                    tabIndex={r.ordre ? 0 : undefined}
                    onClick={r.ordre ? () => ouvrir(r.ordre!) : undefined}
                    title={`n° ${e.seq} · ${e.type}`}
                  >
                    <span className="mono t4">{heureCourte(e.at)}</span>
                    <span className="gb-fi">{r.enclos ? <Enclos taille={14} etat={r.enclos === "attente" ? "vous" : r.enclos} /> : r.icone ? <Icone nom={r.icone} /> : null}</span>
                    <span className="gb-ft">
                      {r.titre}
                      {r.detail ? ` · ${r.detail}` : ""}
                      {typeof e.data?.exit_code === "number" ? ` · code ${e.data.exit_code}` : ""}
                    </span>
                    <span className="t3">{qui(e)}</span>
                    <span className="mono t4 gb-fh">#{e.empreinte.slice(0, 4)}…{e.empreinte.slice(-4)}</span>
                  </div>
                </div>
              );
            })}
            {evs && visibles.length === 0 ? <p className="k-in-vide">Aucun événement pour ce projet{recherche ? " avec ce filtre" : ""}.</p> : null}
          </div>
        </section>
        <div className="gb-col">
          <section className="pn">
            <header className="pn-t">
              <b>Chaîne vérifiable</b>
            </header>
            <div className="pn-c">
              <dl className="pr">
                <div>
                  <dt>Événements</dt>
                  <dd>
                    <span className="mono">{verif ? verif.evenements.toLocaleString("fr-FR") : <Fantome>1 000</Fantome>}</span>
                  </dd>
                </div>
                <div>
                  <dt>Chaîne</dt>
                  <dd>
                    {verif ? <i className={`d ${verif.intact ? "ok" : "panne"}`} /> : null}
                    {verif ? `${verif.intact ? "intacte" : "rompue"}, vérifiée à ${heure(verif.le).slice(0, 5)}` : <Fantome>intacte, vérifiée à 00:00</Fantome>}
                  </dd>
                </div>
                <div>
                  <dt>Dernier maillon</dt>
                  <dd>
                    <span className="mono">{dernier ? `#${dernier.empreinte.slice(0, 4)}…${dernier.empreinte.slice(-4)}` : evs ? "—" : <Fantome>#abcd…ef01</Fantome>}</span>
                  </dd>
                </div>
                <div>
                  <dt>Ancrage</dt>
                  <dd>
                    <span className="t4">aucun hors du central pour l&apos;instant</span>
                  </dd>
                </div>
                <div>
                  <dt>Export</dt>
                  <dd>
                    <span className="mono">activite-{nom}.jsonl</span>
                  </dd>
                </div>
              </dl>
            </div>
          </section>
          <section className="pn gb-pl">
            <header className="pn-t">
              <b>Par type · 7 jours</b>
            </header>
            <div className="pn-c">
              <Graphe barres h={230} unite="nombre" xs={jours.map((j) => new Date(j * 1000).toLocaleDateString("fr-FR", { weekday: "short" }))} series={series} />
            </div>
          </section>
        </div>
      </div>
      {ouvert ? <TiroirOrdre ordre={ouvert} onFermer={() => setOuvert(null)} onChange={setOuvert} /> : null}
    </>
  );
}
