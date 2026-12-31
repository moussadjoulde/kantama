"use client";
// Back-office opérateur · réglages de la plateforme : inscriptions ouvertes ou fermées, annonce affichée à tous,
// mode maintenance (console en lecture seule sauf pour les opérateurs ; agents jamais coupés), version minimale
// d'agent, et équipe d'opérateurs (rôles). Chaque changement est confirmé par la passkey de l'opérateur.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Panneau, PanneauAttente, Titre } from "@/components/planche";
import { api } from "@/lib/api";
import { date, type EquipeOperateurs, gesteConfirme, LIBELLE_ROLE, lireOperateur, peutAdmin, type ReglagesPlateforme, type RoleOperateur } from "@/lib/operateur";
import { Messages, useRole } from "../communs";

function Equipe({ role }: { role: RoleOperateur | null }) {
  const [v, setV] = useState<EquipeOperateurs | null>(null);
  const [email, setEmail] = useState("");
  const [nouveauRole, setNouveauRole] = useState<RoleOperateur>("support");
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const charger = useCallback(() => lireOperateur<EquipeOperateurs>("/v1/operateur/operateurs").then(setV, (e) => setErreur(e instanceof Error ? e.message : String(e))), []);
  useEffect(() => void charger(), [charger]);

  async function geste(cible: string, appel: Parameters<typeof gesteConfirme>[2], fait: string) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme("operateurs", cible, appel);
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo(fait);
      setEmail("");
      charger();
    }
  }
  return (
    <Panneau titre="Équipe d'opérateurs" droite="support : lecture · finance : argent · administrateur : tout">
      <Messages erreur={erreur} info={info} />
      {!v ? (
        <p className="op-vide">Chargement…</p>
      ) : (
        <div className="op-formulaire">
          <dl className="op-def">
            {v.racine.map((e) => (
              <div key={e} style={{ display: "contents" }}>
                <dt className="mono">{e}</dt>
                <dd>administrateur · racine (KANTAMA_OPERATEURS, réglée sur le serveur)</dd>
              </div>
            ))}
            {v.equipe.map((o) => (
              <div key={o.id} style={{ display: "contents" }}>
                <dt className="mono">{o.email}</dt>
                <dd>
                  {LIBELLE_ROLE[o.role]} · {o.nom} · ajouté le {date(o.ajoute_le)}
                  {peutAdmin(role) ? (
                    <>
                      {" "}
                      <button type="button" className="op-lien" disabled={occupe} onClick={() => geste(o.id, (confirmation) => api.post(`/v1/operateur/operateurs/${encodeURIComponent(o.id)}/retrait`, { confirmation }), `${o.email} retiré de l'équipe.`)}>
                        retirer
                      </button>
                    </>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
          {peutAdmin(role) ? (
            <form
              className="op-ligne"
              onSubmit={async (e) => {
                e.preventDefault();
                // La cible de la confirmation est le compte : on le résout d'abord par son e-mail (404 sinon).
                const cible = email.trim().toLowerCase();
                geste(cible, (confirmation) => api.post("/v1/operateur/operateurs", { email: cible, role: nouveauRole, confirmation }), `${cible} ajouté (${LIBELLE_ROLE[nouveauRole]}).`);
              }}
            >
              <div className="op-champ" style={{ flex: 1 }}>
                <label htmlFor="eq-email">E-mail d&apos;un compte existant (connecté par passkey)</label>
                <div className="in-f">
                  <input id="eq-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="support@kantama.app" />
                </div>
              </div>
              <div className="op-champ">
                <label htmlFor="eq-role">Rôle</label>
                <select id="eq-role" value={nouveauRole} onChange={(e) => setNouveauRole(e.target.value as RoleOperateur)}>
                  {v.roles.map((r) => (
                    <option key={r} value={r}>
                      {LIBELLE_ROLE[r]}
                    </option>
                  ))}
                </select>
              </div>
              <button type="submit" className="bt bleu" disabled={occupe || !/.+@.+\..+/.test(email)}>
                <Icone nom="key-round" />
                Ajouter
              </button>
            </form>
          ) : null}
        </div>
      )}
    </Panneau>
  );
}

export default function ReglagesOperateur() {
  const role = useRole();
  const [v, setV] = useState<ReglagesPlateforme | null>(null);
  const [ouvertes, setOuvertes] = useState(true);
  const [annonce, setAnnonce] = useState("");
  const [maintenance, setMaintenance] = useState(false);
  const [message, setMessage] = useState("");
  const [versionMin, setVersionMin] = useState("");
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);

  const charger = useCallback(() => {
    lireOperateur<ReglagesPlateforme>("/v1/operateur/reglages").then(
      (r) => {
        if (!r) return;
        setV(r);
        setOuvertes(r.reglages.inscriptions_ouvertes);
        setAnnonce(r.reglages.annonce);
        setMaintenance(r.reglages.maintenance);
        setMessage(r.reglages.maintenance_message);
        setVersionMin(r.reglages.agent_version_min);
      },
      (e) => setErreur(e instanceof Error ? e.message : String(e)),
    );
  }, []);
  useEffect(() => charger(), [charger]);

  async function enregistrer() {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    const err = await gesteConfirme("reglages", "plateforme", (confirmation) =>
      api.put("/v1/operateur/reglages", { inscriptions_ouvertes: ouvertes, annonce, maintenance, maintenance_message: message, agent_version_min: versionMin, confirmation }),
    );
    setOccupe(false);
    if (err) setErreur(err);
    else {
      setInfo("Réglages enregistrés.");
      charger();
    }
  }

  const r = v?.reglages;
  const change = r
    ? ouvertes !== r.inscriptions_ouvertes || annonce.trim() !== r.annonce || maintenance !== r.maintenance || message.trim() !== r.maintenance_message || versionMin.trim() !== r.agent_version_min
    : false;
  const admin = peutAdmin(role);
  return (
    <>
      <Titre h1="Réglages de la plateforme" sous="Valables pour tous les espaces · chaque changement est confirmé par votre passkey et inscrit au journal" />
      <Messages erreur={erreur} info={info} />
      {!v ? (
        <PanneauAttente titre="Réglages" lignes={3} />
      ) : (
        <form onSubmit={(e) => (e.preventDefault(), enregistrer())} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <fieldset disabled={!admin} style={{ border: 0, padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 16 }}>
            <Panneau titre="Inscriptions">
              <label style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={ouvertes} onChange={(e) => setOuvertes(e.target.checked)} />
                Inscriptions ouvertes : n&apos;importe qui peut créer un espace
              </label>
              {!ouvertes ? <p className="op-vide">Fermées : la création d&apos;un espace est refusée. Les espaces existants et leurs invitations ne changent pas.</p> : null}
            </Panneau>
            <Panneau titre="Annonce" droite="280 caractères au plus">
              <div className="op-champ">
                <label htmlFor="op-annonce">Texte affiché en haut de la console, pour tous les comptes (vide : aucune annonce)</label>
                <div className="in-f">
                  <input id="op-annonce" maxLength={280} value={annonce} onChange={(e) => setAnnonce(e.target.value)} placeholder="Maintenance du central ce soir de 22 h à 22 h 15" />
                </div>
              </div>
            </Panneau>
            <Panneau titre="Mode maintenance" droite={maintenance ? "activé" : "désactivé"}>
              <label style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={maintenance} onChange={(e) => setMaintenance(e.target.checked)} />
                Console en lecture seule pour tous (sauf les opérateurs)
              </label>
              <p className="op-vide">Rien ne se prépare, ne se crée ni ne se modifie ; tout se lit. Les agents restent connectés et exécutent les ordres déjà signés.</p>
              <div className="op-champ">
                <label htmlFor="op-message">Message affiché à qui tente une modification (vide : message par défaut)</label>
                <div className="in-f">
                  <input id="op-message" maxLength={280} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Mise à jour du central : retour dans 10 minutes." />
                </div>
              </div>
            </Panneau>
            <Panneau titre="Version minimale d'agent">
              <div className="op-champ" style={{ maxWidth: 320 }}>
                <label htmlFor="op-version">Un agent plus ancien est refusé à la connexion (vide : aucune exigence)</label>
                <div className="in-f">
                  <input id="op-version" maxLength={16} value={versionMin} onChange={(e) => setVersionMin(e.target.value)} placeholder="1.4.0" />
                </div>
              </div>
              <p className="op-vide">Attention : un agent sans numéro de version (build de développement) est refusé dès qu&apos;une version minimale est posée.</p>
            </Panneau>
          </fieldset>
          {admin ? (
            <div className="op-actions">
              <button type="submit" className="bt bleu" disabled={occupe || !change}>
                <Icone nom="key-round" />
                Confirmer et enregistrer
              </button>
            </div>
          ) : null}
        </form>
      )}
      <Equipe role={role} />
    </>
  );
}
