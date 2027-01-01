"use client";
// Back-office opérateur · forfaits sur mesure (Entreprise négociée…) : liste et création depuis une formule modèle.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import { date, type Forfait, gesteConfirme, lireOperateur, peutFinance, somme } from "@/lib/operateur";
import { Messages, useCatalogue, useRole } from "../communs";
import { EditeurForfait } from "./Editeur";

export default function ForfaitsOperateur() {
  const role = useRole();
  const catalogue = useCatalogue();
  const [liste, setListe] = useState<Forfait[] | null>(null);
  const [nouveau, setNouveau] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);

  const charger = useCallback(() => {
    lireOperateur<{ forfaits: Forfait[] }>("/v1/operateur/forfaits").then((r) => setListe(r?.forfaits ?? []), (e) => setErreur(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => charger(), [charger]);

  return (
    <>
      <Titre h1="Forfaits sur mesure" sous="Une formule modèle, des droits ajustés et un prix · chaque modification crée une version ; un contrat reste sur la sienne" />
      <Messages erreur={erreur} info={info} />
      {peutFinance(role) && !nouveau ? (
        <div className="op-actions">
          <button type="button" className="bt sec" onClick={() => setNouveau(true)}>
            <Icone nom="plus" />
            Nouveau forfait
          </button>
        </div>
      ) : null}
      {nouveau && catalogue ? (
        <EditeurForfait
          catalogue={catalogue}
          libelleBouton="Confirmer et créer le forfait"
          occupe={occupe}
          onEnvoyer={async (x) => {
            setOccupe(true);
            setErreur(null);
            const err = await gesteConfirme("forfait", x.nom, (confirmation) => api.post("/v1/operateur/forfaits", { ...x, confirmation }));
            setOccupe(false);
            if (err) setErreur(err);
            else {
              setInfo(`Forfait « ${x.libelle} » créé.`);
              setNouveau(false);
              charger();
            }
          }}
        />
      ) : null}
      {!liste ? (
        <PanneauAttente titre="Forfaits" lignes={4} />
      ) : (
        <Panneau titre="Forfaits" droite={String(liste.length)}>
          {liste.length === 0 ? (
            <p className="op-vide">Aucun forfait sur mesure : les espaces ont les formules standard (Solo, Équipe, Entreprise).</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Forfait</th>
                    <th>Modèle</th>
                    <th>Prix</th>
                    <th>Version</th>
                    <th>Contrats actifs</th>
                    <th>Modifié</th>
                    <th>État</th>
                  </tr>
                </thead>
                <tbody>
                  {liste.map((f) => (
                    <tr key={f.id}>
                      <td>
                        <Link href={`/operateur/forfaits/${encodeURIComponent(f.id)}`}>{f.libelle}</Link> <span className="t3 mono">{f.nom}</span>
                      </td>
                      <td>{f.base}</td>
                      <td>
                        {somme(f.prix, f.devise)} / {f.periode === "mois" ? "mois" : "an"}
                        {f.mode === "par_membre" ? " / membre" : ""}
                      </td>
                      <td>v{f.version}</td>
                      <td>{f.contrats_actifs}</td>
                      <td className="t3">{date(f.maj_le)}</td>
                      <td>{f.archive_le ? <Etat ton="">archivé</Etat> : <Etat ton="ok">proposé</Etat>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panneau>
      )}
    </>
  );
}
