"use client";
// Membres de l'espace (équipe, lot B). Pas de maquette : les pièces des réglages existants (panneaux, tableaux,
// fenêtres), comme l'écran Formule.
//
// Inviter = un code à usage unique, montré une fois, à transmettre soi-même (aucun e-mail n'est envoyé) ; la
// personne crée SA passkey, puis attend qu'un gestionnaire compare avec elle un code à 6 chiffres et approuve
// avec sa passkey. Les rôles (lecteur, préparateur, signataire) se règlent par environnement ; le central les
// applique tout de suite, chaque agent seulement après l'ordre signé que la console prépare (core.member.set) :
// c'est l'agent qui refuse la signature d'un membre qu'il n'autorise pas.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Pastille, Titre } from "@/components/planche";
import { api, type InvitationVue, type MembresVue, type MembreVue, type OrdresPrepares, type RoleMembre } from "@/lib/api";
import { confirmer } from "@/lib/confirmation";
import { useFlux, useInventaire } from "@/lib/flux";
import { estProduction } from "@/lib/ordre";
import { PasskeyAnnulee } from "@/lib/webauthn";
import "../formule/formule.css";
import "./membres.css";

const ROLES: { id: RoleMembre; nom: string; dit: string }[] = [
  { id: "lecteur", nom: "Lecteur", dit: "voit les projets, l'Activité et les ordres" },
  { id: "preparateur", nom: "Préparateur", dit: "prépare des ordres, que d'autres signent" },
  { id: "signataire", nom: "Signataire", dit: "prépare et signe avec ses passkeys" },
];
const NOM_ROLE: Record<RoleMembre, string> = { lecteur: "lecteur", preparateur: "préparateur", signataire: "signataire" };

const jour = (t: number) => new Date(t * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

type Fenetre = { genre: "inviter" } | { genre: "code"; inv: InvitationVue } | { genre: "retirer"; m: MembreVue } | null;

export default function Membres() {
  const [v, setV] = useState<MembresVue | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [fenetre, setFenetre] = useState<Fenetre>(null);
  const [occupe, setOccupe] = useState<string | null>(null);
  const [prepares, setPrepares] = useState<{ titre: string; r: OrdresPrepares } | null>(null);
  const [nomInvite, setNomInvite] = useState("");
  const [rolesInvite, setRolesInvite] = useState<Record<string, RoleMembre>>({});
  const [copie, setCopie] = useState(false);

  const charger = useCallback(async () => {
    try {
      setV(await api.get<MembresVue>("/v1/membres"));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Membres illisibles.");
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);
  useFlux((e) => {
    if (e.type.startsWith("membre.") || e.type.startsWith("formule.") || e.type.startsWith("passkey.") || e.type.startsWith("projet.")) charger();
  });
  // Ce que chaque agent sait des membres vient de son inventaire (liste de confiance annoncée) : relu à chaque envoi.
  useInventaire(() => charger());

  async function faire<T>(cle: string, f: () => Promise<T>): Promise<T | null> {
    setOccupe(cle);
    setErreur(null);
    try {
      return await f();
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Confirmation annulée sur l'appareil : rien n'a changé." : e instanceof Error ? e.message : "Action impossible.");
      return null;
    } finally {
      setOccupe(null);
    }
  }

  async function inviter() {
    const inv = await faire("inviter", () => api.post<InvitationVue>("/v1/membres/invitations", { nom: nomInvite || null, roles: rolesInvite }));
    if (inv) {
      setFenetre({ genre: "code", inv });
      setNomInvite("");
      setRolesInvite({});
      charger();
    }
  }

  async function approuver(m: MembreVue) {
    const r = await faire(`approuver-${m.id}`, async () => {
      const confirmation = await confirmer("membre.approbation", m.id);
      return api.post<OrdresPrepares>(`/v1/membres/${encodeURIComponent(m.id)}/approbation`, { confirmation });
    });
    if (r) {
      setPrepares({ titre: `${m.nom} est approuvé`, r });
      charger();
    }
  }

  /** Lot F : appareil ajouté depuis une session SSO ; le gestionnaire compare le code, puis approuve avec SA passkey. */
  async function approuverAppareil(m: MembreVue, passkey: string) {
    const r = await faire(`appareil-${passkey}`, async () => {
      const confirmation = await confirmer("passkey.approbation", passkey);
      return api.post(`/v1/passkeys/${encodeURIComponent(passkey)}/approbation`, { confirmation });
    });
    if (r) {
      charger();
      // Approuvé au central : chaque agent ne le connaîtra qu'après core.trust.add, préparé ici et signé.
      if (m.agents.some((a) => a.gere)) await diffuser(m);
    }
  }

  async function refuser(m: MembreVue) {
    if (await faire(`refuser-${m.id}`, () => api.post(`/v1/membres/${encodeURIComponent(m.id)}/refus`))) charger();
  }

  async function changerRole(m: MembreVue, env: string, role: RoleMembre) {
    const r = await faire(`role-${m.id}-${env}`, () => api.put<OrdresPrepares & { changes: Record<string, string[]> }>(`/v1/membres/${encodeURIComponent(m.id)}/roles`, { roles: { [env]: role } }));
    if (r) {
      if (r.ordres.length || r.sans_ordre.length) setPrepares({ titre: `Rôle de ${m.nom} en ${env} : ${NOM_ROLE[role]}`, r });
      charger();
    }
  }

  async function diffuser(m: MembreVue) {
    const r = await faire(`diffuser-${m.id}`, () => api.post<OrdresPrepares>(`/v1/membres/${encodeURIComponent(m.id)}/diffusion`));
    if (r) setPrepares({ titre: `Mise à jour des agents pour ${m.nom}`, r });
  }

  /** Lot H : membre désactivé par SCIM ; l'ordre de retrait (core.member.remove) a pu échoir avant d'être signé. */
  async function depart(m: MembreVue) {
    const r = await faire(`depart-${m.id}`, () => api.post<OrdresPrepares>(`/v1/scim/departs/${encodeURIComponent(m.id)}`));
    if (r) setPrepares({ titre: `Retrait de ${m.nom} chez les agents`, r });
  }

  /** D197 (révisée le 2026-11-17) : annuler une désactivation quand SCIM ne tient plus les membres ; il revient en attente. */
  async function reactiver(m: MembreVue) {
    const r = await faire(`reactiver-${m.id}`, async () => {
      const confirmation = await confirmer("membre.reactivation", m.id);
      return api.post(`/v1/membres/${encodeURIComponent(m.id)}/reactivation`, { confirmation });
    });
    if (r) charger();
  }

  async function retirer(m: MembreVue) {
    const r = await faire(`retirer-${m.id}`, async () => {
      const confirmation = await confirmer("membre.retrait", m.id);
      return api.post<OrdresPrepares>(`/v1/membres/${encodeURIComponent(m.id)}/retrait`, { confirmation });
    });
    if (r) {
      setFenetre(null);
      setPrepares({ titre: `${m.nom} est retiré de l'espace`, r });
      charger();
    }
  }

  async function revoquer(inv: InvitationVue) {
    if (await faire(`revoquer-${inv.id}`, () => api.delete(`/v1/membres/invitations/${encodeURIComponent(inv.id)}`))) charger();
  }

  function copier(texte: string) {
    navigator.clipboard?.writeText(texte).then(() => {
      setCopie(true);
      setTimeout(() => setCopie(false), 2000);
    }, () => undefined);
  }

  const gestion = !!v?.moi.gestionnaire;
  const rolesModifiables = gestion && !!v?.formule.roles_par_environnement;
  const enAttente = v?.membres.filter((m) => m.etat === "en_attente") ?? [];

  return (
    <>
      <Titre
        h1="Membres"
        sous="Qui voit, prépare et signe, environnement par environnement · les agents appliquent ces rôles eux-mêmes"
        droite={
          gestion ? (
            v?.formule.invitation_possible ? (
              <button type="button" className="bt bleu" onClick={() => setFenetre({ genre: "inviter" })} data-inviter>
                <Icone nom="plus" />
                Inviter un membre
              </button>
            ) : (
              <Link className="bt sec" href="/formule" data-inviter-formule>
                <Icone nom="credit-card" />
                Inviter : voir la formule
              </Link>
            )
          ) : null
        }
      />

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      {v && (v.formule.depasse || (!v.formule.roles_par_environnement && v.membres.length > 1)) ? (
        <section className="pn fo-avis" role="status" data-membres-solo>
          <header className="pn-t">
            <Icone nom="info" />
            <b>Formule {v.formule.libelle}</b>
          </header>
          <div className="pn-c">
            <p className="gc-p">
              {v.formule.depasse
                ? `L'espace compte ${v.formule.usage} membres pour ${v.formule.membres} dans la formule ${v.formule.libelle}. Personne n'est retiré et aucun ordre n'est bloqué : chacun garde ses passkeys et ses rôles. `
                : ""}
              Les rôles restent tels quels et continuent de s&apos;appliquer ; ils ne se modifient plus, et aucune invitation ne peut être faite ni acceptée tant que
              l&apos;espace dépasse sa formule. Retirer un membre reste possible. <Link href="/formule">Voir la formule</Link>
            </p>
          </div>
        </section>
      ) : null}

      {prepares ? (
        <section className="pn fo-avis" role="status" data-prepares>
          <header className="pn-t">
            <Icone nom="pen-line" />
            <b>{prepares.titre}</b>
            <button type="button" className="dt-x" aria-label="Fermer" onClick={() => setPrepares(null)}>
              <Icone nom="x" />
            </button>
          </header>
          <div className="pn-c">
            {prepares.r.ordres.length ? (
              <p className="gc-p">
                {prepares.r.ordres.length} ordre{prepares.r.ordres.length > 1 ? "s" : ""} préparé{prepares.r.ordres.length > 1 ? "s" : ""} pour les agents (
                {[...new Set(prepares.r.ordres.map((o) => o.hote))].join(", ")}) : chaque agent ne change sa liste de confiance qu&apos;une fois l&apos;ordre signé, dans
                les 5 minutes. <Link href="/a-signer">Les signer dans À signer</Link>
              </p>
            ) : (
              <p className="gc-p">Aucun ordre à signer : les agents sont déjà à jour, ou ne connaissent pas ce membre.</p>
            )}
            {prepares.r.sans_ordre.map((x) => (
              <p className="gc-p t3" key={`${x.projet}-${x.hote}`}>
                <i className="d alerte" /> {x.hote} ({x.projet}) : {x.raison}
              </p>
            ))}
          </div>
        </section>
      ) : null}

      {v ? (
        <div className="mb-g" key="membres">
          <Panneau titre="Membres" droite={`${v.formule.usage} · ${v.formule.membres === null ? "illimités" : `${v.formule.membres} dans la formule`}`}>
            <div className="mb-l">
              {v.membres.map((m) => (
                <div className="mb-m" key={m.id} data-membre={m.nom}>
                  <span className="av mb-av">{m.nom.slice(0, 1).toUpperCase()}</span>
                  <div className="mb-c">
                    <b>
                      {m.nom}
                      {m.moi ? <span className="t3"> · vous</span> : null}
                    </b>
                    <span className="mb-s">
                      {m.role_espace === "proprietaire" ? <Pastille icone="shield-check">propriétaire</Pastille> : m.gestionnaire ? <Pastille icone="shield">gestionnaire</Pastille> : null}
                      {m.etat === "suspendu" ? (
                        <Etat ton="panne">désactivé par le fournisseur</Etat>
                      ) : m.etat === "en_attente" ? (
                        <Etat ton="alerte">en attente d&apos;approbation</Etat>
                      ) : (
                        <Etat ton="ok">actif</Etat>
                      )}
                      <span className="t3">
                        {m.appareils.length} appareil{m.appareils.length > 1 ? "s" : ""}
                        {m.appareils.length ? ` · ${m.appareils.map((a) => a.libelle).join(", ")}` : ""}
                      </span>
                      {m.email ? <span className="t4 mono">{m.email}</span> : null}
                      {m.sso ? <Pastille icone="building-2">SSO</Pastille> : null}
                      {m.scim ? <Pastille icone="user-cog">SCIM</Pastille> : null}
                    </span>
                    {m.etat === "actif" && gestion
                      ? m.appareils
                          .filter((a) => a.en_attente && a.passkey)
                          .map((a) => (
                            <div className="mb-ap" key={a.id} data-appareil-en-attente={a.libelle}>
                              <span>
                                Appareil « {a.libelle} » ajouté depuis une session SSO. Code : <b className="mono" data-code-appareil>{a.code}</b> — approuvez
                                seulement si {m.nom} lit le même code sur son écran ; avant, cet appareil ne signe rien.
                              </span>
                              <span className="mb-bts">
                                <button type="button" className="bt bleu" disabled={!!occupe} onClick={() => approuverAppareil(m, a.passkey as string)} data-approuver-appareil>
                                  <Icone nom="fingerprint" />
                                  {occupe === `appareil-${a.passkey}` ? "Confirmation…" : "Approuver avec ma passkey"}
                                </button>
                              </span>
                            </div>
                          ))
                      : null}
                    {m.etat === "suspendu" && gestion ? (
                      <div className="mb-ap" data-suspendu={m.nom}>
                        <span>
                          Désactivé par le fournisseur d&apos;identité : plus aucun accès à la console. Ses passkeys restent dans la confiance des agents tant que
                          son retrait n&apos;est pas signé (À signer).
                          {m.reactivable
                            ? " Le fournisseur ne tient plus les membres : vous pouvez annuler cette désactivation ; il reviendra en attente d'approbation."
                            : null}
                        </span>
                        <span className="mb-bts">
                          {m.reactivable ? (
                            <button type="button" className="bt sec" disabled={!!occupe} onClick={() => reactiver(m)} data-reactiver>
                              <Icone nom="fingerprint" />
                              {occupe === `reactiver-${m.id}` ? "Confirmation…" : "Réactiver avec ma passkey"}
                            </button>
                          ) : null}
                          <button type="button" className="bt sec" disabled={!!occupe} onClick={() => depart(m)} data-preparer-depart>
                            <Icone nom="refresh-cw" />
                            {occupe === `depart-${m.id}` ? "Préparation…" : "Préparer de nouveau le retrait des agents"}
                          </button>
                        </span>
                      </div>
                    ) : null}
                    {m.etat === "en_attente" && gestion ? (
                      <div className="mb-ap" data-approbation={m.nom}>
                        <span>
                          Code d&apos;approbation : <b className="mono" data-code>{m.code}</b> — demandez à {m.nom} le code affiché sur son écran ; approuvez seulement
                          s&apos;il est identique.
                        </span>
                        <span className="mb-bts">
                          <button type="button" className="bt sec" disabled={!!occupe} onClick={() => refuser(m)}>
                            Ils diffèrent
                          </button>
                          <button type="button" className="bt bleu" disabled={!!occupe} onClick={() => approuver(m)} data-approuver>
                            <Icone nom="fingerprint" />
                            {occupe === `approuver-${m.id}` ? "Confirmation…" : "Approuver avec ma passkey"}
                          </button>
                        </span>
                      </div>
                    ) : null}
                    {m.etat === "actif" && m.role_espace !== "proprietaire" && m.agents.length ? (
                      <span className="mb-ag">
                        {m.agents.map((a) => (
                          <span key={a.agent} className="t3" data-agent-membre={a.a_jour ? "a-jour" : "a-faire"}>
                            <i className={`d ${a.a_jour ? "ok" : "alerte"}`} /> {a.hote} :{" "}
                            {!a.gere ? "agent à mettre à jour (ne connaît pas les membres)" : a.a_jour ? (a.signe.length ? `signe en ${a.signe.join(", ")}` : "ne signe pas") : "à mettre à jour"}
                          </span>
                        ))}
                        {gestion && m.agents.some((a) => a.gere && !a.a_jour) ? (
                          <button type="button" className="bt disc" disabled={!!occupe} onClick={() => diffuser(m)}>
                            <Icone nom="refresh-cw" />
                            Préparer la mise à jour des agents
                          </button>
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                  {gestion && m.role_espace !== "proprietaire" && !m.moi && m.etat === "actif" ? (
                    <button type="button" className="bt disc" disabled={!!occupe} onClick={() => setFenetre({ genre: "retirer", m })} data-retirer={m.nom}>
                      <Icone nom="trash-2" />
                      Retirer
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
            {!gestion && enAttente.length === 0 ? (
              <p className="gc-p t3 mb-p">Le propriétaire de l&apos;espace et les membres qui signent dans tous les environnements gèrent les membres et leurs rôles.</p>
            ) : null}
          </Panneau>

          <Panneau titre="Rôles par environnement" droite={v.formule.roles_par_environnement ? (rolesModifiables ? "modifiables" : "lecture") : "figés"}>
            {v.envs.length ? (
              <div className="fo-tw">
                <table className="tb mb-t" data-grille>
                  <thead>
                    <tr>
                      <th>Membre</th>
                      {v.envs.map((e) => (
                        <th key={e}>
                          {estProduction(e) ? <Icone nom="lock" /> : null}
                          {e}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {v.membres.map((m) => (
                      <tr key={m.id}>
                        <td>{m.nom}</td>
                        {v.envs.map((e) => (
                          <td key={e}>
                            {m.role_espace === "proprietaire" ? (
                              <span className="t3">signataire · tous les droits</span>
                            ) : rolesModifiables ? (
                              <select
                                className="mb-sel"
                                aria-label={`Rôle de ${m.nom} en ${e}`}
                                data-role={`${m.nom}:${e}`}
                                value={m.roles[e] ?? "lecteur"}
                                disabled={!!occupe}
                                onChange={(x) => changerRole(m, e, x.target.value as RoleMembre)}
                              >
                                {ROLES.map((r) => (
                                  <option key={r.id} value={r.id}>
                                    {r.nom.toLowerCase()}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <span data-role-fige={`${m.nom}:${e}`}>{NOM_ROLE[m.roles[e] ?? "lecteur"]}</span>
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="gc-p t3">Aucun environnement encore : ils viennent des projets annoncés par vos agents (kantama.yaml).</p>
            )}
            <div className="mb-r">
              {ROLES.map((r) => (
                <span key={r.id}>
                  <b>{r.nom}</b> {r.dit}
                </span>
              ))}
            </div>
            <p className="gc-p t3 mb-p">
              Un changement compte tout de suite pour la console ; pour un agent, seulement une fois signé l&apos;ordre préparé ici (deux appareils d&apos;un membre qui signe
              partout). Une action peut aussi exiger plusieurs membres distincts : <span className="mono">signers: 2</span> dans kantama.yaml.
            </p>
          </Panneau>

          {gestion ? (
            <Panneau titre="Invitations en cours" droite={v.invitations.filter((i) => i.etat === "attente").length || "aucune"}>
              {v.invitations.length ? (
                <div className="mb-l">
                  {v.invitations.map((i) => (
                    <div className="mb-m" key={i.id} data-invitation={i.nom ?? i.id}>
                      <span className="av mb-av">
                        <Icone nom="link" />
                      </span>
                      <div className="mb-c">
                        <b>{i.nom ?? "Invitation sans nom"}</b>
                        <span className="mb-s t3">
                          {i.etat === "attente" ? `valable jusqu'au ${jour(i.expire_le)}` : "expirée"}
                          {Object.keys(i.roles).length ? ` · ${Object.entries(i.roles).map(([e, r]) => `${NOM_ROLE[r]} en ${e}`).join(", ")}` : " · lecteur partout"}
                        </span>
                      </div>
                      <button type="button" className="bt disc" disabled={!!occupe} onClick={() => revoquer(i)}>
                        <Icone nom="x" />
                        Révoquer
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="gc-p t3">Une invitation est un code à usage unique, valable {Math.round(v.invitation_duree_s / 3600)} heures. Kantama n&apos;envoie aucun e-mail : vous transmettez le lien vous-même.</p>
              )}
            </Panneau>
          ) : null}
        </div>
      ) : erreur ? null : (
        // Squelette : les panneaux de la grille, à leur place (remplacés sans rien pousser à l'arrivée).
        <div className="mb-g" key="attente">
          <PanneauAttente titre="Membres" lignes={2} />
          <PanneauAttente titre="Rôles par environnement" lignes={4} />
          <PanneauAttente titre="Invitations en cours" lignes={1} />
        </div>
      )}

      {fenetre && v ? (
        <>
          <div className="vl" onClick={() => setFenetre(null)} />
          <div className="mo" role="dialog" aria-modal="true" aria-labelledby="mb-mo-t" style={{ width: 520 }}>
            <div className="mo-h">
              <Icone nom={fenetre.genre === "retirer" ? "trash-2" : "users"} />
              <b id="mb-mo-t">{fenetre.genre === "inviter" ? "Inviter un membre" : fenetre.genre === "code" ? "Invitation créée" : `Retirer ${fenetre.m.nom}`}</b>
              <button type="button" className="dt-x" aria-label="Fermer" onClick={() => setFenetre(null)}>
                <Icone nom="x" />
              </button>
            </div>
            <div className="mo-c">
              {fenetre.genre === "inviter" ? (
                <>
                  <div className="mb-ch">
                    <label htmlFor="mb-nom">Pour qui (aide-mémoire, facultatif)</label>
                    <input id="mb-nom" className="mb-in" value={nomInvite} onChange={(e) => setNomInvite(e.target.value)} maxLength={120} placeholder="Prénom N." />
                  </div>
                  {v.formule.roles_par_environnement && v.envs.length ? (
                    <div className="mb-ch">
                      <div className="lb">Rôles proposés (appliqués après votre approbation)</div>
                      {v.envs.map((e) => (
                        <div className="gc-kv" key={e}>
                          <span>{e}</span>
                          <select className="mb-sel" data-role-invite={e} value={rolesInvite[e] ?? "lecteur"} onChange={(x) => setRolesInvite({ ...rolesInvite, [e]: x.target.value as RoleMembre })}>
                            {ROLES.map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.nom.toLowerCase()}
                              </option>
                            ))}
                          </select>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  <p className="gc-p">
                    Le code sert une seule fois et vaut {Math.round(v.invitation_duree_s / 3600)} heures. La personne crée sa propre passkey, sans mot de passe ; elle ne voit
                    rien tant que vous n&apos;avez pas comparé avec elle un code à 6 chiffres et approuvé avec votre passkey.
                  </p>
                </>
              ) : fenetre.genre === "code" ? (
                <>
                  <p className="gc-p">Transmettez ce lien (ou le code) à {fenetre.inv.nom ?? "la personne invitée"}. Il n&apos;est montré qu&apos;ici, une seule fois.</p>
                  <div className="mb-code">
                    <b className="mono" data-code-invitation>
                      {fenetre.inv.code}
                    </b>
                    <span className="mono t3 mb-lien" data-lien-invitation>
                      {fenetre.inv.lien}
                    </span>
                  </div>
                  <p className="gc-p t3">Valable jusqu&apos;au {jour(fenetre.inv.expire_le)}.</p>
                </>
              ) : (
                <>
                  <p className="gc-p">
                    {fenetre.m.nom} perd tout accès à la console tout de suite : ses passkeys et ses sessions sont effacées, ses signatures sur les ordres encore en attente
                    sont retirées. Son nom reste dans l&apos;Activité et les reçus.
                  </p>
                  <p className="gc-p">
                    Chaque agent qui le connaît l&apos;oubliera, avec toutes ses passkeys, quand vous aurez signé l&apos;ordre préparé pour lui. Confirmez avec votre passkey.
                  </p>
                </>
              )}
            </div>
            <div className="mo-f">
              {fenetre.genre === "code" ? (
                <>
                  <button type="button" className="bt sec" onClick={() => copier(fenetre.inv.lien ?? "")}>
                    <Icone nom="copy" />
                    {copie ? "Lien copié" : "Copier le lien"}
                  </button>
                  <button type="button" className="bt bleu" onClick={() => setFenetre(null)}>
                    C&apos;est noté
                  </button>
                </>
              ) : (
                <>
                  <button type="button" className="bt sec" onClick={() => setFenetre(null)}>
                    Annuler
                  </button>
                  {fenetre.genre === "inviter" ? (
                    <button type="button" className="bt bleu" disabled={!!occupe} onClick={inviter} data-creer-invitation>
                      {occupe === "inviter" ? "Création…" : "Créer l'invitation"}
                    </button>
                  ) : (
                    <button type="button" className="bt danger" disabled={!!occupe} onClick={() => retirer(fenetre.m)} data-confirmer-retrait>
                      <Icone nom="fingerprint" />
                      {occupe ? "Confirmation…" : "Retirer avec ma passkey"}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </>
      ) : null}
    </>
  );
}
