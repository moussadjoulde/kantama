"use client";
// Marque de l'espace (lot E, docs/protocole-central-agent.md §43) : nom affiché, logo et couleur d'accent, lus
// au central (GET /v1/marque : marque du domaine personnalisé, ou de l'espace de la session). Sans marque, la
// charte de Kantama reste telle quelle. « propulsé par Kantama » reste toujours visible, discrètement (D158).

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { feuilleMarque } from "@/lib/marque";
import { Signe } from "./marque";

export type MarqueVue = {
  nom: string | null;
  couleur: string | null;
  logo: string | null;
  logo_type: string | null;
  propulse_par: string;
  figee: boolean;
};

type Ctx = { marque: MarqueVue | null; recharger: () => void };
const MarqueCtx = createContext<Ctx>({ marque: null, recharger: () => undefined });

export function useMarque(): Ctx {
  return useContext(MarqueCtx);
}

export function MarqueProvider({ children }: { children: React.ReactNode }) {
  const [marque, setMarque] = useState<MarqueVue | null>(null);
  const recharger = useCallback(() => {
    api.get<{ marque: MarqueVue | null }>("/v1/marque").then((r) => setMarque(r.marque), () => undefined);
  }, []);
  useEffect(() => recharger(), [recharger]);
  return (
    <MarqueCtx.Provider value={{ marque, recharger }}>
      <StyleMarque couleur={marque?.couleur} />
      {children}
    </MarqueCtx.Provider>
  );
}

/** Feuille qui remplace le bleu de la charte (couleur déjà validée : #RRGGBB, lisible ; sinon rien). */
export function StyleMarque({ couleur }: { couleur: string | null | undefined }) {
  const css = feuilleMarque(couleur);
  return css ? <style data-marque dangerouslySetInnerHTML={{ __html: css }} /> : null;
}

/** Logo de la marque, sinon le signe de Kantama. Le logo est servi par le central avec une CSP stricte ; dans
 *  un <img>, un SVG n'exécute de toute façon rien. */
export function LogoMarque({ marque, classe = "k-logo" }: { marque: MarqueVue | null; classe?: string }) {
  if (marque?.logo) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img className={classe} src={marque.logo} alt="" data-logo-marque />;
  }
  return <Signe />;
}

/** « propulsé par Kantama » : discret, jamais retiré quand une marque est posée. */
export function Propulse({ marque }: { marque: MarqueVue | null }) {
  if (!marque) return null;
  return (
    <span className="k-propulse" data-propulse>
      propulsé par Kantama
    </span>
  );
}

/** Lot E (§43) : ce que sert cet hôte (console principale, ou domaine d'un espace et sa marque). */
export type HoteVue = { principal: boolean; domaine: string | null; espace?: { slug: string; nom: string }; marque: MarqueVue | null };

/** En-tête de marque d'un domaine personnalisé (connexion, arrivée) : logo et nom de l'espace, « propulsé par Kantama ». */
export function MarqueEntree({ hote }: { hote: HoteVue | null }) {
  if (!hote || hote.principal) return null;
  const m = hote.marque;
  return (
    <div className="k-me" data-marque-entree>
      <StyleMarque couleur={m?.couleur} />
      <span className="k-me-l">
        <LogoMarque marque={m} />
        <b>{m?.nom ?? hote.espace?.nom}</b>
      </span>
      <span className="k-propulse">propulsé par Kantama · {hote.domaine}</span>
    </div>
  );
}
