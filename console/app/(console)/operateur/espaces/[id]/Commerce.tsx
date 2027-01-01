"use client";
// Fiche d'un espace · commerce : contrat sur mesure (attribution, fin, passage à la dernière version), dérogations
// ponctuelles, facture manuelle. Chaque geste est confirmé par la passkey de l'opérateur et inscrit au journal.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau } from "@/components/planche";
import { api } from "@/lib/api";
import {
  type CommerceEspace, date, type Forfait, gesteConfirme, LIBELLE_ETAT_CONTRAT, lireOperateur, peutFinance, type RoleOperateur, somme, type ValeurDroit,
  versMineures, versSecondes,
} from "@/lib/operateur";
import { FormulaireDroits, Messages, useCatalogue } from "../../communs";

type Ligne = { libelle: string; quantite: string; unitaire: string };

export function CommerceEspacePanneaux({ espaceId, formules, role, onFait }: { espaceId: string; formules: { nom: string; libelle: string }[]; role: RoleOperateur | null; onFait: () => void }) {
  const catalogue = useCatalogue();
  const [v, setV] = useState<CommerceEspace | null>(null);
  const [forfaits, setForfaits] = useState<Forfait[]>([]);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  // Contrat
  const [forfaitId, setForfaitId] = useState("");
  const [debut, setDebut] = useState("");
  const [fin, setFin] = useState("");
  const [renouvellement, setRenouvellement] = useState(false);
  const [retour, setRetour] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  // Dérogation
  const [derog, setDerog] = useState<Record<string, ValeurDroit>>({});
  const [derogFin, setDerogFin] = useState("");
  const [derogMotif, setDerogMotif] = useState("");
  const [derogOuverte, setDerogOuverte] = useState(false);
  // Facture manuelle
  const [devise, setDevise] = useState("EUR");
  const [lignes, setLignes] = useState<Ligne[]>([{ libelle: "", quantite: "1", unitaire: "" }]);
  const [depuisContrat, setDepuisContrat] = useState(false);
  const [remise, setRemise] = useState("");
  const [motif, setMotif] = useState("");

  const base = `/v1/operateur/espaces/${encodeURIComponent(espaceId)}`;
  const charger = useCallback(() => {
    lireOperateur<CommerceEspace>(`${base}/commerce`).then(setV, (e) => setErreur(e instanceof Error ? e.message : String(e)));
    lireOperateur<{ forfaits: Forfait[] }>("/v1/operateur/forfaits").then((r) => setForfaits((r?.forfaits ?? []).filter((f) => !f.archive_le)), () => setForfaits([]));
  }, [base]);
  useEffect(() => charger(), [charger]);

  async function geste(nom: Parameters<typeof gesteConfirme>[0], appel: Parameters<typeof gesteConfirme>[2], fait: string, apres?: () => void) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme(nom, espaceId, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      apres?.();
      charger();
      onFait();
    }
  }

  const finance = peutFinance(role);
  const enCours = v?.contrats.find((k) => k.etat === "actif" || k.etat === "a_venir" || (k.etat === "echu" && !k.termine_le));
  const lignesValides = lignes.filter((l) => l.libelle.trim().length >= 2 && Number(l.quantite) >= 1 && versMineures(l.unitaire, devise) !== null);

  return (
    <>
      <Messages erreur={erreur} info={info} />
      <div className="op-grille">
        <Panneau titre="Contrat sur mesure" droite={v ? (v.contrat_actif ? "actif" : "aucun contrat actif") : ""}>
          {!v ? (
            <p className="op-vide">Chargement…</p>
          ) : (
            <div className="op-formulaire">
              {enCours ? (
                <dl className="op-def">
                  <dt>Forfait</dt>
                  <dd>
                    {enCours.forfait ?? enCours.forfait_id} · version {enCours.version} · <Etat ton={enCours.etat === "actif" ? "ok" : "alerte"}>{LIBELLE_ETAT_CONTRAT[enCours.etat]}</Etat>
                  </dd>
                  <dt>Période</dt>
                  <dd>
                    du {date(enCours.debut)} {enCours.fin ? `au ${date(enCours.fin)}` : "sans fin"}
                    {enCours.renouvellement ? " · renouvellement automatique" : ` · retour à ${enCours.retour} à l'échéance`}
                  </dd>
                  {enCours.reference ? (
                    <>
                      <dt>Bon de commande</dt>
                      <dd className="mono">{enCours.reference}</dd>
                    </>
                  ) : null}
                </dl>
              ) : (
                <p className="op-vide">Aucun contrat : l&apos;espace a sa formule standard.</p>
              )}
              {finance && enCours ? (
                <div className="op-actions">
                  <button type="button" className="bt sec" disabled={occupe} onClick={() => geste("contrat", (confirmation) => api.post(`/v1/operateur/contrats/${enCours.id}/version`, { confirmation }), "Contrat passé à la dernière version du forfait.")}>
                    Passer à la dernière version
                  </button>
                  <button type="button" className="bt danger" disabled={occupe} onClick={() => geste("contrat", (confirmation) => api.post(`/v1/operateur/contrats/${enCours.id}/fin`, { confirmation }), "Contrat terminé : formule de retour posée.")}>
                    Mettre fin au contrat
                  </button>
                </div>
              ) : null}
              {finance ? (
                <form
                  className="op-formulaire"
                  onSubmit={(e) => {
                    e.preventDefault();
                    geste(
                      "contrat",
                      (confirmation) =>
                        api.post(`${base}/contrats`, {
                          forfait_id: forfaitId, debut: versSecondes(debut), fin: versSecondes(fin), renouvellement, retour: retour || null, reference: reference || null, notes: notes || null, confirmation,
                        }),
                      "Contrat attribué : les droits du forfait s'appliquent.",
                      () => (setForfaitId(""), setDebut(""), setFin(""), setReference(""), setNotes("")),
                    );
                  }}
                >
                  <div className="op-ligne">
                    <div className="op-champ">
                      <label htmlFor="ct-forfait">{enCours ? "Remplacer par le forfait" : "Attribuer le forfait"}</label>
                      <select id="ct-forfait" value={forfaitId} onChange={(e) => setForfaitId(e.target.value)} required>
                        <option value="">Choisir…</option>
                        {forfaits.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.libelle} (v{f.version})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="op-champ">
                      <label htmlFor="ct-debut">Début (vide : maintenant)</label>
                      <div className="in-f">
                        <input id="ct-debut" type="date" value={debut} onChange={(e) => setDebut(e.target.value)} />
                      </div>
                    </div>
                    <div className="op-champ">
                      <label htmlFor="ct-fin">Fin (vide : sans fin)</label>
                      <div className="in-f">
                        <input id="ct-fin" type="date" value={fin} onChange={(e) => setFin(e.target.value)} />
                      </div>
                    </div>
                    <div className="op-champ">
                      <label htmlFor="ct-retour">Formule à l&apos;échéance</label>
                      <select id="ct-retour" value={retour} onChange={(e) => setRetour(e.target.value)}>
                        <option value="">celle de l&apos;espace</option>
                        {formules.map((f) => (
                          <option key={f.nom} value={f.nom}>
                            {f.libelle}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="op-ligne">
                    <label style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
                      <input type="checkbox" checked={renouvellement} onChange={(e) => setRenouvellement(e.target.checked)} />
                      Renouvellement automatique (reste actif après la fin)
                    </label>
                    <div className="op-champ">
                      <label htmlFor="ct-ref">Bon de commande</label>
                      <div className="in-f">
                        <input id="ct-ref" maxLength={80} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="BC-2026-014" />
                      </div>
                    </div>
                    <div className="op-champ" style={{ flex: 1 }}>
                      <label htmlFor="ct-notes">Notes</label>
                      <div className="in-f">
                        <input id="ct-notes" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
                      </div>
                    </div>
                    <button type="submit" className="bt bleu" disabled={occupe || !forfaitId}>
                      <Icone nom="key-round" />
                      Confirmer le contrat
                    </button>
                  </div>
                  {forfaits.length === 0 ? <p className="op-vide">Aucun forfait proposé : créez-en un dans « Forfaits ».</p> : null}
                </form>
              ) : null}
              {v.contrats.length > 1 ? (
                <details>
                  <summary className="t3">Historique ({v.contrats.length} contrats)</summary>
                  <dl className="op-def" style={{ marginTop: 8 }}>
                    {v.contrats.map((k) => (
                      <div key={k.id} style={{ display: "contents" }}>
                        <dt className="t3">{date(k.cree_le)}</dt>
                        <dd>
                          {k.forfait ?? k.forfait_id} v{k.version} · {LIBELLE_ETAT_CONTRAT[k.etat]}
                          {k.termine_le ? ` le ${date(k.termine_le)}` : ""}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </details>
              ) : null}
            </div>
          )}
        </Panneau>

        <Panneau titre="Dérogations" droite={v ? String(v.derogations.filter((d) => d.active).length) + " active(s)" : ""}>
          {!v ? (
            <p className="op-vide">Chargement…</p>
          ) : (
            <div className="op-formulaire">
              {v.derogations.length === 0 ? (
                <p className="op-vide">Aucune dérogation : les droits sont ceux de la formule ou du contrat.</p>
              ) : (
                <dl className="op-def">
                  {v.derogations.map((d) => (
                    <div key={d.id} style={{ display: "contents" }}>
                      <dt className="mono">
                        {Object.entries(d.droits)
                          .map(([k, x]) => `${k} = ${x === null ? "illimité" : String(x)}`)
                          .join(" · ")}
                      </dt>
                      <dd>
                        « {d.motif} » · {d.fin ? `jusqu'au ${date(d.fin)}` : "sans fin"} · {d.active ? <Etat ton="ok">active</Etat> : <Etat ton="">échue</Etat>}
                        {finance ? (
                          <>
                            {" "}
                            <button type="button" className="op-lien" disabled={occupe} onClick={() => geste("derogation", (confirmation) => api.post(`${base}/derogations/${d.id}/retrait`, { confirmation }), "Dérogation retirée.")}>
                              retirer
                            </button>
                          </>
                        ) : null}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
              {finance && catalogue && !derogOuverte ? (
                <div className="op-actions">
                  <button type="button" className="bt sec" onClick={() => setDerogOuverte(true)}>
                    <Icone nom="plus" />
                    Nouvelle dérogation
                  </button>
                </div>
              ) : null}
              {finance && catalogue && derogOuverte ? (
                <form
                  className="op-formulaire"
                  onSubmit={(e) => {
                    e.preventDefault();
                    geste(
                      "derogation",
                      (confirmation) => api.post(`${base}/derogations`, { droits: derog, fin: versSecondes(derogFin), motif: derogMotif, confirmation }),
                      "Dérogation posée.",
                      () => (setDerog({}), setDerogFin(""), setDerogMotif(""), setDerogOuverte(false)),
                    );
                  }}
                >
                  <FormulaireDroits catalogue={catalogue} base="solo" reference={v.droits} droits={derog} onChange={setDerog} prefixe="dg" />
                  <div className="op-ligne">
                    <div className="op-champ">
                      <label htmlFor="dg-fin">Jusqu&apos;au (vide : sans fin)</label>
                      <div className="in-f">
                        <input id="dg-fin" type="date" value={derogFin} onChange={(e) => setDerogFin(e.target.value)} />
                      </div>
                    </div>
                    <div className="op-champ" style={{ flex: 1 }}>
                      <label htmlFor="dg-motif">Motif (vu dans le journal)</label>
                      <div className="in-f">
                        <input id="dg-motif" required minLength={3} maxLength={200} value={derogMotif} onChange={(e) => setDerogMotif(e.target.value)} placeholder="Pilote de 30 jours" />
                      </div>
                    </div>
                    <button type="button" className="bt sec" onClick={() => setDerogOuverte(false)}>
                      Annuler
                    </button>
                    <button type="submit" className="bt bleu" disabled={occupe || Object.keys(derog).length === 0 || derogMotif.trim().length < 3}>
                      <Icone nom="key-round" />
                      Confirmer
                    </button>
                  </div>
                </form>
              ) : null}
            </div>
          )}
        </Panneau>
      </div>

      {finance ? (
        <Panneau titre="Facture manuelle" droite="émise tout de suite · réglée par virement">
          <form
            className="op-formulaire"
            onSubmit={(e) => {
              e.preventDefault();
              geste(
                "facture",
                (confirmation) =>
                  api.post(`${base}/factures`, {
                    devise,
                    lignes: lignesValides.map((l) => ({ libelle: l.libelle.trim(), quantite: Number(l.quantite), unitaire: versMineures(l.unitaire, devise) })),
                    depuis_contrat: depuisContrat,
                    remise_pourcentage: remise ? Number(remise) : null,
                    motif: motif || null,
                    confirmation,
                  }),
                "Facture émise (numérotée) : elle apparaît chez le client, à régler par virement.",
                () => (setLignes([{ libelle: "", quantite: "1", unitaire: "" }]), setRemise(""), setMotif(""), setDepuisContrat(false)),
              );
            }}
          >
            <div className="op-ligne">
              <div className="op-champ">
                <label htmlFor="fm-devise">Devise</label>
                <select id="fm-devise" value={devise} onChange={(e) => setDevise(e.target.value)}>
                  {["EUR", "GNF", "USD"].map((d) => (
                    <option key={d}>{d}</option>
                  ))}
                </select>
              </div>
              <label style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={depuisContrat} disabled={!v?.contrat_actif} onChange={(e) => setDepuisContrat(e.target.checked)} />
                Ajouter la ligne du contrat en cours
              </label>
            </div>
            {lignes.map((l, i) => (
              <div key={i} className="op-ligne">
                <div className="op-champ" style={{ flex: 1 }}>
                  <label htmlFor={`fm-l${i}`}>Ligne {i + 1}</label>
                  <div className="in-f">
                    <input id={`fm-l${i}`} maxLength={200} value={l.libelle} onChange={(e) => setLignes(lignes.map((x, j) => (j === i ? { ...x, libelle: e.target.value } : x)))} placeholder="Accompagnement de mise en production" />
                  </div>
                </div>
                <div className="op-champ">
                  <label htmlFor={`fm-q${i}`}>Quantité</label>
                  <div className="in-f">
                    <input id={`fm-q${i}`} type="number" min={1} value={l.quantite} onChange={(e) => setLignes(lignes.map((x, j) => (j === i ? { ...x, quantite: e.target.value } : x)))} />
                  </div>
                </div>
                <div className="op-champ">
                  <label htmlFor={`fm-u${i}`}>Prix unitaire ({devise})</label>
                  <div className="in-f">
                    <input id={`fm-u${i}`} inputMode="decimal" value={l.unitaire} onChange={(e) => setLignes(lignes.map((x, j) => (j === i ? { ...x, unitaire: e.target.value } : x)))} />
                  </div>
                </div>
                {lignes.length > 1 ? (
                  <button type="button" className="bt sec" aria-label={`Retirer la ligne ${i + 1}`} onClick={() => setLignes(lignes.filter((_, j) => j !== i))}>
                    <Icone nom="x" />
                  </button>
                ) : null}
              </div>
            ))}
            <div className="op-ligne">
              <button type="button" className="bt sec" onClick={() => setLignes([...lignes, { libelle: "", quantite: "1", unitaire: "" }])}>
                <Icone nom="plus" />
                Ajouter une ligne
              </button>
              <div className="op-champ">
                <label htmlFor="fm-remise">Remise (%)</label>
                <div className="in-f">
                  <input id="fm-remise" type="number" min={1} max={100} value={remise} onChange={(e) => setRemise(e.target.value)} />
                </div>
              </div>
              <div className="op-champ" style={{ flex: 1 }}>
                <label htmlFor="fm-motif">Objet (facultatif)</label>
                <div className="in-f">
                  <input id="fm-motif" maxLength={200} value={motif} onChange={(e) => setMotif(e.target.value)} />
                </div>
              </div>
              <p className="t3" style={{ margin: 0 }}>
                Sous-total : {somme(lignesValides.reduce((a, l) => a + Number(l.quantite) * (versMineures(l.unitaire, devise) ?? 0), 0), devise)}
                {depuisContrat ? " + contrat" : ""}
              </p>
              <button type="submit" className="bt bleu" disabled={occupe || (lignesValides.length === 0 && !depuisContrat)}>
                <Icone nom="key-round" />
                Confirmer et émettre
              </button>
            </div>
          </form>
        </Panneau>
      ) : null}
    </>
  );
}
