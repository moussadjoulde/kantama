"use client";
// Flux en direct du journal de l'espace (Server-Sent Events sur /v1/flux).

import { useEffect, useRef, useState } from "react";
import type { Evenement } from "./api";

/** Ligne de déroulé poussée par le flux (événement « execution »). */
export type LigneFlux = { id: number; ordre: string; seq: number; at: number; etape: string; texte: string };
const ecouteursExecution = new Set<(l: LigneFlux) => void>();

type Ecouteur = (e: Evenement) => void;
const ecouteurs = new Set<Ecouteur>();
/** Inventaire reçu d'un agent (événement « inventaire » : hors journal, sans rang). */
export type InventaireFlux = { rang: number; agent: string; projet: string | null };
const ecouteursInventaire = new Set<(i: InventaireFlux | null) => void>();
let source: EventSource | null = null;
let etatGlobal: "connexion" | "direct" | "coupe" = "connexion";
const etats = new Set<(e: typeof etatGlobal) => void>();

function changer(e: typeof etatGlobal) {
  etatGlobal = e;
  etats.forEach((f) => f(e));
}

function ouvrir() {
  if (source || typeof window === "undefined") return;
  source = new EventSource("/v1/flux", { withCredentials: true });
  source.onopen = () => {
    // Reconnexion : les inventaires reçus pendant la coupure ne sont pas rejoués (ils ne sont pas au
    // journal) ; les pages qui les affichent relisent tout (null : « peut-être changé »).
    const reprise = etatGlobal === "coupe";
    changer("direct");
    if (reprise) ecouteursInventaire.forEach((f) => f(null));
  };
  source.onerror = () => changer("coupe"); // EventSource se reconnecte seul (retry: 3000)
  source.addEventListener("execution", (m) => {
    try {
      const l = JSON.parse((m as MessageEvent<string>).data) as LigneFlux;
      ecouteursExecution.forEach((f) => f(l));
    } catch {
      /* ligne illisible : ignorée */
    }
  });
  source.addEventListener("inventaire", (m) => {
    try {
      const i = JSON.parse((m as MessageEvent<string>).data) as InventaireFlux;
      ecouteursInventaire.forEach((f) => f(i));
    } catch {
      /* inventaire illisible : ignoré */
    }
  });
  source.addEventListener("journal", (m) => {
    try {
      const e = JSON.parse((m as MessageEvent<string>).data) as Evenement;
      ecouteurs.forEach((f) => f(e));
    } catch {
      /* événement illisible : ignoré */
    }
  });
}

// Une page quittée (navigation, onglet gardé en cache d'historique) rend sa connexion : en HTTP/1.1 le
// navigateur n'en ouvre que 6 par origine, et des flux restés ouverts bloqueraient les requêtes suivantes.
// Au retour sur la page (pageshow), le flux reprend après le dernier événement reçu.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    if (source) {
      source.close();
      source = null;
      changer("connexion");
    }
  });
  window.addEventListener("pageshow", (e) => {
    if ((e as PageTransitionEvent).persisted && (ecouteurs.size > 0 || ecouteursExecution.size > 0 || ecouteursInventaire.size > 0)) ouvrir();
  });
}

function fermerSiInutile() {
  if (ecouteurs.size === 0 && ecouteursExecution.size === 0 && ecouteursInventaire.size === 0 && source) {
    source.close();
    source = null;
    changer("connexion");
  }
}

/** Appelle `rappel` à chaque nouvel événement du journal. Une seule connexion SSE partagée. */
export function useFlux(rappel: Ecouteur) {
  const ref = useRef(rappel);
  ref.current = rappel;
  useEffect(() => {
    const f: Ecouteur = (e) => ref.current(e);
    ecouteurs.add(f);
    ouvrir();
    return () => {
      ecouteurs.delete(f);
      fermerSiInutile();
    };
  }, []);
}

/** « direct » quand le flux est ouvert ; « coupe » pendant une reconnexion. */
export function useEtatFlux() {
  const [e, setE] = useState(etatGlobal);
  useEffect(() => {
    etats.add(setE);
    return () => {
      etats.delete(setE);
    };
  }, []);
  return e;
}

/** Déroulé en direct des exécutions (build, bascule…), sur la même connexion SSE. */
export function useFluxExecution(rappel: (l: LigneFlux) => void) {
  const ref = useRef(rappel);
  ref.current = rappel;
  useEffect(() => {
    const f = (l: LigneFlux) => ref.current(l);
    ecouteursExecution.add(f);
    ouvrir();
    return () => {
      ecouteursExecution.delete(f);
      fermerSiInutile();
    };
  }, []);
}

/** Nouvel inventaire d'un agent (déploiements, prévisualisations, sauvegardes…), sur la même connexion
 *  SSE. L'agent l'envoie APRÈS le résultat d'une exécution ou un avis : une page qui affiche cet état
 *  relit ici, au lieu de deviner un délai. `null` : flux rétabli après une coupure, tout peut avoir changé. */
export function useInventaire(rappel: (i: InventaireFlux | null) => void) {
  const ref = useRef(rappel);
  ref.current = rappel;
  useEffect(() => {
    const f = (i: InventaireFlux | null) => ref.current(i);
    ecouteursInventaire.add(f);
    ouvrir();
    return () => {
      ecouteursInventaire.delete(f);
      fermerSiInutile();
    };
  }, []);
}
