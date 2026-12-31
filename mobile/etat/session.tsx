// État du téléphone : lié ou non, session ouverte ou fermée. Gardé dans le trousseau (expo-secure-store) :
// adresse du central, jeton de session, identifiant de SA passkey, RP ID. Aucune clé privée ici : la passkey
// est dans le Secure Enclave / le Keystore, gérée par le système.

import * as SecureStore from "expo-secure-store";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform } from "react-native";
import { Client, ErreurApi, lierTelephone } from "@/lib/client.ts";
import type { Lien } from "@/lib/lien.ts";
import type { EtatLiaison, Scan, Utilisateur } from "@/lib/types.ts";
import { passkeyNative } from "./passkey";

const CLES = ["central", "jeton", "passkey", "rp", "libelle", "nom", "espace"] as const;
type Memoire = Partial<Record<(typeof CLES)[number], string>>;

export type EtatSession = "chargement" | "non-lie" | "ferme" | "ouvert";

type Contexte = {
  etat: EtatSession;
  client: Client | null;
  memoire: Memoire;
  utilisateur: Utilisateur | null;
  /** Appelle le central ; une session expirée (401) ferme la session au lieu d'afficher une erreur. */
  appel: <T>(f: (c: Client) => Promise<T>) => Promise<T>;
  lier: (lien: Lien, libelle: string, rappels: { surCode: (s: Scan) => void; surEtat: (e: EtatLiaison) => void; abandon: () => boolean }) => Promise<void>;
  ouvrir: () => Promise<void>;
  fermer: () => Promise<void>;
  oublier: () => Promise<void>;
};

const Ctx = createContext<Contexte | null>(null);
const cle = (k: string) => `kantama.${k}`;

async function lire(): Promise<Memoire> {
  const m: Memoire = {};
  for (const k of CLES) {
    const v = await SecureStore.getItemAsync(cle(k));
    if (v) m[k] = v;
  }
  return m;
}

async function ecrire(m: Memoire): Promise<void> {
  for (const k of CLES) {
    const v = m[k];
    if (v) await SecureStore.setItemAsync(cle(k), v, { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY });
    else await SecureStore.deleteItemAsync(cle(k));
  }
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [etat, setEtat] = useState<EtatSession>("chargement");
  const [memoire, setMemoire] = useState<Memoire>({});
  const [utilisateur, setUtilisateur] = useState<Utilisateur | null>(null);
  const client = useMemo(() => (memoire.central ? new Client({ central: memoire.central, jeton: memoire.jeton ?? null }) : null), [memoire.central, memoire.jeton]);
  const clientRef = useRef(client);
  useEffect(() => {
    clientRef.current = client;
  }, [client]);

  useEffect(() => {
    let vivant = true;
    (async () => {
      const m = await lire();
      if (!vivant) return;
      setMemoire(m);
      if (!m.central || !m.passkey) return setEtat("non-lie");
      if (!m.jeton) return setEtat("ferme");
      try {
        const u = await new Client({ central: m.central, jeton: m.jeton }).moi();
        if (vivant) {
          setUtilisateur(u);
          setEtat("ouvert");
        }
      } catch (e) {
        // Hors ligne : la session reste ouverte (les écrans diront que le central est injoignable).
        if (vivant) setEtat(e instanceof ErreurApi && e.statut === 401 ? "ferme" : "ouvert");
      }
    })();
    return () => {
      vivant = false;
    };
  }, []);

  const memoriser = useCallback(async (m: Memoire) => {
    await ecrire(m);
    setMemoire(m);
  }, []);

  const appel = useCallback(
    async <T,>(f: (c: Client) => Promise<T>): Promise<T> => {
      const c = clientRef.current;
      if (!c) throw new ErreurApi(0, "Ce téléphone n'est pas lié.");
      try {
        return await f(c);
      } catch (e) {
        if (e instanceof ErreurApi && e.statut === 401 && c.jeton) {
          setEtat("ferme");
          await memoriser({ ...memoire, jeton: undefined });
        }
        throw e;
      }
    },
    [memoire, memoriser],
  );

  const lier: Contexte["lier"] = useCallback(
    async (lien, libelle, rappels) => {
      const c = new Client({ central: lien.central });
      const fin = await lierTelephone(c, passkeyNative, { ticket: lien.ticket, libelle, plateforme: Platform.OS === "android" ? "android" : "ios" }, rappels);
      await memoriser({ central: lien.central, jeton: fin.jeton, passkey: fin.passkey.id, rp: fin.rp_id, libelle: fin.passkey.libelle, nom: fin.utilisateur.nom, espace: fin.utilisateur.espace.slug });
      setUtilisateur(fin.utilisateur);
      setEtat("ouvert");
    },
    [memoriser],
  );

  const ouvrir = useCallback(async () => {
    if (!memoire.central || !memoire.rp) throw new ErreurApi(0, "Ce téléphone n'est pas lié.");
    const c = new Client({ central: memoire.central });
    const r = await c.ouvrirSession(passkeyNative, memoire.rp, memoire.passkey);
    await memoriser({ ...memoire, jeton: r.jeton });
    setUtilisateur(r.utilisateur);
    setEtat("ouvert");
  }, [memoire, memoriser]);

  const fermer = useCallback(async () => {
    await clientRef.current?.retirerJetonPush().catch(() => undefined);
    await clientRef.current?.fermerSession();
    await memoriser({ ...memoire, jeton: undefined });
    setEtat("ferme");
  }, [memoire, memoriser]);

  const oublier = useCallback(async () => {
    await clientRef.current?.retirerJetonPush().catch(() => undefined);
    await clientRef.current?.fermerSession().catch(() => undefined);
    await memoriser({});
    setUtilisateur(null);
    setEtat("non-lie");
  }, [memoriser]);

  const valeur = useMemo(() => ({ etat, client, memoire, utilisateur, appel, lier, ouvrir, fermer, oublier }), [etat, client, memoire, utilisateur, appel, lier, ouvrir, fermer, oublier]);
  return <Ctx.Provider value={valeur}>{children}</Ctx.Provider>;
}

export function useSession(): Contexte {
  const c = useContext(Ctx);
  if (!c) throw new Error("SessionProvider manquant");
  return c;
}
