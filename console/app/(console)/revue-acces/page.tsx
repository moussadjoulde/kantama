"use client";
// Revue des accès (lot L, Équipe et Entreprise) : campagne en cours (ce qui reste à revoir, membre par membre), signalements
// (passkeys et jetons inutilisés, membres sans connexion, départs à signer), réglages, historique des campagnes closes.
// Un gestionnaire confirme ou retire, ligne par ligne ; un retrait chez un agent reste un ORDRE SIGNÉ, préparé ici et
// relu dans son tiroir. Rien n'est retiré automatiquement. La clôture se confirme par passkey sur le rapport de revue,
// relu ici dans ses octets exacts (défi recalculé dans le navigateur).

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { api, ErreurApi, type CampagneRevue, type ElementRevue, type ReglagesRevue, type RevueAccesVue } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { date, ilYA } from "@/lib/ordre";
import { decoderRapport, defiRevue, LIBELLES_GENRES, type RapportRevue } from "@/lib/urgence";
import { obtenirPasskey, PasskeyAnnulee } from "@/lib/webauthn";

const LIBELLES_REGLAGES: Record<keyof ReglagesRevue, string> = {
  periodicite_j: "Une campagne tous les (jours)",
  duree_j: "Durée d'une campagne (jours)",
  inutilise_j: "Passkey ou jeton inutilisé depuis (jours)",
  sans_connexion_j: "Membre sans connexion depuis (jours)",
};

function Signalements({ liste, libelles }: { liste: string[]; libelles: Record<string, string> }) {
  if (!liste.length) return null;
  return (
    <span className="ra-s">
      {liste.map((s) => (
        <span key={s}>{libelles[s] ?? s}</span>
      ))}
    </span>
  );
}

function detailElement(x: ElementRevue): string {
  const d = x.detail as Record<string, unknown>;
  if (x.genre === "passkey") {
    const agents = (d.agents as string[] | undefined) ?? [];
    return `créée ${ilYA(d.cree_le as number)} · utilisée ${ilYA(d.utilise_le as number | null)}${d.suspendue ? " · suspendue" : ""}${agents.length ? ` · connue de ${agents.join(", ")}` : ""}`;
  }
  if (x.genre === "jeton_mcp" || x.genre === "jeton_scim") return `créé ${ilYA(d.cree_le as number)} · utilisé ${ilYA(d.utilise_le as number | null)}`;
  if (x.genre === "role") {
    const agents = (d.agents as { hote: string; a_jour: boolean }[] | undefined) ?? [];
    return agents.length ? `signe sur ${agents.map((a) => `${a.hote}${a.a_jour ? "" : " (à mettre à jour)"}`).join(", ")}` : "aucun agent ne le connaît encore";
  }
  if (x.genre === "depart") return `encore connu de ${((d.agents as string[] | undefined) ?? []).join(", ")}`;
  return "";
}

function Decision({ x, gestionnaire, moi, decider, occupe }: { x: ElementRevue; gestionnaire: boolean; moi: string; decider: (x: ElementRevue, d: "confirme" | "retire") => void; occupe: boolean }) {
  if (x.decision) {
    return (
      <span className={x.decision === "confirme" ? "ra-ok" : "ra-ko"} data-decision={x.decision}>
        {x.decision === "confirme" ? "Confirmé" : "Retiré"} · {x.decide_par}
        {x.suite?.ordres?.length ? (
          <>
            {" · "}
            {x.suite.ordres.map((o) => (
              <Link key={o.id} href={`?ordre=${encodeURIComponent(o.id)}`} data-ordre-prepare={o.id}>
                ordre à signer ({o.hote})
              </Link>
            ))}
          </>
        ) : null}
      </span>
    );
  }
  if (!gestionnaire) return <span className="t3">à revoir</span>;
  if (x.membre === moi) return <span className="t3" title="Vos propres accès sont revus par un autre gestionnaire">par un autre gestionnaire</span>;
  return (
    <>
      <button type="button" className="bt sec" onClick={() => decider(x, "confirme")} disabled={occupe} data-confirmer={x.id}>
        <Icone nom="check" />
        Confirmer
      </button>
      <button type="button" className="bt disc" onClick={() => decider(x, "retire")} disabled={occupe} data-retirer={x.id}>
        Retirer
      </button>
    </>
  );
}

export default function RevueAcces() {
  const [v, setV] = useState<RevueAccesVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const [relecture, setRelecture] = useState<{ rapport: RapportRevue; octets: string; defi_id: string; options: Record<string, unknown>; conforme: boolean } | null>(null);
  const [reglages, setReglages] = useState<ReglagesRevue | null>(null);

  const recharger = useCallback(async () => {
    try {
      const x = await api.get<RevueAccesVue>("/v1/revue-acces");
      setV(x);
      setReglages((r) => r ?? x.reglages);
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Revue illisible.");
    }
  }, []);
  useEffect(() => {
    recharger();
  }, [recharger]);
  useFlux((e) => {
    if (e.type.startsWith("revue_acces.") || e.type.startsWith("membre.") || e.type.startsWith("passkey.")) recharger();
  });

  async function geste<T>(f: () => Promise<T>, defaut: string): Promise<T | null> {
    setOccupe(true);
    setErreur(null);
    try {
      return await f();
    } catch (e) {
      if (!(e instanceof PasskeyAnnulee)) setErreur(e instanceof ErreurApi && e.statut === 402 ? "La revue des accès vient avec Équipe." : e instanceof Error ? e.message : defaut);
      return null;
    } finally {
      setOccupe(false);
    }
  }

  const lancer = () => geste(async () => setV(await api.post<RevueAccesVue>("/v1/revue-acces/campagnes")), "Campagne impossible.");
  const decider = (x: ElementRevue, d: "confirme" | "retire") =>
    geste(async () => {
      await api.post(`/v1/revue-acces/elements/${encodeURIComponent(x.id)}`, { decision: d });
      await recharger();
    }, "Décision refusée.");
  const enregistrer = () =>
    geste(async () => {
      setV(await api.put<RevueAccesVue>("/v1/revue-acces/reglages", reglages));
    }, "Réglages refusés.");
  const preparerCloture = (c: CampagneRevue) =>
    geste(async () => {
      const o = await api.post<{ defi_id: string; options: Record<string, unknown>; rapport: string }>(`/v1/revue-acces/campagnes/${encodeURIComponent(c.id)}/cloture/options`);
      const rapport = decoderRapport(o.rapport);
      if (!rapport) throw new Error("Le rapport de revue est illisible : ne le confirmez pas.");
      // Le défi présenté à la passkey est recalculé ici, sur les octets exacts du rapport affiché.
      const conforme = (await defiRevue(o.rapport)) === (o.options as { challenge: string }).challenge;
      setRelecture({ rapport, octets: o.rapport, defi_id: o.defi_id, options: o.options, conforme });
    }, "Clôture impossible.");
  const clore = (c: CampagneRevue) =>
    geste(async () => {
      if (!relecture?.conforme) return;
      const credential = await obtenirPasskey(relecture.options);
      setV(await api.post<RevueAccesVue>(`/v1/revue-acces/campagnes/${encodeURIComponent(c.id)}/cloture`, { defi_id: relecture.defi_id, credential }));
      setRelecture(null);
    }, "Clôture refusée.");

  const parMembre = useMemo(() => {
    const m = new Map<string, ElementRevue[]>();
    for (const x of v?.en_cours?.elements ?? []) m.set(x.nom, [...(m.get(x.nom) ?? []), x]);
    return [...m.entries()];
  }, [v]);
  const camp = v?.en_cours ?? null;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Revue des accès</h1>
          <p>Chaque gestionnaire confirme ou retire les accès de chacun. Rien n&apos;est retiré sans décision ; un retrait chez un agent reste un ordre signé.</p>
        </div>
        {v?.gestionnaire && v.droit && !camp ? (
          <button type="button" className="bt sec-bleu" onClick={lancer} disabled={occupe} data-lancer-campagne>
            <Icone nom="badge-check" />
            Ouvrir une campagne
          </button>
        ) : null}
      </div>
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {!v ? (
        erreur ? null : <div className="k-pouls" style={{ height: 200, borderRadius: 8, background: "var(--n2)" }} />
      ) : (
        <>
          {!v.droit ? (
            <div className="gb-ban" data-formule>
              <Icone nom="lock" />
              <div>
                <b>Revue des accès : formules Équipe et Entreprise</b>
                <p>
                  Les campagnes déjà closes restent lisibles. <a href="/formule">Voir les formules</a>
                </p>
              </div>
            </div>
          ) : null}

          {camp ? (
            <section className="pn" data-campagne={camp.id}>
              <header className="pn-t">
                <b>Campagne en cours</b>
                <span className="pn-d">
                  ouverte le {date(camp.ouverte_le)} par {camp.ouverte_par} · échéance {date(camp.echeance)}
                  {camp.en_retard ? " · en retard : rien n'a été retiré" : ""}
                </span>
              </header>
              <div className="pn-c">
                <p className="t3" data-resume>
                  {camp.resume.a_revoir} à revoir · {camp.resume.confirmes} confirmé{camp.resume.confirmes > 1 ? "s" : ""} · {camp.resume.retires} retiré
                  {camp.resume.retires > 1 ? "s" : ""}
                  {camp.resume.signales ? ` · ${camp.resume.signales} signalé${camp.resume.signales > 1 ? "s" : ""}` : ""}
                </p>
                {parMembre.map(([nom, elements]) => (
                  <div className="ra-m" key={nom} data-membre={nom}>
                    <header>
                      <Icone nom="user" />
                      {nom}
                      <span className="t3">{elements.filter((x) => !x.decision).length} à revoir</span>
                    </header>
                    {elements.map((x) => (
                      <div className="ra-l" key={x.id} data-element={x.id} data-genre={x.genre}>
                        <span className="ra-g">{LIBELLES_GENRES[x.genre] ?? x.genre}</span>
                        <span>
                          {x.libelle}
                          <span className="t4"> · {detailElement(x)}</span>
                          <Signalements liste={[...x.signalements, ...(x.non_revu_le ? ["non_revu"] : [])]} libelles={{ ...v.libelles_signalements, non_revu: "non revu à l'échéance" }} />
                        </span>
                        <span className="ra-d">
                          <Decision x={x} gestionnaire={v.gestionnaire} moi={v.moi} decider={decider} occupe={occupe} />
                        </span>
                      </div>
                    ))}
                  </div>
                ))}
                {v.gestionnaire ? (
                  relecture ? (
                    <div className="ur-b" data-relecture-rapport>
                      <div className="ur-t">
                        <Icone nom="file-check" />
                        <b>Rapport de revue que vous confirmez</b>
                      </div>
                      <p>
                        {relecture.rapport.resume.elements} accès revus : {relecture.rapport.resume.confirmes} confirmés, {relecture.rapport.resume.retires} retirés,{" "}
                        {relecture.rapport.resume.non_revus_a_echeance} non revus à l&apos;échéance. Clos par {relecture.rapport.close_par.nom}.
                      </p>
                      {relecture.conforme ? null : (
                        <p className="k-err" role="alert">
                          <Icone nom="alert-triangle" />
                          Le défi proposé ne correspond pas au rapport affiché : ne le confirmez pas.
                        </p>
                      )}
                      <div className="ur-a">
                        <button type="button" className="bt disc" onClick={() => setRelecture(null)} disabled={occupe}>
                          Annuler
                        </button>
                        <button type="button" className="bt bleu" onClick={() => clore(camp)} disabled={occupe || !relecture.conforme} data-confirmer-cloture>
                          <Icone nom="fingerprint" />
                          Confirmer par passkey
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button type="button" className="bt sec-bleu" onClick={() => preparerCloture(camp)} disabled={occupe || camp.resume.a_revoir > 0} data-clore>
                      <Icone nom="file-check" />
                      {camp.resume.a_revoir > 0 ? `Encore ${camp.resume.a_revoir} accès à revoir` : "Clore la campagne"}
                    </button>
                  )
                ) : null}
              </div>
            </section>
          ) : (
            <p className="t3" data-sans-campagne>
              Aucune campagne en cours.{v.prochaine && v.droit ? ` Prochaine campagne prévue le ${date(v.prochaine)}.` : ""}
            </p>
          )}

          <div className="gb-g3">
            <section className="pn gb-pl" data-signalements>
              <header className="pn-t">
                <b>Signalements</b>
                <span className="pn-d">{v.signalements.length ? `${v.signalements.length}` : "aucun"}</span>
              </header>
              <div className="pn-c">
                {v.signalements.length ? (
                  v.signalements.map((x, i) => (
                    <div className="ra-l" key={i} data-signalement={x.genre}>
                      <span className="ra-g">{LIBELLES_GENRES[x.genre] ?? x.genre}</span>
                      <span>
                        {x.nom} · {x.libelle}
                        <Signalements liste={x.signalements} libelles={v.libelles_signalements} />
                      </span>
                      <span />
                    </div>
                  ))
                ) : (
                  <p className="t3">Aucune passkey ni aucun jeton inutilisé, aucun départ à signer.</p>
                )}
              </div>
            </section>
            <section className="pn gb-pl" data-historique-revues>
              <header className="pn-t">
                <b>Campagnes closes</b>
                <span className="pn-d">{v.historique.length || "aucune"}</span>
              </header>
              <div className="pn-c">
                {v.historique.length ? (
                  <table className="tb">
                    <tbody>
                      {v.historique.map((c) => (
                        <tr key={c.id} data-campagne-close={c.id}>
                          <td>
                            {date(c.ouverte_le)} → {date(c.close_le)}
                            <span className="mono t4 cf-sha" title={`empreinte du rapport de revue, au journal chaîné : ${c.rapport_sha256}`}>
                              {" "}
                              {c.rapport_sha256?.slice(0, 16)}…
                            </span>
                          </td>
                          <td className="t3">
                            {c.resume.confirmes} confirmés · {c.resume.retires} retirés{c.resume.non_revus_a_echeance ? ` · ${c.resume.non_revus_a_echeance} en retard` : ""} · {c.close_par}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="t3">Aucune campagne close. Les rapports de revue sont versés au rapport de conformité.</p>
                )}
              </div>
            </section>
          </div>

          {v.gestionnaire && v.droit && reglages ? (
            <section className="pn" data-reglages-revue>
              <header className="pn-t">
                <b>Réglages</b>
                <span className="pn-d">trimestrielle par défaut</span>
              </header>
              <div className="pn-c ra-reg">
                {(Object.keys(LIBELLES_REGLAGES) as (keyof ReglagesRevue)[]).map((k) => (
                  <label key={k}>
                    {LIBELLES_REGLAGES[k]}
                    <input type="number" min={v.bornes[k][0]} max={v.bornes[k][1]} value={reglages[k]} onChange={(e) => setReglages({ ...reglages, [k]: Number(e.target.value) })} />
                  </label>
                ))}
                <button type="button" className="bt sec" onClick={enregistrer} disabled={occupe}>
                  Enregistrer
                </button>
              </div>
            </section>
          ) : null}
        </>
      )}
    </>
  );
}
