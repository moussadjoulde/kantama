"use client";
// Back-office opérateur V2 : pièces communes aux écrans (rôle courant, messages, formulaire des droits groupés).

import { useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api } from "@/lib/api";
import { type Catalogue, type ChampDroit, date, gesteConfirme, lireOperateur, type NotesCible, type RoleOperateur, type ValeurDroit } from "@/lib/operateur";

/** Rôle de l'opérateur connecté (null tant qu'il n'est pas lu). Les gestes hors rôle sont masqués ; le central les
 *  refuserait de toute façon (403). */
export function useRole(): RoleOperateur | null {
  const [role, setRole] = useState<RoleOperateur | null>(null);
  useEffect(() => {
    lireOperateur<{ role: RoleOperateur }>("/v1/operateur/moi").then((m) => setRole(m?.role ?? null), () => setRole(null));
  }, []);
  return role;
}

export function useCatalogue(): Catalogue | null {
  const [c, setC] = useState<Catalogue | null>(null);
  useEffect(() => {
    lireOperateur<Catalogue>("/v1/operateur/catalogue").then(setC, () => setC(null));
  }, []);
  return c;
}

export function Messages({ erreur, info }: { erreur: string | null; info: string | null }) {
  return (
    <>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {info ? (
        <p className="op-ok" role="status">
          <Icone nom="circle-check" />
          {info}
        </p>
      ) : null}
    </>
  );
}

function ChampValeur({ champ, valeur, modele, onChange, prefixe }: { champ: ChampDroit; valeur: ValeurDroit | undefined; modele: ValeurDroit; onChange: (v: ValeurDroit | undefined) => void; prefixe: string }) {
  const id = `${prefixe}-${champ.nom}`;
  const surcharge = valeur !== undefined;
  const v = surcharge ? valeur : modele;
  const libelleModele = modele === null ? "illimité" : modele === true ? "oui" : modele === false ? "non" : String(modele);
  return (
    <div className="op-droit">
      <label htmlFor={id}>{champ.libelle}</label>
      {champ.genre === "oui_non" ? (
        <select id={id} value={v === true ? "oui" : "non"} onChange={(e) => onChange(e.target.value === "oui")}>
          <option value="oui">oui</option>
          <option value="non">non</option>
        </select>
      ) : champ.genre === "choix" ? (
        <select id={id} value={String(v)} onChange={(e) => onChange(e.target.value)}>
          {champ.choix.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      ) : (
        <div className="in-f">
          <input
            id={id}
            type="number"
            min={0}
            value={v === null || v === undefined ? "" : String(v)}
            placeholder={champ.genre === "nombre" ? "illimité" : ""}
            onChange={(e) => onChange(e.target.value === "" ? (champ.genre === "nombre" ? null : 0) : Number(e.target.value))}
          />
        </div>
      )}
      <span className="t4">
        {surcharge ? (
          <button type="button" className="op-lien" onClick={() => onChange(undefined)}>
            rendre la valeur du modèle ({libelleModele})
          </button>
        ) : (
          `modèle : ${libelleModele}`
        )}
      </span>
    </div>
  );
}

/** Droits groupés : chaque champ montre la valeur du modèle ; seuls les champs changés sont envoyés (surcharges). */
export function FormulaireDroits({
  catalogue, base, droits, onChange, prefixe = "dr", seulement, reference,
}: {
  catalogue: Catalogue; base: string; droits: Record<string, ValeurDroit>; onChange: (d: Record<string, ValeurDroit>) => void; prefixe?: string; seulement?: string[];
  /** Valeurs de départ affichées à la place de celles du modèle (dérogation : les droits effectifs de l'espace). */
  reference?: Record<string, ValeurDroit>;
}) {
  const modele = reference ?? catalogue.modeles.find((m) => m.nom === base)?.droits ?? {};
  const champs = catalogue.champs.filter((c) => !seulement || seulement.includes(c.nom));
  const groupes = [...new Set(champs.map((c) => c.groupe))];
  return (
    <div className="op-droits">
      {groupes.map((g) => (
        <fieldset key={g} className="op-groupe">
          <legend>{g}</legend>
          {champs
            .filter((c) => c.groupe === g)
            .map((c) => (
              <ChampValeur
                key={c.nom}
                champ={c}
                prefixe={prefixe}
                valeur={droits[c.nom]}
                modele={modele[c.nom] ?? null}
                onChange={(v) => {
                  const d = { ...droits };
                  if (v === undefined) delete d[c.nom];
                  else d[c.nom] = v;
                  onChange(d);
                }}
              />
            ))}
        </fieldset>
      ))}
    </div>
  );
}

/** V3 : notes internes et étiquettes du support (jamais montrées au client). Tout opérateur peut les poser ; chaque
 *  écriture est confirmée par sa passkey et journalisée. */
export function NotesEtiquettes({ genre, cible, valeur, onFait }: { genre: "utilisateur" | "espace"; cible: string; valeur: NotesCible; onFait: () => void }) {
  const [texte, setTexte] = useState("");
  const [etiquettes, setEtiquettes] = useState(valeur.etiquettes.join(", "));
  const [erreur, setErreur] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  useEffect(() => setEtiquettes(valeur.etiquettes.join(", ")), [valeur.etiquettes]);

  async function faire(geste: "note" | "etiquette", appel: Parameters<typeof gesteConfirme>[2]) {
    setOccupe(true);
    setErreur(null);
    const err = await gesteConfirme(geste, cible, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setTexte("");
      onFait();
    }
  }
  const liste = () => etiquettes.split(",").map((x) => x.trim()).filter(Boolean);
  return (
    <div className="op-formulaire">
      <Messages erreur={erreur} info={null} />
      <div className="op-champ">
        <label htmlFor={`et-${cible}`}>Étiquettes (séparées par des virgules)</label>
        <div className="op-ligne">
          <div className="in-f" style={{ flex: 1 }}>
            <input id={`et-${cible}`} value={etiquettes} onChange={(e) => setEtiquettes(e.target.value)} placeholder="vip, rappeler" />
          </div>
          <button
            type="button"
            className="bt sec"
            disabled={occupe}
            onClick={() => faire("etiquette", (confirmation) => api.put("/v1/operateur/etiquettes", { cible_type: genre, cible_id: cible, etiquettes: liste(), confirmation }))}
          >
            <Icone nom="tag" />
            Enregistrer
          </button>
        </div>
      </div>
      {valeur.etiquettes.length ? (
        <div className="op-etiquettes">
          {valeur.etiquettes.map((e) => (
            <span key={e} className="op-etiquette">
              {e}
            </span>
          ))}
        </div>
      ) : null}
      <div className="op-champ">
        <label htmlFor={`nt-${cible}`}>Nouvelle note interne</label>
        <textarea id={`nt-${cible}`} className="op-texte" rows={3} maxLength={2000} value={texte} onChange={(e) => setTexte(e.target.value)} />
      </div>
      <div className="op-actions">
        <button
          type="button"
          className="bt sec"
          disabled={occupe || !texte.trim()}
          onClick={() => faire("note", (confirmation) => api.post("/v1/operateur/notes", { cible_type: genre, cible_id: cible, texte, confirmation }))}
        >
          <Icone nom="message-square-plus" />
          Ajouter la note
        </button>
      </div>
      {valeur.notes.length === 0 ? (
        <p className="op-vide">Aucune note.</p>
      ) : (
        <div>
          {valeur.notes.map((n) => (
            <div key={n.id} className="op-note">
              <p>{n.texte}</p>
              <span className="t4">
                {n.par} · {date(n.cree_le)} ·{" "}
                <button
                  type="button"
                  className="op-lien"
                  disabled={occupe}
                  onClick={() => faire("note", (confirmation) => api.post(`/v1/operateur/notes/${encodeURIComponent(n.id)}/suppression`, { confirmation }))}
                >
                  supprimer
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
