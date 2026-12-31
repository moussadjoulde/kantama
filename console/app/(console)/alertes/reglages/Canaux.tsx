"use client";
// Lot N4 : canaux de notification sortante (Telegram, Slack, Discord, webhook générique). Le central garde l'adresse
// chiffrée et ne la rend jamais : seule une forme masquée s'affiche. Texte fixe, sans détail ; aucune action ne se signe
// depuis un canal.

import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { api, ErreurApi } from "@/lib/api";
import { heure } from "@/lib/ordre";

type Canal = {
  id: string; type: "telegram" | "slack" | "discord" | "webhook"; libelle: string; cible: string; projets: string[]; gravite_min: "alerte" | "panne";
  resolues: boolean; actif: boolean; cree_le: number; dernier_envoi: number | null; dernier_ok: boolean | null; derniere_erreur: string | null;
};
type Vue = { canaux: Canal[]; limite: number | null; formule: string; gestionnaire: boolean; chiffrement: boolean; debit_min: number };

const NOMS = { telegram: "Telegram", slack: "Slack", discord: "Discord", webhook: "Webhook" } as const;
const AIDE = {
  telegram: "Jeton du bot (@BotFather) et identifiant de la discussion (négatif pour un groupe).",
  slack: "Adresse d'un webhook entrant : https://hooks.slack.com/services/…",
  discord: "Adresse d'un webhook de salon : https://discord.com/api/webhooks/…",
  webhook: "Adresse https publique ; POST JSON signé HMAC-SHA256 (secret montré une seule fois).",
} as const;

export function Canaux() {
  const [v, setV] = useState<Vue | null>(null);
  const [type, setType] = useState<Canal["type"]>("telegram");
  const [saisie, setSaisie] = useState({ libelle: "", jeton: "", chat: "", url: "", gravite_min: "panne", resolues: true });
  const [erreur, setErreur] = useState<{ champ?: string; message: string } | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [occupe, setOccupe] = useState(false);
  const charger = useCallback(async () => {
    try {
      setV(await api.get<Vue>("/v1/canaux"));
    } catch (e) {
      setErreur({ message: e instanceof Error ? e.message : "Canaux illisibles." });
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);

  async function faire(f: () => Promise<void>) {
    setOccupe(true);
    setErreur(null);
    setInfo(null);
    try {
      await f();
      await charger();
    } catch (e) {
      setErreur(e instanceof ErreurApi ? { champ: e.champ, message: e.message } : { message: "Action impossible." });
    } finally {
      setOccupe(false);
    }
  }
  const ajouter = () =>
    faire(async () => {
      const corps = { type, libelle: saisie.libelle, gravite_min: saisie.gravite_min, resolues: saisie.resolues, ...(type === "telegram" ? { jeton: saisie.jeton, chat: saisie.chat } : { url: saisie.url }) };
      const r = await api.post<{ canal: Canal; secret?: string }>("/v1/canaux", corps);
      setSecret(r.secret ?? null);
      setSaisie({ libelle: "", jeton: "", chat: "", url: "", gravite_min: "panne", resolues: true });
      setInfo(`Canal « ${r.canal.libelle} » ajouté : envoyez un essai.`);
    });
  const plein = v && v.limite !== null && v.canaux.length >= v.limite;
  const champ = (k: keyof typeof saisie, val: string | boolean) => (setSaisie((x) => ({ ...x, [k]: val })), setErreur(null));

  return (
    <section className="pn k-canaux" data-canaux>
      <header className="pn-t">
        <b>Canaux de notification</b>
        <span className="pn-d">
          {v ? `${v.canaux.length}${v.limite === null ? "" : ` sur ${v.limite}`} · ${v.formule} · ${v.debit_min} messages par minute et par canal au plus` : ""}
        </span>
      </header>
      <div className="pn-c">
        <p className="gc-p">
          Les alertes partent aussi là où l&apos;équipe parle déjà. Message fixe : gravité, état, titre de l&apos;alerte et lien vers la console ; jamais le
          détail, un journal ni une valeur. Aucune action ne se signe depuis un canal. L&apos;adresse est chiffrée par le central et ne s&apos;affiche plus.
        </p>
        {v && !v.chiffrement ? <p className="k-err">Chiffrement des canaux non configuré sur ce serveur (KANTAMA_CANAUX_CLE) : aucun canal ne peut être ajouté.</p> : null}
        {v?.canaux.length ? (
          <div className="k-canaux-tb">
          <table className="tb">
            <thead>
              <tr>
                <th>Canal</th>
                <th>Adresse</th>
                <th>Envoie</th>
                <th>Dernier envoi</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {v.canaux.map((c) => (
                <tr key={c.id} data-canal={c.libelle}>
                  <td>
                    <b>{c.libelle}</b> <span className="t3">{NOMS[c.type]}</span>
                  </td>
                  <td className="mono t3">{c.cible}</td>
                  <td className="t3">
                    {c.actif ? (c.gravite_min === "panne" ? "pannes" : "alertes et pannes") : "en pause"}
                    {c.actif && c.resolues ? ", résolutions" : ""}
                    {c.projets.length ? ` · ${c.projets.join(", ")}` : ""}
                  </td>
                  <td>
                    {c.dernier_envoi ? (
                      <span className={`et ${c.dernier_ok ? "et-ok" : "et-panne"}`}>
                        <i className={`d ${c.dernier_ok ? "ok" : "panne"}`} />
                        {heure(c.dernier_envoi)} · {c.dernier_ok ? "reçu" : c.derniere_erreur}
                      </span>
                    ) : (
                      <span className="t4">jamais</span>
                    )}
                  </td>
                  <td className="num">
                    {v.gestionnaire ? (
                      <>
                        <button type="button" className="bt disc" disabled={occupe} onClick={() => faire(async () => {
                          const r = await api.post<{ ok: boolean; erreur: string | null }>(`/v1/canaux/${c.id}/essai`);
                          setInfo(r.ok ? `Essai reçu par « ${c.libelle} ».` : `Essai en échec : ${r.erreur ?? "?"}.`);
                        })}>
                          Essai
                        </button>
                        <button type="button" className="bt disc" disabled={occupe} onClick={() => faire(async () => void (await api.put(`/v1/canaux/${c.id}`, { actif: !c.actif })))}>
                          {c.actif ? "Pause" : "Reprendre"}
                        </button>
                        <button type="button" className="bt disc" disabled={occupe} aria-label={`Retirer ${c.libelle}`} onClick={() => faire(async () => void (await api.delete(`/v1/canaux/${c.id}`)))}>
                          <Icone nom="trash-2" />
                        </button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        ) : null}
        {secret ? (
          <div className="al-secret" role="status">
            <b>Secret de signature du webhook · affiché cette fois seulement</b>
            <div className="cmd">
              <div className="mono" data-secret>
                {secret}
              </div>
            </div>
          </div>
        ) : null}
        {info ? <p className="k-ok al-info">{info}</p> : null}
        {v?.gestionnaire && !plein ? (
          <form className="k-canal" onSubmit={(e) => (e.preventDefault(), ajouter())}>
            <label className="al-champ" htmlFor="cn-type">Nouveau canal</label>
            <div className="k-canal-l">
              <div className="al-saisie">
                <select id="cn-type" value={type} onChange={(e) => (setType(e.target.value as Canal["type"]), setErreur(null))}>
                  {(Object.keys(NOMS) as Canal["type"][]).map((t) => (
                    <option key={t} value={t}>
                      {NOMS[t]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="al-saisie">
                <input aria-label="Nom du canal" placeholder="Nom (« Astreinte »)" value={saisie.libelle} maxLength={80} onChange={(e) => champ("libelle", e.target.value)} />
              </div>
              {type === "telegram" ? (
                <>
                  <div className="al-saisie">
                    <input aria-label="Jeton du bot" placeholder="123456789:AA…" value={saisie.jeton} autoComplete="off" spellCheck={false} onChange={(e) => champ("jeton", e.target.value)} />
                  </div>
                  <div className="al-saisie">
                    <input aria-label="Discussion" placeholder="-100123456" value={saisie.chat} onChange={(e) => champ("chat", e.target.value)} />
                  </div>
                </>
              ) : (
                <div className="al-saisie">
                  <input aria-label="Adresse du webhook" placeholder="https://…" value={saisie.url} autoComplete="off" spellCheck={false} onChange={(e) => champ("url", e.target.value)} />
                </div>
              )}
              <div className="al-saisie">
                <select aria-label="Gravité" value={saisie.gravite_min} onChange={(e) => champ("gravite_min", e.target.value)}>
                  <option value="panne">Pannes seulement</option>
                  <option value="alerte">Alertes et pannes</option>
                </select>
              </div>
            </div>
            <label className="t3 k-canal-c">
              <input type="checkbox" checked={saisie.resolues} onChange={(e) => champ("resolues", e.target.checked)} /> Prévenir aussi quand l&apos;alerte est résolue
            </label>
            <p className="t4">{AIDE[type]}</p>
            <div className="gc-bts al-bts">
              <button type="submit" className="bt sec" disabled={occupe || !saisie.libelle.trim() || !v.chiffrement}>
                <Icone nom="send" />
                Ajouter le canal
              </button>
            </div>
          </form>
        ) : plein ? (
          <p className="gc-p">
            {v?.formule} : {v?.limite} {(v?.limite ?? 0) > 1 ? "canaux" : "canal"} au plus. Les canaux existants continuent d&apos;envoyer.
          </p>
        ) : null}
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur.message}
          </p>
        ) : null}
      </div>
    </section>
  );
}
