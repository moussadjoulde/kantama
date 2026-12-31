// Lectures partagées par les écrans : ordres à signer, relecture régulière tant que l'écran est visible.
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { ErreurApi, type Client } from "@/lib/client.ts";
import { decoderOrdre, titreOrdre } from "@/lib/ordre.ts";
import type { OrdreVue } from "@/lib/types.ts";
import { useSession } from "./session";

/** Ordres qui attendent la signature de CE téléphone (brouillon non échu, pas déjà signé ici). Équipe (lot B) :
 *  seulement ceux qui attendent la signature de SON membre (rôle signataire dans l'environnement, pas déjà signé
 *  par un autre de ses appareils quand l'action exige plusieurs membres). Un central plus ancien ne dit rien : tout. */
export function aSigner(l: OrdreVue[], t = Date.now() / 1000): OrdreVue[] {
  return l
    .filter((o) => o.statut === "draft" && o.expire_le > t && !o.signee_par_moi && o.attend_ma_signature !== false)
    .sort((a, b) => a.expire_le - b.expire_le);
}

/** Lit `f` à l'affichage de l'écran puis toutes les `periode` ms tant qu'il est visible. */
export function useLecture<T>(f: (c: Client) => Promise<T>, periode = 10000): { donnees: T | null; erreur: string | null; chargement: boolean; relire: () => Promise<void> } {
  const { appel, etat } = useSession();
  const [donnees, setDonnees] = useState<T | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [chargement, setChargement] = useState(false);
  const fRef = useRef(f);
  useEffect(() => {
    fRef.current = f;
  });
  const relire = useCallback(async () => {
    if (etat !== "ouvert") return;
    setChargement(true);
    try {
      setDonnees(await appel(fRef.current));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi || e instanceof Error ? e.message : "Lecture impossible.");
    } finally {
      setChargement(false);
    }
  }, [appel, etat]);
  useFocusEffect(
    useCallback(() => {
      relire();
      if (!periode) return undefined;
      const i = setInterval(relire, periode);
      return () => clearInterval(i);
    }, [relire, periode]),
  );
  return { donnees, erreur, chargement, relire };
}

export function useMaintenant(periode = 1000): number {
  const [t, setT] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const i = setInterval(() => setT(Date.now() / 1000), periode);
    return () => clearInterval(i);
  }, [periode]);
  return t;
}

/** Titre lu dans les octets ; si l'ordre est illisible, l'action seule (la relecture le refusera). */
export function titre(o: OrdreVue): string {
  try {
    return titreOrdre(o.libelle ?? o.declaration?.label ?? o.action, decoderOrdre(o.octets).params);
  } catch {
    return o.libelle ?? o.action;
  }
}

