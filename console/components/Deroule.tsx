"use client";
// Déroulé d'une exécution (planche v8 : C:projet-deploiements, frise + sortie en direct).
// Les lignes viennent de l'agent, au fil de l'eau ; elles sont INFORMATIVES (non signées) :
// ce qui fait foi est le résultat signé de l'agent, affiché à la fin.
//
// La frise ne montre que les étapes que l'agent émet réellement pour cette action :
//   déploiement (lot 3) : source, build, demarrage, bascule, nettoyage ;
//   déploiement compose : source (arbre, fetch, commit), build, sante, gestes ;
//   action métier et redémarrage (lot 4) : debut + sortie + erreur = « Exécution », et « Arrêt »
//   seulement si le délai a été dépassé (lignes « arret »).
//   procédure (lot J) : une entrée par étape signée (lignes « etape » et « etape_fin ») ; une étape non exécutée
//   après un échec est dite « non exécutée ».

import { useCallback, useEffect, useRef, useState } from "react";
import { api, type LigneExecution, type OrdreVue } from "@/lib/api";
import { useFlux, useFluxExecution } from "@/lib/flux";
import { decoderOrdre } from "@/lib/ordre";
import { etapesDe as etapesSignees, rangEtape } from "@/lib/procedure";
import { Enclos } from "./marque";

type Etape = { id: string; titre: string; lignes?: string[]; siPresente?: boolean };
const ETAPES: Etape[] = [
  { id: "source", titre: "Récupération" },
  { id: "build", titre: "Image" },
  { id: "demarrage", titre: "Démarrage" },
  { id: "bascule", titre: "Bascule" },
  { id: "nettoyage", titre: "Nettoyage" },
];
const ETAPES_RETOUR: Etape[] = [{ id: "bascule", titre: "Bascule" }];
// Déploiement compose : arbre et commit, reconstruction, état sain (healthcheck Docker), gestes après déploiement.
const ETAPES_COMPOSE: Etape[] = [
  { id: "source", titre: "Arbre" },
  { id: "build", titre: "Reconstruction" },
  { id: "sante", titre: "Santé", siPresente: true },
  { id: "gestes", titre: "Après déploiement", siPresente: true },
];
const ETAPES_RETRAIT: Etape[] = [{ id: "retrait", titre: "Retrait" }]; // prévisualisation (lot 3b)
// Lot 5 (core.secrets.apply) : écriture du fichier, puis remise en ligne (service app) ou recréation (compose).
const ETAPES_VARIABLES: Etape[] = [
  { id: "variables", titre: "Variables", lignes: ["debut", "variables"] },
  { id: "demarrage", titre: "Démarrage", siPresente: true },
  { id: "bascule", titre: "Bascule", siPresente: true },
  { id: "nettoyage", titre: "Nettoyage", siPresente: true },
  { id: "recreation", titre: "Recréation", lignes: ["sortie", "erreur"], siPresente: true },
];
const ETAPES_ACTION: Etape[] = [
  { id: "execution", titre: "Exécution", lignes: ["debut", "sortie", "erreur"] },
  { id: "arret", titre: "Arrêt", siPresente: true },
];

function etapesDe(action: string): Etape[] {
  if (action === "core.deploy" || action === "core.preview.deploy") return ETAPES;
  if (action === "core.rollback") return ETAPES_RETOUR;
  if (action === "core.compose.deploy" || action === "core.compose.rollback") return ETAPES_COMPOSE;
  if (action === "core.preview.remove") return ETAPES_RETRAIT;
  if (action === "core.secrets.apply") return ETAPES_VARIABLES;
  return ETAPES_ACTION;
}

/** Style d'une ligne : sortie d'erreur et arrêt se distinguent de la sortie standard. */
function classeLigne(etape: string): string | undefined {
  if (etape === "erreur") return "dr-err";
  if (etape === "arret" || etape === "fin" || etape === "etape_fin") return "dr-fin";
  if (etape === "debut" || etape === "etape") return "dr-deb";
  return undefined;
}

const HEURE = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function duree(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

export function Deroule({ ordre, lignesMax = 400 }: { ordre: OrdreVue; lignesMax?: number }) {
  const [lignes, setLignes] = useState<LigneExecution[] | null>(null);
  const journal = useRef<HTMLPreElement>(null);
  const colle = useRef(true);
  const fini = ordre.statut === "succeeded" || ordre.statut === "failed";

  const charger = useCallback(async () => {
    try {
      setLignes(await api.get<LigneExecution[]>(`/v1/ordres/${encodeURIComponent(ordre.id)}/execution`));
    } catch {
      setLignes((l) => l ?? []);
    }
  }, [ordre.id]);

  useEffect(() => {
    charger();
  }, [charger, ordre.statut]);

  useFluxExecution((l) => {
    if (l.ordre !== ordre.id) return;
    setLignes((avant) => (avant && !avant.some((x) => x.id === l.id) ? [...avant, { id: l.id, seq: l.seq, at: l.at, etape: l.etape, texte: l.texte }] : avant));
  });
  // Après une coupure du flux, on recharge tout le déroulé (rien n'est perdu côté central).
  useFlux((e) => {
    if ((e.data as { ordre?: string }).ordre === ordre.id) charger();
  });

  useEffect(() => {
    const p = journal.current;
    if (p && colle.current) p.scrollTop = p.scrollHeight;
  }, [lignes]);

  const toutes = etapesDe(ordre.action);
  const groupe = (etape: string) => toutes.find((e) => (e.lignes ?? [e.id]).includes(etape))?.id ?? etape;
  // Une étape dure de sa première ligne jusqu'à la première ligne de l'étape suivante (ou de la fin) :
  // une bascule n'émet souvent qu'une ligne, mais attend le contrôle de santé.
  const vues = new Map<string, { debut: number; fin: number; derniere: string }>();
  let precedente: string | null = null;
  for (const l of lignes ?? []) {
    const g = groupe(l.etape);
    if (precedente && precedente !== g && vues.has(precedente)) vues.get(precedente)!.fin = l.at;
    const v = vues.get(g);
    vues.set(g, { debut: v?.debut ?? l.at, fin: v ? Math.max(v.fin, l.at) : l.at, derniere: l.texte });
    precedente = g;
  }
  const etapes = toutes.filter((e) => !e.siPresente || vues.has(e.id));
  const echec = ordre.statut === "failed";
  const derniereVue = [...etapes].reverse().find((e) => vues.has(e.id))?.id;
  const procedure = ordre.action === "core.procedure.run";

  return (
    <>
      {procedure ? (
        <FriseProcedure ordre={ordre} lignes={lignes ?? []} fini={fini} />
      ) : (
      <div className="gb-frise">
        {etapes.map((e, i) => {
          const v = vues.get(e.id);
          const suivante = etapes.slice(i + 1).some((x) => vues.has(x.id));
          const terminee = !!v && (suivante || fini);
          const enCours = !!v && !terminee;
          const rate = echec && e.id === derniereVue;
          return (
            <div className={`gb-et${enCours ? " on" : ""}`} key={e.id}>
              <Enclos taille={18} etat={rate ? "expire" : terminee ? "signe" : v ? "attente" : "expire"} part={v ? 1 : 0} />
              <div>
                <b>{e.titre}</b>
                <span>{rate ? "échec" : v ? (terminee ? duree(Math.max(0, v.fin - v.debut)) : "en cours") : "à venir"}</span>
              </div>
            </div>
          );
        })}
      </div>
      )}
      <pre
        className="gb-code gb-log"
        ref={journal}
        aria-live="polite"
        onScroll={(e) => {
          const p = e.currentTarget;
          colle.current = p.scrollHeight - p.scrollTop - p.clientHeight < 24;
        }}
      >
        {lignes === null ? <span className="t4">chargement du déroulé…</span> : null}
        {lignes && lignes.length === 0 ? <span className="t4">{fini ? "aucun déroulé reçu" : "en attente des premières lignes de l'agent…"}</span> : null}
        {(lignes ?? []).slice(-lignesMax).map((l) => (
          <span key={l.id} className={classeLigne(l.etape)}>
            <span className="t4">{HEURE.format(new Date(l.at))}</span> {l.texte}
            {"\n"}
          </span>
        ))}
      </pre>
    </>
  );
}

type EtatEtape = "a_venir" | "en_cours" | "ok" | "echec" | "saute";

/** Lot J : une entrée par étape signée, d'après les lignes « etape » (début) et « etape_fin » (fin) de l'agent. */
function FriseProcedure({ ordre, lignes, fini }: { ordre: OrdreVue; lignes: LigneExecution[]; fini: boolean }) {
  let signees: { action: string }[] = [];
  try {
    signees = etapesSignees(decoderOrdre(ordre.octets));
  } catch {
    signees = [];
  }
  const etats = new Map<number, { etat: EtatEtape; titre?: string; debut?: number; fin?: number }>();
  let courante: number | null = null;
  for (const l of lignes) {
    const n = rangEtape(l.etape, l.texte);
    if (l.etape === "etape" && n !== null) {
      courante = n;
      etats.set(n, { etat: "en_cours", titre: l.texte.split(" · ")[1], debut: l.at, fin: l.at });
    } else if (l.etape === "etape_fin" && n !== null) {
      // « 3/3 · non exécutée : … » ou « 2/3 · refusée au départ : … »
      etats.set(n, { ...(etats.get(n) ?? {}), etat: /non exécutée/.test(l.texte) ? "saute" : "echec", fin: l.at });
    } else if (l.etape === "etape_fin" && courante !== null) {
      const v = etats.get(courante);
      etats.set(courante, { ...(v ?? {}), etat: l.texte.startsWith("échec") ? "echec" : "ok", fin: l.at });
    } else if (courante !== null && etats.get(courante)) {
      etats.get(courante)!.fin = l.at;
    }
  }
  const texte: Record<EtatEtape, string> = { a_venir: fini ? "non exécutée" : "à venir", en_cours: "en cours", ok: "réussie", echec: "échec", saute: "non exécutée" };
  return (
    <div className="gb-frise" data-frise-procedure>
      {signees.map((s, i) => {
        const v = etats.get(i + 1);
        const etat = v?.etat ?? "a_venir";
        return (
          <div className={`gb-et${etat === "en_cours" ? " on" : ""}`} key={i} data-etape={i + 1} data-etat={etat}>
            <Enclos taille={18} etat={etat === "ok" ? "signe" : etat === "en_cours" ? "attente" : "expire"} part={etat === "a_venir" || etat === "saute" ? 0 : 1} />
            <div>
              <b>
                {i + 1}. {v?.titre ?? s.action}
              </b>
              <span>{etat === "ok" && v?.debut != null && v.fin != null ? `réussie · ${duree(Math.max(0, v.fin - v.debut))}` : texte[etat]}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
