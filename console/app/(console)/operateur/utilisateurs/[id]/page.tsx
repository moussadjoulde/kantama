"use client";
// Back-office opérateur · fiche complète d'un compte (V3) : espace et rôle dans la console, passkeys (nom et dates,
// jamais la clé), codes de secours restants, historique des connexions, sessions une par une, jetons MCP, appareils,
// notes et étiquettes du support. Gestes confirmés par la passkey de l'opérateur et journalisés.
// Les rôles de SIGNATAIRE d'un membre et la confiance des agents ne se changent pas d'ici (ordres signés par l'espace).

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import {
  date, depuis, depuisSuivi, type FicheCompte, type Geste, gesteConfirme, LIBELLE_ETAT_COMPTE, LIBELLE_ETAT_ESPACE, LIBELLE_MODE, LIBELLE_ROLE, lireOperateur, peutAdmin, TON_ETAT,
} from "@/lib/operateur";
import { Messages, NotesEtiquettes, useRole } from "../../communs";

const ROLES_CONSOLE: Record<string, string> = { proprietaire: "propriétaire", gestionnaire: "gestionnaire", membre: "membre" };

export default function CompteOperateur() {
  const { id } = useParams<{ id: string }>();
  const role = useRole();
  const [u, setU] = useState<FicheCompte | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const [email, setEmail] = useState("");
  const [motif, setMotif] = useState("");
  const [anonyme, setAnonyme] = useState("");
  const [rgpd, setRgpd] = useState<string | null>(null);

  const charger = useCallback(() => {
    lireOperateur<FicheCompte>(`/v1/operateur/utilisateurs/${encodeURIComponent(id)}/fiche`).then(
      (d) => (d ? setU(d) : setErreur("Compte introuvable.")),
      (x) => setErreur(x instanceof Error ? x.message : String(x)),
    );
  }, [id]);
  useEffect(() => charger(), [charger]);

  async function geste(nom: Geste, cible: string, appel: Parameters<typeof gesteConfirme>[2], fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme(nom, cible, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      charger();
    }
  }

  if (!u) {
    return erreur ? (
      <p className="k-err" role="alert">
        <Icone nom="alert-triangle" />
        {erreur}
      </p>
    ) : (
      <PanneauAttente titre="Compte" lignes={6} />
    );
  }

  const base = `/v1/operateur/utilisateurs/${encodeURIComponent(u.id)}`;
  const admin = peutAdmin(role) && !u.vous;
  const actives = u.passkeys.filter((p) => !p.desactivee_le && !p.suspendue && !p.en_attente).length;
  return (
    <>
      <Titre
        h1={u.nom}
        sous={
          <>
            <Link href="/operateur/utilisateurs">Comptes</Link> · <span className="mono">{u.email}</span> · <Etat ton={TON_ETAT[u.etat]}>{LIBELLE_ETAT_COMPTE[u.etat]}</Etat>
            {u.reenrolement_le ? <> · nouvel enrôlement exigé depuis le {date(u.reenrolement_le)}</> : null}
          </>
        }
      />
      <Messages erreur={erreur} info={info} />

      <div className="op-grille">
        <Panneau titre="Compte">
          <dl className="op-def">
            {u.espaces.map((e) => (
              <div key={e.id} style={{ display: "contents" }}>
                <dt>Espace</dt>
                <dd>
                  <Link href={`/operateur/espaces/${encodeURIComponent(e.id)}`}>{e.slug}</Link> · {LIBELLE_ETAT_ESPACE[e.etat]} · {ROLES_CONSOLE[e.role] ?? e.role} dans la console
                </dd>
              </div>
            ))}
            <dt>Créé</dt>
            <dd>{date(u.cree_le)}</dd>
            {u.operateur ? (
              <>
                <dt>Back-office</dt>
                <dd>{LIBELLE_ROLE[u.operateur]}</dd>
              </>
            ) : null}
            {u.telephone ? (
              <>
                <dt>Téléphone</dt>
                <dd className="mono">{u.telephone}</dd>
              </>
            ) : null}
            <dt>Codes de secours</dt>
            <dd>
              {u.codes_secours.total ? `${u.codes_secours.restants} restants sur ${u.codes_secours.total} · créés le ${date(u.codes_secours.cree_le)}` : "aucun"}
            </dd>
          </dl>
          <p className="t4" style={{ margin: "8px 0 0" }}>
            Ses rôles de signataire par environnement et la confiance de ses appareils chez les agents se changent par ordre signé depuis son espace
            (core.member.set, core.trust.remove), jamais d&apos;ici.
          </p>
        </Panneau>

        <Panneau titre="Gestes sur le compte" droite="confirmés par votre passkey">
          {u.vous ? (
            <p className="op-vide">C&apos;est votre compte : gérez-le depuis Appareils.</p>
          ) : !admin ? (
            <p className="op-vide">Votre rôle permet de lire cette fiche et d&apos;y ajouter des notes ; les gestes sur le compte demandent le rôle administrateur.</p>
          ) : (
            <div className="op-formulaire">
              <div className="op-actions">
                <button type="button" className="bt sec" disabled={occupe || u.sessions.length === 0}
                  onClick={() => geste("sessions", u.id, (confirmation) => api.post(`${base}/revocation-sessions`, { confirmation }), "Toutes ses sessions sont fermées.")}>
                  <Icone nom="log-out" />
                  Fermer toutes ses sessions ({u.sessions.length})
                </button>
                <button type="button" className="bt sec" disabled={occupe || u.codes_secours.restants === 0}
                  onClick={() => geste("secours", u.id, (confirmation) => api.post(`${base}/codes-secours/invalidation`, { confirmation }), "Ses codes de secours ne valent plus rien.")}>
                  <Icone nom="key-round" />
                  Invalider ses codes de secours
                </button>
                <button type="button" className="bt sec" disabled={occupe}
                  onClick={() => geste("reenrolement", u.id, (confirmation) => api.post(`${base}/reenrolement`, { exige: !u.reenrolement_le, confirmation }),
                    u.reenrolement_le ? "Nouvel enrôlement levé." : "Nouvel enrôlement exigé : à sa prochaine connexion, il devra enregistrer une passkey.")}>
                  <Icone nom="fingerprint" />
                  {u.reenrolement_le ? "Lever le nouvel enrôlement" : "Exiger un nouvel enrôlement"}
                </button>
                {u.verrouille_le ? (
                  <button type="button" className="bt bleu" disabled={occupe}
                    onClick={() => geste("verrou", u.id, (confirmation) => api.post(`${base}/verrou`, { verrouille: false, confirmation }), "Compte déverrouillé.")}>
                    <Icone nom="play" />
                    Déverrouiller
                  </button>
                ) : (
                  <button type="button" className="bt danger" disabled={occupe}
                    onClick={() => geste("verrou", u.id, (confirmation) => api.post(`${base}/verrou`, { verrouille: true, confirmation }), "Compte verrouillé : aucune session ne s'ouvre plus.")}>
                    <Icone nom="lock" />
                    Verrouiller le compte
                  </button>
                )}
              </div>
              <form className="op-ligne" onSubmit={(e) => (e.preventDefault(), geste("email", u.id, (confirmation) => api.post(`${base}/email`, { email, confirmation }), "Adresse changée (ancienne et nouvelle au journal)."))}>
                <div className="op-champ" style={{ flex: 1 }}>
                  <label htmlFor="op-email">Nouvelle adresse e-mail</label>
                  <div className="in-f">
                    <input id="op-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={u.email} autoComplete="off" />
                  </div>
                </div>
                <button type="submit" className="bt sec" disabled={occupe || !email.trim()}>
                  Changer l&apos;adresse
                </button>
              </form>
              <div className="op-actions">
                <button type="button" className="bt sec" disabled={occupe}
                  onClick={async () => {
                    setOccupe(true);
                    setErreur(null);
                    let sortie: unknown = null;
                    const err = await gesteConfirme("rgpd", u.id, async (confirmation) => {
                      sortie = await api.post(`${base}/export-rgpd`, { confirmation });
                    });
                    setOccupe(false);
                    if (err) setErreur(err);
                    else setRgpd(JSON.stringify(sortie, null, 2));
                  }}>
                  <Icone nom="download" />
                  Export RGPD
                </button>
                <button type="button" className="bt danger" disabled={occupe || !!u.retire_le || u.dernier_proprietaire}
                  onClick={() => geste("retrait", u.id, (confirmation) => api.post(`${base}/retrait`, { confirmation }), "Compte retiré : il ne s'ouvre plus.")}>
                  <Icone nom="trash-2" />
                  Retirer le compte
                </button>
              </div>
              {u.dernier_proprietaire ? <p className="t4">Dernier propriétaire d&apos;un espace actif : il ne se retire ni ne s&apos;anonymise.</p> : null}
            </div>
          )}
        </Panneau>
      </div>

      {rgpd ? (
        <Panneau titre="Export RGPD" droite={<button type="button" className="op-lien" onClick={() => setRgpd(null)}>fermer</button>}>
          <pre className="op-code mono" style={{ maxHeight: 320, overflow: "auto", margin: 0 }}>{rgpd}</pre>
        </Panneau>
      ) : null}

      <Panneau titre="Passkeys" droite={`${u.passkeys.length} · la clé ne quitte jamais la base`}>
        {u.passkeys.length === 0 ? (
          <p className="op-vide">Aucune passkey.</p>
        ) : (
          <div className="op-defile">
            <table className="tb">
              <thead>
                <tr>
                  <th>Appareil</th>
                  <th>Créée</th>
                  <th>Dernière utilisation</th>
                  <th>État</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {u.passkeys.map((p) => (
                  <tr key={p.rang}>
                    <td>
                      {p.libelle}
                      {p.domaine ? <span className="t4"> · {p.domaine}</span> : null}
                    </td>
                    <td className="t3">{date(p.cree_le)}</td>
                    <td className="t3">{p.utilise_le ? depuis(p.utilise_le) : "jamais"}</td>
                    <td>
                      {p.desactivee_le ? `désactivée par le support (${p.desactivee_motif ?? ""})` : p.suspendue ? "suspendue (signalement)" : p.en_attente ? "en attente d'approbation" : "active"}
                    </td>
                    <td>
                      {admin ? (
                        p.desactivee_le ? (
                          <button type="button" className="bt sec" disabled={occupe}
                            onClick={() => geste("passkey", `${u.id}:${p.rang}`, (confirmation) => api.post(`${base}/passkeys/${p.rang}/desactivation`, { desactivee: false, confirmation }), "Passkey réactivée pour le central.")}>
                            Réactiver
                          </button>
                        ) : (
                          <button type="button" className="bt sec" disabled={occupe || !motif.trim() || (actives <= 1 && !u.verrouille_le)}
                            onClick={() => geste("passkey", `${u.id}:${p.rang}`, (confirmation) => api.post(`${base}/passkeys/${p.rang}/desactivation`, { desactivee: true, motif, confirmation }), "Passkey désactivée pour le central.")}>
                            Désactiver
                          </button>
                        )
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {admin ? (
          <div className="op-champ" style={{ marginTop: 8, maxWidth: 420 }}>
            <label htmlFor="op-motif-pk">Motif de désactivation</label>
            <div className="in-f">
              <input id="op-motif-pk" value={motif} onChange={(e) => setMotif(e.target.value)} placeholder="appareil volé, signalé par le client…" />
            </div>
            <span className="t4">
              Désactivée, elle n&apos;ouvre plus de session, ne confirme rien et ses signatures ne passent plus par le central. La confiance des agents ne change
              pas : l&apos;espace l&apos;en retire par core.trust.remove. Sa dernière passkey active ne se désactive pas (verrouillez plutôt le compte).
            </span>
          </div>
        ) : null}
      </Panneau>

      <div className="op-grille">
        <Panneau titre="Sessions actives" droite={String(u.sessions.length)}>
          {u.sessions.length === 0 ? (
            <p className="op-vide">Aucune session active.</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Méthode</th>
                    <th>Ouverte</th>
                    <th>Activité</th>
                    <th>Adresse</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {u.sessions.map((x) => (
                    <tr key={x.id}>
                      <td>{LIBELLE_MODE[x.mode]}</td>
                      <td className="t3">{date(x.cree_le)}</td>
                      <td className="t3">{depuis(x.vu_le)}</td>
                      <td className="mono">
                        {x.ip ?? "—"}
                        {x.navigateur ? <div className="op-resume">{x.navigateur}</div> : null}
                      </td>
                      <td>
                        {admin && !x.courante ? (
                          <button type="button" className="bt sec" disabled={occupe}
                            onClick={() => geste("session", x.id, (confirmation) => api.post(`${base}/sessions/${x.id}/fermeture`, { confirmation }), "Session fermée.")}>
                            Fermer
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panneau>
        <Panneau titre="Connexions" droite={depuisSuivi(u.suivi_depuis)}>
          {u.connexions.length === 0 ? (
            <p className="op-vide">Aucune connexion enregistrée.</p>
          ) : (
            <div className="op-defile">
              <table className="tb">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Méthode</th>
                    <th>Adresse</th>
                    <th>Résultat</th>
                  </tr>
                </thead>
                <tbody>
                  {u.connexions.map((x, i) => (
                    <tr key={i}>
                      <td className="t3">{date(x.at)}</td>
                      <td>{x.methode}</td>
                      <td className="mono">{x.ip ?? "—"}</td>
                      <td>{x.succes ? <Etat ton="ok">réussie</Etat> : <Etat ton="alerte">{x.raison ?? "refusée"}</Etat>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panneau>
      </div>

      <div className="op-grille">
        <Panneau titre="Jetons d'assistant (MCP)" droite={String(u.jetons_mcp.length)}>
          {u.jetons_mcp.length === 0 ? (
            <p className="op-vide">Aucun jeton.</p>
          ) : (
            <dl className="op-def">
              {u.jetons_mcp.map((j) => (
                <div key={j.id} style={{ display: "contents" }}>
                  <dt>{j.nom}</dt>
                  <dd>
                    {j.portee} · {j.appels} appels · {j.revoque_le ? `révoqué le ${date(j.revoque_le)}` : `expire le ${date(j.expire_le)}`}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
        <Panneau titre="Appareils mobiles liés" droite={String(u.appareils.length)}>
          {u.appareils.length === 0 ? (
            <p className="op-vide">Aucun appareil.</p>
          ) : (
            <dl className="op-def">
              {u.appareils.map((a, i) => (
                <div key={i} style={{ display: "contents" }}>
                  <dt>{a.passkey}</dt>
                  <dd>
                    {a.plateforme} · lié le {date(a.cree_le)}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </Panneau>
      </div>

      <Panneau titre="Notes du support" droite="jamais montrées au client">
        <NotesEtiquettes genre="utilisateur" cible={u.id} valeur={u} onFait={charger} />
      </Panneau>

      {admin && !u.retire_le && !u.dernier_proprietaire ? (
        <div className="op-danger">
          <h3>Anonymiser le compte (irréversible)</h3>
          <p className="t3" style={{ margin: 0 }}>
            Nom, adresse, téléphone et identités SSO/SCIM effacés ; compte retiré ; passkeys désactivées ; sessions, codes de secours, appareils et
            historique des connexions supprimés ; jetons révoqués. Le journal de l&apos;espace est conservé.
          </p>
          <form className="op-ligne" onSubmit={(e) => (e.preventDefault(), geste("anonymiser", u.id, (confirmation) => api.post(`${base}/anonymisation`, { email_saisi: anonyme, confirmation }), "Compte anonymisé."))}>
            <div className="op-champ" style={{ flex: 1 }}>
              <label htmlFor="op-anon">Retapez l&apos;adresse du compte pour confirmer</label>
              <div className="in-f">
                <input id="op-anon" value={anonyme} onChange={(e) => setAnonyme(e.target.value)} autoComplete="off" />
              </div>
            </div>
            <button type="submit" className="bt danger" disabled={occupe || anonyme.trim().toLowerCase() !== u.email}>
              Anonymiser
            </button>
          </form>
        </div>
      ) : null}
    </>
  );
}
