"use client";
// Back-office opérateur · fiche d'un forfait : nouvelle version, archivage, historique des versions, contrats.

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import { date, type ForfaitDetail, gesteConfirme, LIBELLE_ETAT_CONTRAT, lireOperateur, peutFinance, somme } from "@/lib/operateur";
import { Messages, useCatalogue, useRole } from "../../communs";
import { EditeurForfait } from "../Editeur";

export default function ForfaitOperateur() {
  const { id } = useParams<{ id: string }>();
  const role = useRole();
  const catalogue = useCatalogue();
  const [f, setF] = useState<ForfaitDetail | null>(null);
  const [edition, setEdition] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);

  const charger = useCallback(() => {
    lireOperateur<ForfaitDetail>(`/v1/operateur/forfaits/${encodeURIComponent(id)}`).then((d) => (d ? setF(d) : setErreur("Forfait introuvable.")), (e) => setErreur(e instanceof Error ? e.message : String(e)));
  }, [id]);
  useEffect(() => charger(), [charger]);

  async function geste(appel: Parameters<typeof gesteConfirme>[2], fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme("forfait", id, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      setEdition(false);
      charger();
    }
  }

  if (!f) return erreur ? <Messages erreur={erreur} info={null} /> : <PanneauAttente titre="Forfait" lignes={6} />;
  const chemin = `/v1/operateur/forfaits/${encodeURIComponent(f.id)}`;
  return (
    <>
      <Titre
        h1={f.libelle}
        sous={
          <>
            <Link href="/operateur/forfaits">Forfaits</Link> · <span className="mono">{f.nom}</span> · version {f.version} · {f.contrats_actifs} contrat(s) actif(s)
            {f.archive_le ? ` · archivé le ${date(f.archive_le)}` : ""}
          </>
        }
      />
      <Messages erreur={erreur} info={info} />
      {peutFinance(role) && !f.archive_le ? (
        <div className="op-actions">
          {!edition ? (
            <button type="button" className="bt sec" onClick={() => setEdition(true)}>
              <Icone nom="pencil" />
              Modifier (nouvelle version)
            </button>
          ) : null}
          <button type="button" className="bt sec" disabled={occupe} onClick={() => geste((confirmation) => api.post(`${chemin}/archive`, { confirmation }), "Forfait archivé : il n'est plus proposé ; les contrats en cours continuent.")}>
            <Icone nom="archive" />
            Archiver
          </button>
        </div>
      ) : null}
      {edition && catalogue ? (
        <>
          <p className="t3" style={{ margin: 0 }}>
            Les contrats en cours restent sur leur version ; passez-les à la nouvelle depuis la fiche de chaque espace concerné.
          </p>
          <EditeurForfait
            catalogue={catalogue}
            initial={f}
            nomFige
            libelleBouton="Confirmer la nouvelle version"
            occupe={occupe}
            onEnvoyer={(x) => geste((confirmation) => api.put(chemin, { ...x, nom: f.nom, confirmation }), "Nouvelle version enregistrée.")}
          />
        </>
      ) : null}
      <Panneau titre="Versions" droite={String(f.versions.length)}>
        <div className="op-defile">
          <table className="tb">
            <thead>
              <tr>
                <th>Version</th>
                <th>Libellé</th>
                <th>Modèle</th>
                <th>Prix</th>
                <th>Droits ajustés</th>
                <th>Date</th>
              </tr>
            </thead>
            <tbody>
              {f.versions.map((v) => (
                <tr key={v.version}>
                  <td>v{v.version}</td>
                  <td>{v.libelle}</td>
                  <td>{v.base}</td>
                  <td>
                    {somme(v.prix, v.devise)} / {v.periode === "mois" ? "mois" : "an"}
                    {v.mode === "par_membre" ? " / membre" : ""}
                  </td>
                  <td className="mono t3">
                    {Object.entries(v.droits)
                      .map(([k, x]) => `${k} = ${x === null ? "illimité" : String(x)}`)
                      .join(" · ") || "aucun (comme le modèle)"}
                  </td>
                  <td className="t3">{date(v.cree_le)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panneau>
      <Panneau titre="Contrats" droite={String(f.contrats.length)}>
        {f.contrats.length === 0 ? (
          <p className="op-vide">Aucun contrat : attribuez ce forfait depuis la fiche d&apos;un espace.</p>
        ) : (
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Espace</th>
                  <th>Version</th>
                  <th>Du</th>
                  <th>Au</th>
                  <th>Référence</th>
                  <th>État</th>
                </tr>
              </thead>
              <tbody>
                {f.contrats.map((k) => (
                  <tr key={k.id}>
                    <td>
                      <Link href={`/operateur/espaces/${encodeURIComponent(k.espace_id)}`}>{k.espace}</Link>
                    </td>
                    <td>v{k.version}</td>
                    <td className="t3">{date(k.debut)}</td>
                    <td className="t3">{k.fin ? date(k.fin) : "sans fin"}{k.renouvellement ? " · renouvelé" : ""}</td>
                    <td className="mono">{k.reference ?? "—"}</td>
                    <td>
                      <Etat ton={k.etat === "actif" ? "ok" : k.etat === "echu" ? "alerte" : ""}>{LIBELLE_ETAT_CONTRAT[k.etat]}</Etat>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panneau>
    </>
  );
}
