"use client";
// Thème de la console : sombre par défaut (planche v8), « de jour » = classe .clair de la planche sur <html>.
// Le choix est gardé sur cet appareil ; « système » suit le réglage du système d'exploitation.

import { useEffect, useState } from "react";

export type Theme = "sombre" | "clair" | "systeme";
import { CLE_THEME as CLE } from "./theme-script";

export { SCRIPT_THEME } from "./theme-script";

function lire(): Theme {
  try {
    const t = localStorage.getItem(CLE);
    return t === "clair" || t === "systeme" ? t : "sombre";
  } catch {
    return "sombre";
  }
}

function appliquer(t: Theme) {
  const clair = t === "clair" || (t === "systeme" && window.matchMedia("(prefers-color-scheme: light)").matches);
  document.documentElement.classList.toggle("clair", clair);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", clair ? "#F8F8F8" : "#121212");
}

/** Pages publiques (site, connexion, inscription), sombres seulement comme leur maquette : « .clair » est
 *  retiré le temps de la visite, puis le thème gardé sur cet appareil revient en partant (vers la console). */
export function useSombre() {
  useEffect(() => {
    document.documentElement.classList.remove("clair");
    return () => appliquer(lire());
  }, []);
}

export function useTheme(): [Theme, (t: Theme) => void] {
  const [theme, setTheme] = useState<Theme>("sombre");
  useEffect(() => {
    setTheme(lire());
  }, []);
  useEffect(() => {
    if (theme !== "systeme") return;
    const m = window.matchMedia("(prefers-color-scheme: light)");
    const f = () => appliquer("systeme");
    m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, [theme]);
  return [
    theme,
    (t: Theme) => {
      try {
        localStorage.setItem(CLE, t);
      } catch {
        /* stockage indisponible : le choix vaut pour cette page */
      }
      appliquer(t);
      setTheme(t);
    },
  ];
}
