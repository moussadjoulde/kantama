"use client";
// Back-office opérateur V2 : pièces communes aux écrans (rôle courant, messages, notes et étiquettes).

import { useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api } from "@/lib/api";
import { date, gesteConfirme, lireOperateur, type NotesCible, type RoleOperateur } from "@/lib/operateur";

/** Rôle de l'opérateur connecté (null tant qu'il n'est pas lu). Les gestes hors rôle sont masqués ; le central les
 *  refuserait de toute façon (403). */
export function useRole(): RoleOperateur | null {
  const [role, setRole] = useState<RoleOperateur | null>(null);
  useEffect(() => {
    lireOperateur<{ role: RoleOperateur }>("/v1/operateur/moi").then((m) => setRole(m?.role ?? null), () => setRole(null));
  }, []);
  return role;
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
