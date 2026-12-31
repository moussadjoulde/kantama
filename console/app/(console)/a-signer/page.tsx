"use client";
// À signer (planche v8 : C:a-signer, C:a-signer-vide ; au téléphone T:a-signer). Les ordres préparés
// attendent ici une passkey ; la relecture et la signature se font dans le tiroir de confiance
// (components/TiroirOrdre), ouvert par ?ordre=… au-dessus de la page.

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos, Sceau } from "@/components/marque";
import { Etat, Panneau, Pastille, Titre, Vide } from "@/components/planche";
import { api, type OrdreVue, type StatutOrdre, type Verification } from "@/lib/api";
import { useTel } from "@/lib/ecran";
import { useFlux } from "@/lib/flux";
import { compteARebours, date, decoderOrdre, estProduction, idCourt } from "@/lib/ordre";
import { quand, titreDe } from "@/lib/vue";
import "./a-signer.css";

const DUREE = 300;
const JOUR = 86400;
const SIGNES: StatutOrdre[] = ["waiting", "sent", "accepted", "succeeded", "failed", "scheduled", "cancelled"];
// « traites » et « clos » : anciens liens (lots 2 à 6), gardés.
const FILTRES: Record<string, { statuts: StatutOrdre[]; jour?: boolean; titre: string; sous: string }> = {
  signes: { statuts: SIGNES, jour: true, titre: "Signés aujourd'hui", sous: "Ordres signés ces dernières 24 heures, transmis à l'agent et reçus signés en retour" },
  refuses: { statuts: ["refused", "abandoned"], jour: true, titre: "Refusés", sous: "Ordres refusés avant signature, ou refusés par l'agent" },
  expires: { statuts: ["expired"], jour: true, titre: "Expirés", sous: "Ordres expirés avant leur dernière signature" },
  traites: { statuts: [...SIGNES, "refused"], titre: "Ordres transmis et reçus", sous: "Ordres signés, transmis à l'agent et reçus signés en retour" },
  clos: { statuts: ["expired", "abandoned"], titre: "Ordres expirés ou abandonnés", sous: "Ordres expirés avant leur dernière signature, ou abandonnés" },
};

function Statut({ o }: { o: OrdreVue }) {
  if (o.statut === "succeeded" || o.statut === "accepted") return <Etat ton="ok">{o.statut === "accepted" ? "Accepté" : "Exécuté"}</Etat>;
  if (o.statut === "failed") return <Etat ton="panne">Échec</Etat>;
  if (o.statut === "refused") return <Etat ton="panne">Refusé par l&apos;agent{o.recu?.reason ? ` · ${o.recu.reason}` : ""}</Etat>;
  if (o.statut === "abandoned") return <Etat ton="panne">Refusé</Etat>;
  if (o.statut === "waiting" || o.statut === "sent") return <Etat ton="">Transmis</Etat>;
  // Lot J : gardé par l'agent jusqu'à son heure signée, ou annulé avant.
  if (o.statut === "scheduled") return <Etat ton="">Planifié{o.planifie ? ` · ${date(o.planifie.a)}` : ""}</Etat>;
  if (o.statut === "cancelled") return <Etat ton="">Annulé</Etat>;
  return <Etat ton="">Expiré</Etat>;
}

/** Valeur principale de l'ordre (premier paramètre), lue dans ses octets exacts. */
function valeur(o: OrdreVue): { v: string; note: string } {
  try {
    const e = Object.entries(decoderOrdre(o.octets).params ?? {}).filter(([k]) => !["credential_id", "public_key", "batch"].includes(k));
    if (!e.length) return { v: o.action, note: "sans paramètre" };
    const [k, v] = e[0];
    return { v: String(v), note: e.length > 1 ? `${k} · + ${e.length - 1} paramètre${e.length > 2 ? "s" : ""}` : k };
  } catch {
    return { v: "illisible", note: "à refuser" };
  }
}

function ouvrirPalette() {
  window.dispatchEvent(new CustomEvent("kantama:palette"));
}

function ASigner() {
  const router = useRouter();
  const params = useSearchParams();
  const filtre = params.get("f") ?? "";
  const tel = useTel();
  const [ordres, setOrdres] = useState<OrdreVue[] | null>(null);
  const [verif, setVerif] = useState<Verification | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [refus, setRefus] = useState<string | null>(null);
  const [t, setT] = useState(() => Date.now() / 1000);

  useEffect(() => {
    const i = setInterval(() => setT(Date.now() / 1000), 1000);
    return () => clearInterval(i);
  }, []);

  const charger = useCallback(async () => {
    try {
      setOrdres(await api.get<OrdreVue[]>("/v1/ordres"));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Ordres illisibles.");
    }
  }, []);
  useEffect(() => {
    charger();
    api.get<Verification>("/v1/journal/verification").then(setVerif, () => undefined);
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("ordre.")) charger();
  });

  // Équipe (lot B) : chaque membre voit ici les ordres qui attendent SA signature ; les autres ordres en cours
  // (déjà signés par moi, ou que mon rôle ne permet pas de signer) attendent un autre membre, à part.
  const enCours = useMemo(() => (ordres ?? []).filter((o) => o.statut === "draft" && o.expire_le > t).sort((a, b) => a.expire_le - b.expire_le), [ordres, t]);
  const brouillons = useMemo(() => enCours.filter((o) => o.attend_ma_signature !== false || o.signee_par_moi), [enCours]);
  const autresMembres = useMemo(() => enCours.filter((o) => o.attend_ma_signature === false && !o.signee_par_moi), [enCours]);
  const historique = useMemo(() => {
    const f = FILTRES[filtre];
    const statut = (o: OrdreVue): StatutOrdre => (o.statut === "draft" && o.expire_le <= t ? "expired" : o.statut);
    return (ordres ?? [])
      .filter((o) => statut(o) !== "draft")
      .filter((o) => !f || (f.statuts.includes(statut(o)) && (!f.jour || t - o.cree_le < JOUR)))
      .slice(0, f ? 200 : 9);
  }, [ordres, filtre, t]);
  const premierBleu = brouillons.find((o) => !o.signee_par_moi)?.id;

  const ouvrir = (id: string) => {
    const p = new URLSearchParams(params.toString());
    p.set("ordre", id);
    router.push(`/a-signer?${p}`, { scroll: false });
  };

  async function refuser(id: string) {
    setRefus(id);
    try {
      await api.post(`/v1/ordres/${encodeURIComponent(id)}/abandon`);
      await charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Refus impossible.");
    } finally {
      setRefus(null);
    }
  }

  if (tel) {
    return (
      <>
        {erreur ? <p className="k-err">{erreur}</p> : null}
        {brouillons.map((o) => {
          const reste = o.expire_le - t;
          const autres = o.signataires.filter((s) => !s.moi).map((s) => (s.nom ? `${s.nom} (${s.libelle ?? "passkey"})` : (s.libelle ?? "un appareil")));
          return (
            <div className="gc-tc" key={o.id}>
              <div className="gc-tc-h">
                <Enclos part={reste / DUREE} taille={44} etat="attente" temps={compteARebours(reste)} />
                <div>
                  <b>{titreDe(o)}</b>
                  <span>
                    <span className="pa">{o.projet}</span>
                    <span className="pa">
                      {estProduction(o.env) ? <Icone nom="lock" /> : null}
                      {o.env}
                    </span>
                  </span>
                </div>
              </div>
              <p>
                {o.action}
                {o.assistant ? ` · préparé par l'assistant « ${o.assistant.nom} »` : o.prepare_par ? ` · préparé par ${o.prepare_par}` : ""}
              </p>
              <div className="gc-tc-f">
                <span className="t3">
                  {o.signees} sur {o.requises}
                  {autres.length ? ` · ${autres.join(", ")} a signé` : ""}
                </span>
                <button type="button" className={`bt ${o.id === premierBleu ? "bleu" : "sec-bleu"}`} onClick={() => ouvrir(o.id)}>
                  Relire et signer
                </button>
              </div>
            </div>
          );
        })}
        {ordres && brouillons.length === 0 ? <div className="gc-tpj t3">Rien n&apos;attend votre passkey.</div> : null}
        <div className="mu-g">Derniers ordres</div>
        {historique.map((o) => {
          const ok = o.statut === "succeeded" || o.statut === "accepted";
          return (
            <a className="gc-tpj" key={o.id} href={`/a-signer?ordre=${encodeURIComponent(o.id)}`} onClick={(e) => (e.preventDefault(), ouvrir(o.id))}>
              <Enclos part={ok ? 1 : 0} taille={14} etat={ok ? "signe" : "expire"} />
              <b>
                {titreDe(o)} · {o.projet}
              </b>
              <span className={o.statut === "expired" || o.statut === "draft" ? "t4" : "t3"}>
                {ok ? "exécuté" : o.statut === "failed" ? "échec" : o.statut === "refused" || o.statut === "abandoned" ? "refusé" : o.statut === "waiting" || o.statut === "sent" ? "transmis" : "expiré"}{" "}
                {quand(o.cree_le, t)}
              </span>
            </a>
          );
        })}
      </>
    );
  }

  const f = FILTRES[filtre];
  const sousTitre = f
    ? f.sous
    : ordres === null
      ? "Chargement…"
      : brouillons.length
        ? `${brouillons.length} ordre${brouillons.length > 1 ? "s attendent" : " attend"} votre passkey · un ordre expire 5 min après sa préparation`
        : "Rien n'attend votre passkey";
  const nbOrdres = ordres?.length ?? 0;
  const chaine = verif ? (
    verif.intact ? (
      `chaîne vérifiée · ${nbOrdres >= 200 ? "200+" : nbOrdres} ordre${nbOrdres > 1 ? "s" : ""}`
    ) : (
      <span className="rouge">chaîne rompue · événement {verif.rupture?.seq}</span>
    )
  ) : (
    `${nbOrdres} ordre${nbOrdres > 1 ? "s" : ""}`
  );

  return (
    <>
      <Titre h1="À signer" sous={sousTitre}
        droite={
          <button type="button" className="bt sec" onClick={ouvrirPalette}>
            <Icone nom="plus" />
            Préparer un ordre
          </button>
        } />

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      {ordres === null && !erreur ? <div className="k-pouls k-bloc" /> : null}

      {!f && ordres !== null ? (
        brouillons.length ? (
          <div className="ga-ocs">
            {brouillons.map((o) => {
              const reste = o.expire_le - t;
              const v = valeur(o);
              const signes = o.signataires.map((s) => (s.moi ? "cet appareil" : s.nom ? `${s.nom} (${s.libelle ?? "passkey"})` : (s.libelle ?? "un autre appareil")));
              const attendus = (o.en_attente_de ?? []).filter((x) => !x.moi).map((x) => x.nom);
              return (
                <div className="ga-oc" key={o.id}>
                  <Enclos part={reste / DUREE} taille={44} etat="attente" temps={compteARebours(reste)} />
                  <div className="ga-oc-c">
                    <b>{titreDe(o)}</b>
                    <span className="pas">
                      <Pastille>{o.projet}</Pastille>
                      <Pastille icone={estProduction(o.env) ? "lock" : undefined}>{estProduction(o.env) ? `${o.env} · protégé` : o.env}</Pastille>
                      <Pastille icone="users">
                        {o.signees} sur {o.requises}
                        {(o.membres_requis ?? 1) > 1 ? ` · ${o.membres_signes ?? 0} membre${(o.membres_signes ?? 0) > 1 ? "s" : ""} sur ${o.membres_requis} distincts` : ""}
                      </Pastille>
                    </span>
                    <span className="ga-oc-m">
                      {o.assistant ? (
                        <span className="as-par">
                          <Icone nom="bot" />
                          Préparé par l&apos;assistant « {o.assistant.nom} » · {quand(o.cree_le, t)}
                        </span>
                      ) : (
                        <>
                          Préparé{o.prepare_par ? ` par ${o.prepare_par}` : ""} · {quand(o.cree_le, t)}
                        </>
                      )}
                      {signes.length ? ` · signé par ${signes.join(", ")}` : ""}
                      {o.signee_par_moi && attendus.length ? <span data-attend={attendus.join(",")}> · en attente de {attendus.join(" ou ")}</span> : null}
                    </span>
                  </div>
                  <div className="ga-oc-v">
                    <b className="mono">{v.v}</b>
                    <span className="t4">{v.note}</span>
                  </div>
                  <div className="ga-oc-s">
                    <Sceau id={o.id} taille={30} />
                    <span className="mono t4">{idCourt(o.id)}</span>
                  </div>
                  <div className="ga-oc-b">
                    <button type="button" className={`bt ${o.id === premierBleu ? "bleu" : "sec-bleu"}`} onClick={() => ouvrir(o.id)}>
                      {o.signee_par_moi ? "Relire" : o.id === premierBleu ? "Relire et signer" : "Relire"}
                    </button>
                    <button type="button" className="bt disc" onClick={() => refuser(o.id)} disabled={refus === o.id}>
                      {refus === o.id ? "Refus…" : "Refuser"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <section className="pn ga-vz2">
            <Vide icone="pen-line" titre="Rien à signer" texte="Les ordres arrivent ici de trois façons. Chacun reste valable 5 minutes, le temps de le relire et de le signer.">
              <div className="ga-srcs">
                {[
                  ["zap", "Vous préparez une action", "Depuis un projet, ou Ctrl K puis « Préparer »."],
                  ["users", "Un membre ou un assistant en prépare une", "Si elle demande votre signature, elle apparaît ici, avec qui l'a préparée."],
                  ["bell", "Une alerte propose un geste", "Par exemple redémarrer un service qui ne répond plus : vous décidez de signer."],
                ].map(([i, b, s]) => (
                  <div className="ga-src" key={b}>
                    <Icone nom={i} />
                    <div>
                      <b>{b}</b>
                      <span>{s}</span>
                    </div>
                  </div>
                ))}
              </div>
            </Vide>
          </section>
        )
      ) : null}

      {!f && autresMembres.length ? (
        <Panneau titre="En attente d'un autre membre" droite={`${autresMembres.length}`}>
          <table className="tb" data-autres-membres>
            <tbody>
              {autresMembres.map((o) => (
                <tr key={o.id} className="k-clic" tabIndex={0} onClick={() => ouvrir(o.id)} onKeyDown={(k) => k.key === "Enter" && ouvrir(o.id)}>
                  <td>
                    <Enclos part={(o.expire_le - t) / DUREE} taille={12} etat="attente" />
                    <span className="ga-sp">{titreDe(o)}</span>
                  </td>
                  <td>
                    {o.projet} · {o.env}
                  </td>
                  <td className="mono">
                    {o.signees}/{o.requises}
                  </td>
                  <td className="t3" data-attend={(o.en_attente_de ?? []).map((x) => x.nom).join(",")}>
                    {o.en_attente_de?.length ? `en attente de ${o.en_attente_de.map((x) => x.nom).join(" ou ")}` : "aucun membre ne peut encore le signer"}
                    {o.je_peux_signer === false ? " · votre rôle ne permet pas de le signer" : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panneau>
      ) : null}

      {ordres !== null ? (
        <Panneau titre={f ? f.titre : "Derniers ordres"} droite={chaine}>
          {historique.length ? (
            <table className="tb">
              <thead>
                <tr>
                  <th>Heure</th>
                  <th>Ordre</th>
                  <th>Projet</th>
                  <th>Signatures</th>
                  <th>Statut</th>
                  {brouillons.length || f ? <th>Reçu de l&apos;agent</th> : null}
                </tr>
              </thead>
              <tbody>
                {historique.map((o) => {
                  const ok = o.statut === "succeeded" || o.statut === "accepted";
                  return (
                    <tr key={o.id} className="k-clic" tabIndex={0} onClick={() => ouvrir(o.id)} onKeyDown={(k) => k.key === "Enter" && ouvrir(o.id)}>
                      <td className="mono t3">{quand(o.cree_le, t)}</td>
                      <td>
                        <Enclos part={ok ? 1 : 0} taille={12} etat={ok ? "signe" : "expire"} />
                        <span className="ga-sp">{titreDe(o)}</span>
                        {o.assistant ? (
                          <span className="as-par as-par-l" title={`Préparé par l'assistant « ${o.assistant.nom} »`}>
                            <Icone nom="bot" />
                            {o.assistant.nom}
                          </span>
                        ) : null}
                      </td>
                      <td>{o.projet}</td>
                      <td className="mono">
                        {o.signees}/{o.requises}
                      </td>
                      <td>
                        <Statut o={o.statut === "draft" ? { ...o, statut: "expired" } : o} />
                      </td>
                      {brouillons.length || f ? <td className="mono t3">{o.recu ? `reçu ${o.recu.sha256.slice(0, 8)}` : "—"}</td> : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <Vide icone="list" titre="Aucun ordre" texte={f ? "Rien dans cette catégorie pour l'instant." : "Les ordres signés apparaîtront ici avec le reçu de l'agent."} />
          )}
        </Panneau>
      ) : null}
      {f ? (
        <p className="t4 k-retour-filtre">
          <Link href="/a-signer">Revenir aux ordres en attente</Link>
        </p>
      ) : null}
    </>
  );
}

export default function PageASigner() {
  return (
    <Suspense>
      <ASigner />
    </Suspense>
  );
}
