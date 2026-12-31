// Distribution publique de l'agent (production/publier-agent.sh → dossier monté en lecture seule, servi à
// /telecharger/… et /installer.sh). Fonctions pures, testées par lib/telechargements.test.ts.
//
// Protection contre la traversée de chemin : aucun segment fourni par le client n'est utilisé tel quel ; seuls une
// version semver et un nom de fichier pris dans une LISTE FERMÉE sont acceptés.

import { SCRIPT_INSTALLATION } from "./installer-script.ts";

export const FICHIERS = ["kantama-linux-amd64", "kantama-linux-arm64", "kantama-windows-amd64.exe", "SHA256SUMS"] as const;
export type Fichier = (typeof FICHIERS)[number];

const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

export type Dernier = { version: string; commit?: string; publie_le?: number; fichiers: Record<string, string> };

/** Ce que demande /telecharger/<chemin…> : un fichier d'une version, la redirection « dernier », ou dernier.json. */
export type Demande = { type: "fichier"; version: string; fichier: Fichier } | { type: "dernier"; fichier: Fichier } | { type: "dernier.json" } | null;

export function analyserChemin(segments: readonly string[]): Demande {
  if (segments.length === 1 && segments[0] === "dernier.json") return { type: "dernier.json" };
  if (segments.length !== 2) return null;
  const [v, f] = segments;
  if (!(FICHIERS as readonly string[]).includes(f)) return null;
  if (v === "dernier") return { type: "dernier", fichier: f as Fichier };
  if (!VERSION.test(v)) return null;
  return { type: "fichier", version: v, fichier: f as Fichier };
}

/** dernier.json lu et vérifié (version semver, empreintes hexadécimales de 64 caractères), sinon null. */
export function lireDernier(texte: string): Dernier | null {
  try {
    const d = JSON.parse(texte) as Dernier;
    if (!d || typeof d.version !== "string" || !VERSION.test(d.version) || typeof d.fichiers !== "object" || !d.fichiers) return null;
    for (const [nom, h] of Object.entries(d.fichiers)) {
      if (!(FICHIERS as readonly string[]).includes(nom) || typeof h !== "string" || !/^[0-9a-f]{64}$/.test(h)) return null;
    }
    return d;
  } catch {
    return null;
  }
}

/** Script d'installation (POSIX sh, source lib/installer.sh) pour l'origine principale de la console, ex. « https://kantama.app ». */
export function scriptInstallation(origine: string): string {
  return SCRIPT_INSTALLATION.replaceAll("@ORIGINE@", origine.replace(/\/$/, ""));
}
