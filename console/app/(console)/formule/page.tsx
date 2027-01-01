"use client";
// /formule : l'écran dépend de l'offre du central (KANTAMA_OFFRE). Offre libre (centraux auto-hébergés, défaut) :
// « Espace », tout compris et sans limite (EspaceLibre.tsx). Offre payante (kantama.app) : formules Solo, Équipe,
// Entreprise, essai et facturation (FormulePayante.tsx).

import { useEffect, useState } from "react";
import { PanneauAttente } from "@/components/planche";
import { api, type FormuleVue } from "@/lib/api";
import { EspaceLibre } from "./EspaceLibre";
import { FormulePayante } from "./FormulePayante";

export default function PageFormule() {
  const [offre, setOffre] = useState<FormuleVue["offre"] | null>(null);
  useEffect(() => {
    api.get<FormuleVue>("/v1/formule").then((f) => setOffre(f.offre ?? "payante"), () => setOffre("payante"));
  }, []);
  if (offre === null) return <PanneauAttente titre="Espace" />;
  return offre === "libre" ? <EspaceLibre /> : <FormulePayante />;
}
