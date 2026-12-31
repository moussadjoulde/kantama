"use client";
// Cycle de vie (lot D) : résilier l'espace, la lecture seule de 30 jours, la réouverture.
//
// La garantie « les agents cessent d'accepter des ordres dès la résiliation » tient CHEZ L'AGENT : chacun reçoit un
// ordre signé core.space.close. La console le fait signer AVANT de résilier (le central le retient jusqu'à la
// résiliation), puis demande la confirmation forte (passkey) de la résiliation elle-même. Un agent qui ne connaît pas
// cet ordre (version antérieure) est signalé, jamais passé sous silence.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos } from "@/components/marque";
import { useSession } from "@/components/session";
import { api, ErreurApi, type AgentFermeture, type EspaceVue, type OrdreVue } from "@/lib/api";
import { confirmer } from "@/lib/confirmation";
import { useFlux } from "@/lib/flux";
import { defiConforme } from "@/lib/ordre";
import { PasskeyAnnulee, signerDefi } from "@/lib/webauthn";

const jour = (t: number) => new Date(t * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long", year: "numeric" });

/** Où en est la fermeture d'un agent, en mots. */
function etatFermeture(a: AgentFermeture, resilie: boolean): { texte: string; ton: "ok" | "alerte" | "panne" | "n" } {
  if (!a.sait_fermer) return { texte: "agent à mettre à jour : il ne connaît pas la fermeture", ton: "panne" };
  if (a.ferme) return { texte: "fermé : refuse tout ordre", ton: resilie ? "ok" : "alerte" };
  const f = a.fermeture;
  if (!resilie) return { texte: f?.statut === "retenu" ? "fermeture signée, retenue" : "fermeture à signer", ton: "n" };
  if (!f) return { texte: "fermeture à signer", ton: "alerte" };
  switch (f.statut) {
    case "waiting":
      return { texte: "hors ligne : fermeture remise à sa reconnexion", ton: "alerte" };
    case "sent":
      return { texte: "fermeture transmise", ton: "alerte" };
    case "accepted":
    case "succeeded":
      return { texte: "fermé : refuse tout ordre", ton: "ok" };
    case "refused":
      return { texte: `fermeture refusée : ${f.raison ?? "voir le reçu"}`, ton: "panne" };
    default:
      return { texte: `fermeture ${f.statut === "expired" ? "expirée" : "à signer de nouveau"}`, ton: "panne" };
  }
}

export function ZoneResiliation({ onChange }: { onChange?: () => void }) {
  const { moi, rafraichir } = useSession();
  const routeur = useRouter();
  const [e, setE] = useState<EspaceVue | null>(null);
  const [ouvert, setOuvert] = useState(false);
  const [saisie, setSaisie] = useState("");
  const [etape, setEtape] = useState<string | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);

  const charger = useCallback(async () => {
    try {
      setE(await api.get<EspaceVue>("/v1/espace"));
    } catch (x) {
      setErreur(x instanceof Error ? x.message : "État de l'espace illisible.");
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((ev) => {
    if (ev.type.startsWith("espace.") || ev.type === "ordre.recu_agent" || ev.type === "ordre.transmis" || ev.type.startsWith("agent.")) charger();
  });

  /** Prépare (ou reprend) la fermeture de chaque agent et signe celles qui attendent une signature. */
  async function signerFermetures(): Promise<number> {
    const p = await api.post<{ ordres: OrdreVue[]; anciens: { id: string }[]; rp_id: string }>("/v1/espace/resiliation/preparation");
    const a_signer = p.ordres.filter((o) => o.statut === "draft");
    let n = 0;
    for (const o of a_signer) {
      setEtape(`Fermeture ${n + 1} sur ${a_signer.length} : votre passkey signe core.space.close pour l'agent…`);
      const defi = o.octets ? await defiConforme(o.octets, o.defi) : null;
      if (!defi) throw new Error("Le défi proposé ne correspond pas aux octets de l'ordre : rien n'a été signé.");
      const credential = await signerDefi(defi, p.rp_id);
      await api.post(`/v1/ordres/${encodeURIComponent(o.id)}/approbations`, { credential });
      n++;
    }
    return n;
  }

  async function resilier() {
    if (!e) return;
    setErreur(null);
    try {
      await signerFermetures();
      setEtape("Confirmez la résiliation avec votre passkey…");
      const confirmation = await confirmer("espace.resiliation", e.id);
      setE(await api.post<EspaceVue>("/v1/espace/resiliation", { nom: saisie, confirmation }));
      setOuvert(false);
      await rafraichir();
      onChange?.();
    } catch (x) {
      setErreur(x instanceof PasskeyAnnulee ? "Annulé : l'espace n'est pas résilié." : x instanceof Error ? x.message : "Résiliation impossible.");
      charger();
    } finally {
      setEtape(null);
    }
  }

  async function refermer() {
    setErreur(null);
    try {
      await signerFermetures();
      await charger();
    } catch (x) {
      setErreur(x instanceof PasskeyAnnulee ? "Signature annulée." : x instanceof Error ? x.message : "Fermeture impossible.");
    } finally {
      setEtape(null);
    }
  }

  async function rouvrir() {
    if (!e) return;
    setErreur(null);
    try {
      setEtape("Confirmez la réouverture avec votre passkey…");
      const confirmation = await confirmer("espace.reouverture", e.id);
      setE(await api.post<EspaceVue>("/v1/espace/reouverture", { confirmation }));
      await rafraichir();
      onChange?.();
    } catch (x) {
      setErreur(x instanceof PasskeyAnnulee ? "Annulé : l'espace reste résilié." : x instanceof Error ? x.message : "Réouverture impossible.");
    } finally {
      setEtape(null);
    }
  }

  /** Un agent fermé ne se rouvre que par un ordre signé core.space.reopen : il est préparé, puis relu et signé. */
  async function rouvrirAgent(a: AgentFermeture) {
    setErreur(null);
    try {
      const o = await api.post<OrdreVue>("/v1/ordres/preparation", { projet: a.projet, env: a.env, action: "core.space.reopen", params: {} });
      routeur.push(`/formule?ordre=${encodeURIComponent(o.id)}`, { scroll: false });
    } catch (x) {
      setErreur(x instanceof ErreurApi || x instanceof Error ? x.message : "Préparation impossible.");
    }
  }

  if (!e) return erreur ? <p className="k-err">{erreur}</p> : null;
  const resilie = e.resilie_le !== null;
  const exact = saisie === e.slug;
  const fermes = e.agents.filter((a) => a.ferme);
  const anciens = e.agents.filter((a) => !a.sait_fermer);
  const aRefermer = resilie && e.agents.some((a) => a.sait_fermer && !a.ferme && (!a.fermeture || ["refused", "expired", "abandoned"].includes(a.fermeture.statut)));

  return (
    <>
      {resilie ? (
        <section className="pn gb-zone fo-resil" id="resiliation" data-resilie>
          <header className="pn-t">
            <Icone nom="lock" />
            <b>Espace résilié</b>
            <span className="pn-d">le {jour(e.resilie_le!)}</span>
          </header>
          <div className="pn-c">
            <p className="gc-p">
              Lecture seule jusqu&apos;au <b>{jour(e.lecture_jusqua!)}</b> : consultez et exportez l&apos;Activité (page <Link href="/activite">Activité</Link>, « Exporter »).
              Ensuite, les données de l&apos;espace seront supprimées, sauf les factures. L&apos;abonnement est arrêté.
            </p>
            <Agents agents={e.agents} resilie />
            <div className="gc-bts">
              <span>
                {e.gestionnaire && aRefermer ? (
                  <button type="button" className="bt danger" disabled={!!etape} onClick={refermer}>
                    <Icone nom="lock" />
                    Signer de nouveau les fermetures
                  </button>
                ) : null}
                {e.gestionnaire ? (
                  <button type="button" className="bt sec" disabled={!!etape} onClick={rouvrir}>
                    <Icone nom="door-open" />
                    Rouvrir l&apos;espace
                  </button>
                ) : null}
              </span>
            </div>
            {e.gestionnaire ? (
              <p className="gc-p fo-p">Rouvert, l&apos;espace revient en Solo ; chaque agent déjà fermé se rouvre ensuite par un ordre signé.</p>
            ) : (
              <p className="gc-p fo-p">Seuls le propriétaire et les membres qui signent dans tous les environnements peuvent rouvrir l&apos;espace.</p>
            )}
          </div>
        </section>
      ) : (
        <section className="pn gb-zone" id="resiliation">
          <header className="pn-t">
            <b>Zone dangereuse</b>
          </header>
          <div className="pn-c">
            {fermes.length ? (
              <div className="gb-zr" data-agents-fermes>
                <div>
                  <b>
                    {fermes.length} agent{fermes.length > 1 ? "s" : ""} encore fermé{fermes.length > 1 ? "s" : ""}
                  </b>
                  <span>Depuis la résiliation, {fermes.length > 1 ? "ils refusent" : "il refuse"} tout ordre. Un ordre signé les rouvre.</span>
                </div>
                <span>
                  {fermes.map((a) => (
                    <button key={a.id} type="button" className="bt sec" onClick={() => rouvrirAgent(a)} disabled={!a.projet}>
                      <Icone nom="door-open" />
                      Rouvrir {a.hote}
                    </button>
                  ))}
                </span>
              </div>
            ) : null}
            <div className="gb-zr">
              <div>
                <b>Résilier l&apos;espace</b>
                <span>
                  Les agents refusent aussitôt tout ordre. {e.lecture_seule_j} jours de lecture seule pour exporter l&apos;Activité, puis tout est supprimé, sauf les
                  factures. L&apos;abonnement s&apos;arrête sans remboursement.
                </span>
              </div>
              <button type="button" className="bt danger" disabled={!e.gestionnaire} onClick={() => (setSaisie(""), setErreur(null), setOuvert(true))}>
                <Icone nom="trash-2" />
                Résilier l&apos;espace
              </button>
            </div>
            {!e.gestionnaire ? <p className="gc-p fo-p">Réservé au propriétaire et aux membres qui signent dans tous les environnements.</p> : null}
          </div>
        </section>
      )}
      {erreur && !ouvert ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {etape && !ouvert ? (
        <p className="gc-p k-pouls" role="status">
          {etape}
        </p>
      ) : null}

      {ouvert ? (
        <>
          <div className="vl" onClick={() => !etape && setOuvert(false)} />
          <div className="mo" style={{ width: 560 }} role="dialog" aria-modal="true" aria-labelledby="fo-resil-t">
            <div className="mo-h">
              <span className="gb-mi">
                <Icone nom="alert-triangle" />
              </span>
              <b id="fo-resil-t">Résilier {moi.espace.nom} ?</b>
              <button type="button" className="dt-x" aria-label="Fermer" disabled={!!etape} onClick={() => setOuvert(false)}>
                <Icone nom="x" />
              </button>
            </div>
            <div className="mo-c">
              <ul className="gb-ul gb-ul-s">
                <li>
                  <b>Les agents refusent aussitôt tout ordre</b>
                  <span>chacun reçoit une fermeture signée par votre passkey ; un agent hors ligne la reçoit à sa reconnexion</span>
                </li>
                <li>
                  <b>{e.lecture_seule_j} jours de lecture seule</b>
                  <span>consultation et export de l&apos;Activité ; l&apos;espace peut être rouvert pendant ce délai</span>
                </li>
                <li>
                  <b>Puis suppression définitive</b>
                  <span>Activité, projets, agents, membres, passkeys ; seules les factures sont gardées</span>
                </li>
                <li>
                  <b>L&apos;abonnement s&apos;arrête aujourd&apos;hui</b>
                  <span>sans remboursement de la période en cours ; vos services et vos sauvegardes ne sont pas touchés</span>
                </li>
              </ul>
              <Agents agents={e.agents} resilie={false} />
              {anciens.length ? (
                <p className="gc-p fo-p rouge" data-anciens>
                  {anciens.length > 1 ? `${anciens.length} agents ne connaissent pas` : "Un agent ne connaît pas"} la fermeture (version antérieure) : il
                  accepterait encore des ordres signés. Mettez-le à jour, ou arrêtez-le sur son serveur.
                </p>
              ) : null}
              <div className="ch">
                <label htmlFor="fo-resil-nom">
                  Tapez <span className="mono">{e.slug}</span> pour confirmer
                </label>
                <div className={`in-f mono${exact ? " gb-ok" : ""}`}>
                  <input id="fo-resil-nom" className="k-in" value={saisie} onChange={(x) => setSaisie(x.target.value)} autoComplete="off" spellCheck={false} autoFocus />
                  {exact ? (
                    <span className="gb-okc">
                      <Icone nom="check" />
                      adresse exacte
                    </span>
                  ) : null}
                </div>
              </div>
              <p className="gb-nt">
                <Enclos part={1} taille={14} etat="vous" />
                <span>
                  {e.agents.some((a) => a.sait_fermer)
                    ? "Votre passkey signera d'abord la fermeture de chaque agent, puis confirmera la résiliation."
                    : "Votre passkey confirmera la résiliation."}
                </span>
              </p>
              {etape ? (
                <p className="gc-p k-pouls" role="status">
                  {etape}
                </p>
              ) : null}
              {erreur ? (
                <p className="k-err" role="alert">
                  <Icone nom="alert-triangle" />
                  {erreur}
                </p>
              ) : null}
            </div>
            <div className="mo-f">
              <button type="button" className="bt sec" disabled={!!etape} onClick={() => setOuvert(false)}>
                Annuler
              </button>
              <button type="button" className="bt danger" disabled={!exact || !!etape} onClick={resilier}>
                <Enclos part={1} taille={14} etat="vous" />
                Signer et résilier
              </button>
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}

function Agents({ agents, resilie }: { agents: AgentFermeture[]; resilie: boolean }) {
  if (!agents.length) return <p className="gc-p fo-p">Aucun agent approuvé : rien à fermer sur vos serveurs.</p>;
  return (
    <table className="tb fo-t" data-agents>
      <thead>
        <tr>
          <th>Agent</th>
          <th>Fermeture</th>
        </tr>
      </thead>
      <tbody>
        {agents.map((a) => {
          const x = etatFermeture(a, resilie);
          return (
            <tr key={a.id} data-agent={a.id} data-etat={x.ton}>
              <td>
                <b>{a.hote}</b> <span className="t4 mono">{a.empreinte.slice(0, 4)}…{a.empreinte.slice(-4)}</span>
                {a.projet ? <span className="t3"> · {a.projet}</span> : null}
              </td>
              <td>
                <span className={`et et-${x.ton === "n" ? "ok" : x.ton}`}>
                  <i className={`d ${x.ton === "n" ? "n" : x.ton}`} />
                  {x.texte}
                </span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
