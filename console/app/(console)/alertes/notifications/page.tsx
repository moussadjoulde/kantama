"use client";
// Mes notifications (lot H, docs/protocole-central-agent.md §46) : préférences d'alerte du membre — notifications push
// des alertes sur ses téléphones liés, SMS des pannes graves vers un numéro VÉRIFIÉ par un code reçu par SMS. Le SMS
// ne porte jamais de contenu ni de lien : un texte fixe qui invite à ouvrir la console. Formule Équipe ou Entreprise.

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Icone } from "@/components/Icone";
import { Etat, PanneauAttente } from "@/components/planche";
import { api, ErreurApi, type PreferencesAlertes } from "@/lib/api";
import "../../domaine/domaine.css";
import "../../authentification-unique/sso.css";
import "./notifications.css";

const jour = (t: number) => new Date(t * 1000).toLocaleString("fr-FR", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });

function message(e: unknown, defaut: string): string {
  if (e instanceof ErreurApi && typeof e.detail === "object" && e.detail && "message" in e.detail) return String((e.detail as { message: string }).message);
  return e instanceof Error ? e.message : defaut;
}

function Case({ coche, onChange, disabled, children, data }: { coche: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: React.ReactNode; data: string }) {
  return (
    <label className={`gb-cb so-cb${disabled ? " so-off" : ""}`} data-case={data}>
      <input type="checkbox" checked={coche} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className={`cb${coche ? " on" : ""}`}>{coche ? <Icone nom="check" /> : null}</span>
      <span>{children}</span>
    </label>
  );
}

const STATUT: Record<string, [string, "ok" | "alerte" | "panne"]> = { envoye: ["parti", "ok"], limite: ["non envoyé (limite)", "alerte"], erreur: ["en erreur", "panne"] };

export default function MesNotifications() {
  const [v, setV] = useState<PreferencesAlertes | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [occupe, setOccupe] = useState<string | null>(null);
  const [numero, setNumero] = useState("");
  const [defi, setDefi] = useState<{ id: string; numero: string } | null>(null);
  const [code, setCode] = useState("");

  const charger = useCallback(async () => {
    try {
      setV(await api.get<PreferencesAlertes>("/v1/moi/alertes"));
    } catch (e) {
      setErreur(message(e, "Préférences illisibles."));
    }
  }, []);
  useEffect(() => {
    charger();
  }, [charger]);

  async function faire(cle: string, f: () => Promise<void>) {
    setOccupe(cle);
    setErreur(null);
    setInfo(null);
    try {
      await f();
    } catch (e) {
      setErreur(message(e, "Action impossible."));
    } finally {
      setOccupe(null);
    }
  }

  const regler = (champ: "push" | "sms", valeur: boolean) =>
    faire(champ, async () => {
      setV(await api.put<PreferencesAlertes>("/v1/moi/alertes", { [champ]: valeur }));
    });

  const demander = () =>
    faire("code", async () => {
      const r = await api.post<{ defi_id: string; numero: string }>("/v1/moi/telephone", { numero });
      setDefi({ id: r.defi_id, numero: r.numero });
      setCode("");
      setInfo(`Code envoyé par SMS au ${r.numero}. Il expire dans 10 minutes.`);
    });

  const verifier = () =>
    faire("verifier", async () => {
      if (!defi) return;
      setV(await api.post<PreferencesAlertes>("/v1/moi/telephone/verifier", { defi_id: defi.id, code }));
      setDefi(null);
      setNumero("");
      setInfo("Numéro vérifié. Activez les SMS d'alerte pour les recevoir.");
    });

  const oublier = () =>
    faire("oublier", async () => {
      setV(await api.delete<PreferencesAlertes>("/v1/moi/telephone"));
      setInfo("Numéro oublié : plus aucun SMS ne part vers lui.");
    });

  const smsPossible = !!v && v.droit && v.sms_disponible;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Mes notifications</h1>
          <p>
            Comment les alertes vous joignent · <Link href="/alertes">Alertes</Link>
          </p>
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

      {v ? (
        <div className="dm-g" key="notifications">
          <section className="pn" data-push>
            <header className="pn-t">
              <Icone nom="smartphone" />
              <b>Notifications push</b>
              <span className="pn-d">{v.telephones_push ? `${v.telephones_push} téléphone${v.telephones_push > 1 ? "s" : ""} lié${v.telephones_push > 1 ? "s" : ""}` : "aucun téléphone lié"}</span>
            </header>
            <div className="pn-c">
              <Case data="push" coche={v.push} disabled={occupe === "push"} onChange={(x) => regler("push", x)}>
                <b>Alertes sur mes téléphones liés</b>
                <small>
                  Une alerte qui s&apos;ouvre, s&apos;aggrave ou se réveille. Les ordres qui attendent votre signature vous sont toujours signalés.
                  {v.telephones_push ? "" : " Liez un téléphone depuis Appareils pour les recevoir."}
                </small>
              </Case>
            </div>
          </section>

          <section className="pn" data-sms={smsPossible ? "possible" : v.droit ? "indisponible" : "hors-formule"}>
            <header className="pn-t">
              <Icone nom="message-square-text" />
              <b>SMS des pannes</b>
              <span className="pn-d">{v.sms ? "actifs" : "inactifs"}</span>
            </header>
            <div className="pn-c">
              {!v.droit ? (
                <p className="gc-p" data-hors-formule>
                  Les alertes par SMS viennent avec Équipe (formule actuelle : {v.formule}). <Link href="/formule">Voir la formule</Link>
                </p>
              ) : !v.sms_disponible ? (
                <p className="gc-p ambre" data-indisponible>
                  Le SMS n&apos;est pas configuré sur ce serveur : aucun SMS ne peut partir. Les notifications push restent disponibles.
                </p>
              ) : (
                <p className="gc-p">
                  Seules les pannes (service qui ne répond plus, agent muet) d&apos;un environnement de production partent par SMS, une fois par alerte. Le texte est
                  fixe : « une panne est ouverte dans votre espace », sans nom, sans lien. Au plus {v.limites.membre_heure} par heure et {v.limites.membre_jour} par
                  jour pour vous.
                </p>
              )}

              {v.telephone ? (
                <div className="gc-kv">
                  <span>Numéro vérifié</span>
                  <span className="mono" data-numero>
                    {v.telephone.numero}
                    {v.telephone.verifie_le ? <span className="t3"> · le {jour(v.telephone.verifie_le)}</span> : null}
                  </span>
                </div>
              ) : null}

              {smsPossible || v.telephone ? (
                <Case data="sms" coche={v.sms} disabled={!smsPossible || !v.telephone || occupe === "sms"} onChange={(x) => regler("sms", x)}>
                  <b>Recevoir les pannes par SMS</b>
                  <small>{v.telephone ? `Au ${v.telephone.numero}.` : "Vérifiez d'abord un numéro."}</small>
                </Case>
              ) : null}

              {smsPossible ? (
                <form className="nt-f" onSubmit={(e) => (e.preventDefault(), defi ? verifier() : demander())}>
                  {!defi ? (
                    <div className="ch">
                      <label htmlFor="nt-numero">{v.telephone ? "Changer de numéro" : "Numéro de téléphone"}</label>
                      <div className="dm-f">
                        <div className="in-f mono">
                          <input id="nt-numero" inputMode="tel" autoComplete="tel" value={numero} onChange={(e) => setNumero(e.target.value)} placeholder="+224 621 00 00 00" />
                        </div>
                        <button type="submit" className="bt bleu" disabled={!numero.trim() || !!occupe} data-envoyer-code>
                          <Icone nom="send" />
                          {occupe === "code" ? "Envoi…" : "Recevoir un code"}
                        </button>
                      </div>
                      <p className="gc-p t3">Au format international. Le numéro n&apos;est gardé qu&apos;une fois le code rendu.</p>
                    </div>
                  ) : (
                    <div className="ch">
                      <label htmlFor="nt-code">Code reçu au {defi.numero}</label>
                      <div className="dm-f">
                        <div className="in-f mono">
                          <input id="nt-code" inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
                        </div>
                        <button type="submit" className="bt bleu" disabled={code.length < 4 || !!occupe} data-verifier-code>
                          <Icone nom="check" />
                          {occupe === "verifier" ? "Vérification…" : "Vérifier"}
                        </button>
                        <button type="button" className="bt sec" onClick={() => setDefi(null)} disabled={!!occupe}>
                          Annuler
                        </button>
                      </div>
                    </div>
                  )}
                </form>
              ) : null}

              {v.telephone ? (
                <div className="gc-bts">
                  <span>
                    <button type="button" className="bt disc" onClick={oublier} disabled={!!occupe} data-oublier>
                      Oublier ce numéro
                    </button>
                  </span>
                </div>
              ) : null}
            </div>
            {v.envois.length ? (
              <div className="pn-c" data-envois>
                <div className="lb">Derniers SMS</div>
                <ul className="nt-l">
                  {v.envois.map((x, i) => (
                    <li key={i} data-envoi={x.statut}>
                      <span className="mono t3">{jour(x.at)}</span>
                      <span>{x.genre === "code" ? "code de vérification" : "alerte"}</span>
                      <span className="mono">{x.numero}</span>
                      <Etat ton={STATUT[x.statut]?.[1] ?? ""}>{STATUT[x.statut]?.[0] ?? x.statut}</Etat>
                      {x.detail ? <span className="t3">{x.detail}</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
        </div>
      ) : (
        // Squelette : les deux panneaux, à leur place (remplacés sans rien pousser à l'arrivée).
        <div className="dm-g" key="attente">
          <PanneauAttente titre="Notifications push" icone="smartphone" lignes={2} />
          <PanneauAttente titre="SMS des pannes" icone="message-square-text" lignes={5} />
        </div>
      )}
    </>
  );
}
