"use client";
// Éditeur d'un forfait sur mesure : formule modèle, droits surchargés (groupés), prix. Création ou nouvelle version.

import { useState } from "react";
import { Icone } from "@/components/Icone";
import { Panneau } from "@/components/planche";
import { type Catalogue, type Forfait, somme, type ValeurDroit, versMineures } from "@/lib/operateur";
import { FormulaireDroits } from "../communs";

export type SaisieForfait = {
  nom: string; libelle: string; base: string; droits: Record<string, ValeurDroit>; prix: number; devise: string; periode: string; mode: string;
};

const PERIODES: Record<string, string> = { mois: "par mois", an: "par an" };
const MODES: Record<string, string> = { par_membre: "par membre actif", forfaitaire: "forfaitaire (montant fixe)" };

export function EditeurForfait({
  catalogue, initial, nomFige, libelleBouton, occupe, onEnvoyer,
}: { catalogue: Catalogue; initial?: Forfait; nomFige?: boolean; libelleBouton: string; occupe: boolean; onEnvoyer: (s: SaisieForfait) => void }) {
  const [nom, setNom] = useState(initial?.nom ?? "");
  const [libelle, setLibelle] = useState(initial?.libelle ?? "");
  const [base, setBase] = useState(initial?.base ?? "entreprise");
  const [droits, setDroits] = useState<Record<string, ValeurDroit>>(initial?.droits ?? {});
  const [devise, setDevise] = useState(initial?.devise ?? "EUR");
  const [prix, setPrix] = useState(initial ? String(initial.devise === "GNF" ? initial.prix : initial.prix / 100) : "");
  const [periode, setPeriode] = useState<string>(initial?.periode ?? "mois");
  const [mode, setMode] = useState<string>(initial?.mode ?? "par_membre");
  const mineures = versMineures(prix, devise);
  const valide = (nomFige || /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(nom)) && libelle.trim().length >= 2 && mineures !== null;

  return (
    <form
      className="op-formulaire"
      onSubmit={(e) => {
        e.preventDefault();
        if (valide && mineures !== null) onEnvoyer({ nom, libelle: libelle.trim(), base, droits, prix: mineures, devise, periode, mode });
      }}
    >
      <Panneau titre="Identité">
        <div className="op-ligne">
          <div className="op-champ">
            <label htmlFor="fo-nom">Nom technique (unique, définitif)</label>
            <div className="in-f">
              <input id="fo-nom" value={nom} disabled={nomFige} onChange={(e) => setNom(e.target.value.toLowerCase())} placeholder="entreprise-acme" maxLength={48} required />
            </div>
          </div>
          <div className="op-champ" style={{ flex: 1 }}>
            <label htmlFor="fo-libelle">Libellé vu par le client</label>
            <div className="in-f">
              <input id="fo-libelle" value={libelle} onChange={(e) => setLibelle(e.target.value)} placeholder="Entreprise ACME" maxLength={80} required />
            </div>
          </div>
          <div className="op-champ">
            <label htmlFor="fo-base">Formule modèle</label>
            <select id="fo-base" value={base} onChange={(e) => setBase(e.target.value)}>
              {catalogue.modeles.map((m) => (
                <option key={m.nom} value={m.nom}>
                  {m.libelle}
                </option>
              ))}
            </select>
          </div>
        </div>
      </Panneau>
      <Panneau titre="Prix">
        <div className="op-ligne">
          <div className="op-champ">
            <label htmlFor="fo-prix">Montant ({devise})</label>
            <div className="in-f">
              <input id="fo-prix" inputMode="decimal" value={prix} onChange={(e) => setPrix(e.target.value)} placeholder={devise === "GNF" ? "250000" : "99,00"} required />
            </div>
          </div>
          <div className="op-champ">
            <label htmlFor="fo-devise">Devise</label>
            <select id="fo-devise" value={devise} onChange={(e) => setDevise(e.target.value)}>
              {catalogue.devises.map((d) => (
                <option key={d}>{d}</option>
              ))}
            </select>
          </div>
          <div className="op-champ">
            <label htmlFor="fo-periode">Période</label>
            <select id="fo-periode" value={periode} onChange={(e) => setPeriode(e.target.value)}>
              {catalogue.periodes.map((p) => (
                <option key={p} value={p}>
                  {PERIODES[p] ?? p}
                </option>
              ))}
            </select>
          </div>
          <div className="op-champ">
            <label htmlFor="fo-mode">Mode</label>
            <select id="fo-mode" value={mode} onChange={(e) => setMode(e.target.value)}>
              {catalogue.modes.map((m) => (
                <option key={m} value={m}>
                  {MODES[m] ?? m}
                </option>
              ))}
            </select>
          </div>
          <p className="t3" style={{ margin: 0 }}>
            {mineures !== null ? `${somme(mineures, devise)} ${PERIODES[periode]}${mode === "par_membre" ? " et par membre actif" : ""}` : "Montant invalide."}
          </p>
        </div>
      </Panneau>
      <Panneau titre="Droits" droite="seuls les champs changés s'écartent du modèle">
        <FormulaireDroits catalogue={catalogue} base={base} droits={droits} onChange={setDroits} prefixe="fo" />
      </Panneau>
      <div className="op-actions">
        <button type="submit" className="bt bleu" disabled={occupe || !valide}>
          <Icone nom="key-round" />
          {libelleBouton}
        </button>
      </div>
    </form>
  );
}
