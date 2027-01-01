"use client";
// Domaine et marque (lot E, docs/protocole-central-agent.md §43, décisions D154 à D163). Formule Entreprise.
// Domaine : ajout, enregistrement DNS à poser, vérification (requête DNS réelle par le central), activation
// (passkey), ordres signés qui font accepter le domaine par chaque agent (core.rp.add), arrivée sur le domaine
// (une passkey créée sur lui), retrait. Marque : nom, couleur, logo, avec un aperçu en direct.
// Pièces des réglages existants (pn, tb, bt, mo), sans maquette.

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos, Signe } from "@/components/marque";
import { type MarqueVue, useMarque } from "@/components/MarqueEspace";
import { useSession } from "@/components/session";
import { api, ErreurApi } from "@/lib/api";
import { confirmer } from "@/lib/confirmation";
import { useFlux } from "@/lib/flux";
import { feuilleMarque, teintes } from "@/lib/marque";
import { PasskeyAnnulee } from "@/lib/webauthn";
import "./domaine.css";

type AgentDomaine = { id: string; hote: string; projet: string | null; version: string | null; sait: boolean; connait: boolean; ordre: { id: string; statut: string; expire_le: number } | null };
type DomaineVue = {
  droit: boolean;
  formule: string;
  fige: boolean;
  gestionnaire: boolean;
  principal: string;
  ici: string | null;
  domaine: null | {
    nom: string;
    enregistrement: { type: string; nom: string; valeur: string };
    cible: string;
    origine: string;
    cree_le: number;
    verifie_le: number | null;
    verification: { at: number; ok: boolean; raison: string | null; trouve: string[] } | null;
    actif_le: number | null;
  };
  agents: AgentDomaine[];
  marque: MarqueVue;
  mes_passkeys_ici: number;
};
type Preparation = { ordres: { id: string; agent: string; hote: string }[]; sans_ordre: { agent: string; hote: string; raison: string }[] };

const jour = (t: number) => new Date(t * 1000).toLocaleString("fr-FR", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

function message(e: unknown, defaut: string): string {
  if (e instanceof PasskeyAnnulee) return "Signature annulée sur l'appareil.";
  return e instanceof Error ? e.message : defaut;
}

function Copier({ texte }: { texte: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      type="button"
      className="dm-cp"
      aria-label={`Copier ${texte}`}
      onClick={() => navigator.clipboard?.writeText(texte).then(() => (setOk(true), setTimeout(() => setOk(false), 1500)), () => undefined)}
    >
      <Icone nom={ok ? "check" : "copy"} />
    </button>
  );
}

export default function Domaine() {
  const [v, setV] = useState<DomaineVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState<string | null>(null);
  const [saisie, setSaisie] = useState("");
  const [retrait, setRetrait] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const resilie = !!useSession().moi.resiliation;

  const charger = useCallback(async () => {
    try {
      setV(await api.get<DomaineVue>("/v1/domaine"));
    } catch (e) {
      setErreur(message(e, "État du domaine illisible."));
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("domaine.") || e.type.startsWith("marque.") || e.type.startsWith("ordre.")) charger();
  });

  async function faire(etiquette: string, f: () => Promise<DomaineVue | (DomaineVue & Preparation) | void>, apres?: (r: DomaineVue & Partial<Preparation>) => void) {
    setOccupe(etiquette);
    setErreur(null);
    setInfo(null);
    try {
      const r = await f();
      if (r) {
        setV(r);
        apres?.(r as DomaineVue & Partial<Preparation>);
      }
    } catch (e) {
      setErreur(message(e, "Action impossible."));
    } finally {
      setOccupe(null);
    }
  }

  const resumePreparation = (r: Partial<Preparation>) => {
    const n = r.ordres?.length ?? 0;
    const sans = r.sans_ordre ?? [];
    setInfo(
      (n ? `${n} ordre${n > 1 ? "s" : ""} préparé${n > 1 ? "s" : ""} : relisez et signez-les ci-dessous (deux appareils), chaque agent acceptera alors le domaine. ` : "") +
        (sans.length ? `${sans.length} agent${sans.length > 1 ? "s" : ""} sans ordre : ${sans.map((x) => `${x.hote} (${x.raison})`).join(" ; ")}.` : ""),
    );
  };

  const d = v?.domaine ?? null;
  const ici = v?.ici ?? null;
  const peutEcrire = !!v?.gestionnaire && !resilie;
  const etat = !d ? null : d.actif_le ? "actif" : d.verifie_le ? "verifie" : "attente";

  async function arriver() {
    if (!d) return;
    setOccupe("arrivee");
    setErreur(null);
    try {
      const conf = await confirmer("domaine.arrivee", d.nom);
      const r = await api.post<{ url: string }>("/v1/domaine/arrivee", { confirmation: conf });
      window.location.assign(r.url);
    } catch (e) {
      setErreur(message(e, "Passage impossible."));
      setOccupe(null);
    }
  }

  return (
    <>
      <div className="tt">
        <div>
          <h1>Domaine et marque</h1>
          <p>Votre adresse et votre marque dans la console · formule Entreprise · les garanties de signature ne changent pas</p>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}
      {info ? (
        <p className="k-ok" role="status" data-info>
          {info}
        </p>
      ) : null}

      {v && !v.droit && !v.fige ? (
        <section className="pn dm-avis" data-hors-formule>
          <div className="pn-c">
            <p className="gc-p">
              Le domaine et la marque personnalisés font partie de la formule Entreprise (formule actuelle : {v.formule}).{" "}
              <Link href="/formule">Voir la formule</Link>
            </p>
          </div>
        </section>
      ) : null}
      {v?.fige ? (
        <section className="pn dm-avis" data-fige>
          <div className="pn-c">
            <p className="gc-p">
              <Icone nom="lock" /> La formule {v.formule} ne comprend plus le domaine et la marque : ils restent en place, <b>figés</b>. La connexion, la
              signature et les ordres continuent comme avant ; vous pouvez les retirer, pas les changer. <Link href="/formule">Voir la formule</Link>
            </p>
          </div>
        </section>
      ) : null}

      {v ? (
        <div className="dm-g">
          <section className="pn" data-domaine={d?.nom ?? ""} data-etat={etat ?? "aucun"}>
            <header className="pn-t">
              <Icone nom="globe" />
              <b>Domaine</b>
              <span className="pn-d">{d ? d.nom : "aucun"}</span>
            </header>
            {!d ? (
              <div className="pn-c">
                <p className="gc-p">
                  La console de l&apos;espace, sur une adresse de votre organisation (par exemple <span className="mono">ops.exemple.com</span>). La console
                  principale reste ouverte : vos passkeys, l&apos;app mobile et vos agents continuent de fonctionner pendant et après la bascule.
                </p>
                {v.droit && peutEcrire ? (
                  <form
                    className="dm-f"
                    onSubmit={(e) => {
                      e.preventDefault();
                      faire("ajout", () => api.post<DomaineVue>("/v1/domaine", { nom: saisie }));
                    }}
                  >
                    <div className="in-f mono">
                      <input className="k-in" id="dm-nom" aria-label="Domaine" value={saisie} onChange={(e) => setSaisie(e.target.value.trim().toLowerCase())}
                        placeholder="ops.exemple.com" autoComplete="off" spellCheck={false} />
                    </div>
                    <button type="submit" className="bt bleu" disabled={!saisie || !!occupe}>
                      <Icone nom="plus" />
                      Ajouter
                    </button>
                  </form>
                ) : null}
              </div>
            ) : (
              <>
                <div className="pn-c">
                  <div className="gc-kv">
                    <span>État</span>
                    <b className={`et et-${etat === "actif" ? "ok" : etat === "verifie" ? "ok" : "alerte"}`} data-etat-domaine={etat}>
                      <i className={`d ${etat === "attente" ? "alerte" : "ok"}`} />
                      {etat === "actif" ? `actif depuis le ${jour(d.actif_le!)}` : etat === "verifie" ? `vérifié le ${jour(d.verifie_le!)} · à activer` : "en attente de vérification"}
                    </b>
                  </div>
                  {ici ? (
                    <p className="gc-p fo-p" data-ici>
                      Vous êtes sur <b className="mono">{ici}</b>. L&apos;activation, le retrait et l&apos;arrivée d&apos;un appareil se font depuis la console principale (
                      <span className="mono">{v.principal}</span>).
                    </p>
                  ) : null}
                </div>

                <div className="pn-c">
                  <div className="lb">1. Chez votre fournisseur DNS</div>
                  <div className="dm-tw">
                  <table className="tb dm-dns">
                    <thead>
                      <tr>
                        <th>Type</th>
                        <th>Nom</th>
                        <th>Valeur</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr data-txt>
                        <td className="mono">TXT</td>
                        <td className="mono">
                          {d.enregistrement.nom} <Copier texte={d.enregistrement.nom} />
                        </td>
                        <td className="mono dm-v">
                          {d.enregistrement.valeur} <Copier texte={d.enregistrement.valeur} />
                        </td>
                      </tr>
                      <tr>
                        <td className="mono">CNAME</td>
                        <td className="mono">{d.nom}</td>
                        <td className="mono">
                          {d.cible} <Copier texte={d.cible} />
                        </td>
                      </tr>
                    </tbody>
                  </table>
                  </div>
                  <p className="gc-p fo-p">
                    Le TXT prouve que le domaine est à vous ; le CNAME y amène la console. Le certificat HTTPS de <span className="mono">{d.nom}</span> est posé
                    par l&apos;exploitant de votre serveur central : écrivez à <span className="mono">entreprise@kantama.app</span> une fois le CNAME en place.
                  </p>
                  {d.verification ? (
                    <p className={`gc-p fo-p ${d.verification.ok ? "" : "ambre"}`} data-verification={d.verification.ok ? "ok" : "echec"}>
                      Dernière vérification le {jour(d.verification.at)} :{" "}
                      {d.verification.ok ? "enregistrement trouvé." : `${d.verification.raison ?? "échec"}. La propagation DNS peut prendre quelques minutes.`}
                    </p>
                  ) : null}
                  {peutEcrire && !ici ? (
                    <div className="gc-bts">
                      <span>
                        {!d.verifie_le || etat === "verifie" ? (
                          <button type="button" className={etat === "attente" ? "bt bleu" : "bt sec"} disabled={!!occupe || (!v.droit && !d.verifie_le)}
                            onClick={() => faire("verification", () => api.post<DomaineVue>("/v1/domaine/verification"))} data-verifier>
                            <Icone nom="refresh-cw" />
                            {occupe === "verification" ? "Requête DNS…" : "Vérifier maintenant"}
                          </button>
                        ) : null}
                        {etat === "verifie" && v.droit ? (
                          <button type="button" className="bt bleu" disabled={!!occupe} data-activer
                            onClick={() =>
                              faire(
                                "activation",
                                async () => api.post<DomaineVue & Preparation>("/v1/domaine/activation", { confirmation: await confirmer("domaine.activation", d.nom) }),
                                resumePreparation,
                              )
                            }>
                            <Enclos part={1} taille={14} etat="vous" />
                            Activer avec ma passkey
                          </button>
                        ) : null}
                      </span>
                    </div>
                  ) : null}
                </div>

                {etat === "actif" ? (
                  <>
                    <div className="pn-c">
                      <div className="lb">2. Vos agents acceptent le domaine</div>
                      <p className="gc-p">
                        Un agent ne change ce qu&apos;il accepte que par un ordre signé : <span className="mono">core.rp.add</span>, deux appareils, relu ici. Le
                        serveur central ne peut pas le faire seul. Tant qu&apos;un agent ne l&apos;a pas exécuté, signez ses ordres depuis la console principale.
                      </p>
                      {v.agents.length ? (
                        <div className="dm-tw">
                        <table className="tb fo-t" data-agents-domaine>
                          <thead>
                            <tr>
                              <th>Agent</th>
                              <th>{d.nom}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {v.agents.map((a) => (
                              <tr key={a.id} data-agent={a.id} data-connait={a.connait ? "oui" : "non"}>
                                <td>
                                  <b>{a.hote}</b>
                                  {a.projet ? <span className="t3"> · {a.projet}</span> : null}
                                </td>
                                <td>
                                  {a.connait ? (
                                    <span className="et et-ok">
                                      <i className="d ok" />
                                      accepte le domaine
                                    </span>
                                  ) : !a.sait ? (
                                    <span className="et et-alerte">
                                      <i className="d alerte" />
                                      agent à mettre à jour
                                    </span>
                                  ) : a.ordre ? (
                                    <Link href={`/domaine?ordre=${encodeURIComponent(a.ordre.id)}`} className="dm-sg" data-signer-rp={a.ordre.id}>
                                      <Enclos part={0.77} taille={13} />
                                      {a.ordre.statut === "draft" ? "Relire et signer" : "transmis à l'agent"}
                                    </Link>
                                  ) : (
                                    <span className="et et-alerte">
                                      <i className="d alerte" />
                                      ordre à préparer
                                    </span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                        </div>
                      ) : (
                        <p className="gc-p">Aucun agent approuvé pour l&apos;instant : un agent enrôlé plus tard recevra son ordre d&apos;ici.</p>
                      )}
                      {peutEcrire && v.agents.some((a) => a.sait && !a.connait && !a.ordre) ? (
                        <div className="gc-bts">
                          <span>
                            <button type="button" className="bt sec" disabled={!!occupe} data-diffuser
                              onClick={() => faire("diffusion", async () => ({ ...v, ...(await api.post<Preparation>("/v1/domaine/diffusion")) }) as DomaineVue & Preparation, resumePreparation)}>
                              <Icone nom="send" />
                              Préparer les ordres
                            </button>
                          </span>
                        </div>
                      ) : null}
                    </div>
                    <div className="pn-c">
                      <div className="lb">3. Vos appareils sur {d.nom}</div>
                      <p className="gc-p">
                        Une passkey est liée à son domaine : sur <span className="mono">{d.nom}</span>, chaque appareil crée la sienne (vos passkeys actuelles restent
                        valables ici, sur la console principale et dans l&apos;app mobile). {v.mes_passkeys_ici ? `Vous en avez ${v.mes_passkeys_ici} sur ce domaine.` : ""}
                      </p>
                      {!ici ? (
                        <div className="gc-bts">
                          <span>
                            <button type="button" className="bt bleu" disabled={!!occupe} onClick={arriver} data-arriver>
                              <Enclos part={1} taille={14} etat="vous" />
                              {occupe === "arrivee" ? "En attente de votre passkey…" : `Ouvrir la console sur ${d.nom}`}
                            </button>
                          </span>
                        </div>
                      ) : null}
                    </div>
                  </>
                ) : null}

                {peutEcrire && !ici ? (
                  <div className="pn-c dm-zr">
                    <button type="button" className="bt disc" disabled={!!occupe} onClick={() => (setRetrait(true), setConfirmation(""))} data-retirer>
                      <Icone nom="trash-2" />
                      Retirer le domaine
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </section>

          <PanneauMarque v={v} peutEcrire={peutEcrire} onVue={setV} />
        </div>
      ) : null}

      {retrait && d ? (
        <>
          <div className="vl" onClick={() => !occupe && setRetrait(false)} />
          <div className="mo" style={{ width: 520 }} role="dialog" aria-modal="true" aria-labelledby="dm-retrait-t">
            <div className="mo-h">
              <b id="dm-retrait-t">Retirer {d.nom} ?</b>
              <button type="button" className="dt-x" aria-label="Fermer" disabled={!!occupe} onClick={() => setRetrait(false)}>
                <Icone nom="x" />
              </button>
            </div>
            <div className="mo-c">
              <p className="gc-p">
                La console n&apos;y sera plus servie, les sessions ouvertes dessus sont fermées et les passkeys créées sur ce domaine ne servent plus. Chaque agent
                qui l&apos;accepte reçoit un ordre <span className="mono">core.rp.remove</span> à signer. La console principale ne change pas.
              </p>
              <div className="ch">
                <label htmlFor="dm-retrait-nom">
                  Tapez <span className="mono">{d.nom}</span> pour confirmer
                </label>
                <div className="in-f mono">
                  <input id="dm-retrait-nom" className="k-in" value={confirmation} onChange={(e) => setConfirmation(e.target.value)} autoComplete="off" spellCheck={false} />
                </div>
              </div>
            </div>
            <div className="mo-f">
              <button type="button" className="bt sec" disabled={!!occupe} onClick={() => setRetrait(false)}>
                Annuler
              </button>
              <button type="button" className="bt danger" disabled={confirmation.trim().toLowerCase() !== d.nom || !!occupe}
                onClick={() =>
                  faire(
                    "retrait",
                    async () => {
                      const conf = await confirmer("domaine.retrait", d.nom);
                      return api.delete<DomaineVue & Preparation>("/v1/domaine", { confirmation: conf });
                    },
                    (r) => (setRetrait(false), resumePreparation(r)),
                  )
                }>
                <Enclos part={1} taille={14} etat="vous" />
                Signer et retirer
              </button>
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}

/** Marque : nom, couleur, logo, et un aperçu en direct de la barre de la console. */
function PanneauMarque({ v, peutEcrire, onVue }: { v: DomaineVue; peutEcrire: boolean; onVue: (v: DomaineVue) => void }) {
  const { recharger } = useMarque();
  const [nom, setNom] = useState(v.marque.nom ?? "");
  const [couleur, setCouleur] = useState(v.marque.couleur ?? "");
  const [apercuLogo, setApercuLogo] = useState<string | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [retires, setRetires] = useState<string[] | null>(null);
  const [occupe, setOccupe] = useState(false);
  const fichier = useRef<HTMLInputElement>(null);
  const ecrire = peutEcrire && v.droit;
  const t = useMemo(() => (couleur ? teintes(couleur) : null), [couleur]);
  const couleurOk = !couleur || !!t;
  // Aperçu : la même feuille que MarqueProvider, limitée au cadre de l'aperçu.
  const css = feuilleMarque(couleur).replaceAll(":root.clair", "@@").replaceAll(":root", ".dm-ap").replaceAll("@@", ":root.clair .dm-ap");

  useEffect(() => {
    setNom(v.marque.nom ?? "");
    setCouleur(v.marque.couleur ?? "");
  }, [v.marque.nom, v.marque.couleur]);

  async function envoyer(f: () => Promise<DomaineVue>) {
    setOccupe(true);
    setErreur(null);
    try {
      const r = await f();
      onVue(r);
      recharger();
    } catch (e) {
      setErreur(e instanceof ErreurApi || e instanceof Error ? e.message : "Enregistrement impossible.");
    } finally {
      setOccupe(false);
    }
  }

  async function deposer(f: File) {
    setRetires(null);
    setApercuLogo(null);
    await envoyer(async () => {
      const r = await fetch("/v1/marque/logo", { method: "PUT", credentials: "same-origin", headers: { "Content-Type": f.type || "application/octet-stream" }, body: f });
      const corps = (await r.json().catch(() => null)) as (DomaineVue & { retires?: string[]; detail?: { message?: string } | string }) | null;
      if (!r.ok) {
        const dt = corps?.detail;
        throw new Error(typeof dt === "string" ? dt : dt?.message ?? `Logo refusé (${r.status}).`);
      }
      setRetires(corps?.retires ?? []);
      return corps as DomaineVue;
    });
    if (fichier.current) fichier.current.value = "";
  }

  const logo = apercuLogo ?? v.marque.logo;
  return (
    <section className="pn" data-panneau-marque>
      <header className="pn-t">
        <Icone nom="sparkles" />
        <b>Marque</b>
        <span className="pn-d">{v.marque.nom || v.marque.couleur || v.marque.logo ? "personnalisée" : "Kantama"}</span>
      </header>
      <div className="pn-c">
        <div className="lb">Aperçu</div>
        {css ? <style dangerouslySetInnerHTML={{ __html: css }} /> : null}
        <div className="dm-ap" data-apercu>
          <div className="dm-ap-h">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {logo ? <img className="k-logo" src={logo} alt="" /> : <Signe />}
            <b>{nom || "kantama"}</b>
          </div>
          <div className="dm-ap-c">
            <span className="dm-ap-l">Vue d&apos;ensemble</span>
            <span className="bt bleu" aria-hidden="true">
              <Enclos part={1} taille={14} etat="vous" />
              Signer
            </span>
            <span className="dm-ap-k bleu-t">3 ordres à signer</span>
          </div>
          <span className="k-propulse">propulsé par Kantama</span>
        </div>
      </div>
      <div className="pn-c">
        <div className="ch">
          <label htmlFor="dm-mq-nom">Nom affiché</label>
          <div className="in-f">
            <input id="dm-mq-nom" className="k-in" value={nom} maxLength={40} disabled={!ecrire} onChange={(e) => setNom(e.target.value)} placeholder="kantama" />
          </div>
        </div>
        <div className="ch">
          <label htmlFor="dm-mq-couleur">Couleur d&apos;accent</label>
          <div className="dm-co">
            <input type="color" aria-label="Choisir la couleur" value={couleur || "#7B8EFF"} disabled={!ecrire} onChange={(e) => setCouleur(e.target.value.toUpperCase())} />
            <div className="in-f mono">
              <input id="dm-mq-couleur" className="k-in" value={couleur} disabled={!ecrire} onChange={(e) => setCouleur(e.target.value.trim())} placeholder="#7B8EFF" />
            </div>
          </div>
          {!couleurOk ? (
            <p className="gc-p ambre" data-couleur-illisible>
              Cette couleur se lit mal sur le fond de la console : choisissez une teinte plus claire (contraste 4,5 au moins).
            </p>
          ) : null}
        </div>
        <div className="ch">
          <span className="lb">Logo</span>
          <p className="gc-p">PNG ou SVG, 100 Kio au plus. Un SVG est assaini : tout ce qui n&apos;est pas du dessin (script, lien, image externe) est retiré.</p>
          <input ref={fichier} type="file" accept="image/png,image/svg+xml" disabled={!ecrire || occupe} aria-label="Choisir un logo" data-logo
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) deposer(f);
            }} />
          {retires && retires.length ? (
            <p className="gc-p ambre" data-retires>
              Logo assaini : retiré {retires.join(", ")}.
            </p>
          ) : retires ? (
            <p className="gc-p">Logo enregistré.</p>
          ) : null}
        </div>
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur}
          </p>
        ) : null}
        {peutEcrire ? (
          <div className="gc-bts">
            <span>
              {v.droit ? (
                <button type="button" className="bt bleu" disabled={occupe || !couleurOk} data-enregistrer-marque
                  onClick={() => envoyer(() => api.put<DomaineVue>("/v1/marque", { nom, couleur }))}>
                  <Icone nom="check" />
                  Enregistrer
                </button>
              ) : null}
              {v.marque.logo ? (
                <button type="button" className="bt sec" disabled={occupe} onClick={() => envoyer(() => api.delete<DomaineVue>("/v1/marque/logo"))}>
                  Retirer le logo
                </button>
              ) : null}
              {v.marque.nom || v.marque.couleur || v.marque.logo ? (
                <button type="button" className="bt disc" disabled={occupe} onClick={() => envoyer(() => api.delete<DomaineVue>("/v1/marque"))}>
                  Revenir à la marque Kantama
                </button>
              ) : null}
            </span>
          </div>
        ) : null}
        <p className="gc-p fo-p t3">« propulsé par Kantama » reste affiché, discrètement, sous la navigation : c&apos;est Kantama qui relaie vos signatures.</p>
      </div>
    </section>
  );
}
