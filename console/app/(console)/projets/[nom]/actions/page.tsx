"use client";
// Actions du projet (planche v8 : C:projet-actions, C:preparer, C:preparer-erreur, C:preparer-relire).
//
// Le formulaire est GÉNÉRÉ depuis la déclaration que l'agent a lue dans kantama.yaml : aucun écran
// n'est écrit à la main par action. Une fois préparé, l'ordre s'ouvre directement à la relecture.

import { useParams, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { Enclos } from "@/components/marque";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import { api, ErreurApi, type Declaration, type OrdreVue, type ProjetVue } from "@/lib/api";
import { consigneGarde, type Garde } from "@/lib/observation";
import { useFlux } from "@/lib/flux";
import { commandeAffichee, ilYA, LIBELLES_STATUT, estProduction, politiqueAgent } from "@/lib/ordre";
import "./actions.css";
import "../projet.css";
import { useSousMenu } from "@/components/projet/SousMenu";
import { aide, type Saisie, valeurInitiale, valider } from "./validation";

function Signatures({ niveau }: { niveau: Declaration["level"] }) {
  return (
    <span className="gb-sig">
      <span className="ac-s" title={niveau === "double" ? "2 appareils" : "1 signature"} aria-label={niveau === "double" ? "2 appareils" : "1 signature"}>
        <Enclos taille={12} etat="vous" />
        {niveau === "double" ? <Enclos taille={12} etat="vous" /> : null}
      </span>
    </span>
  );
}

/** Lot J : procédures (page Procédures) et annulation d'un ordre planifié (son tiroir) ne se préparent pas ici. */
function avecSaPage(id: string): boolean {
  return id === "core.procedure.run" || id === "core.schedule.cancel";
}

function envsDe(d: Declaration, p: ProjetVue): string[] {
  return d.environments?.length ? d.environments.filter((e) => p.environnements.includes(e)) : p.environnements;
}

const COURT: Partial<Record<OrdreVue["statut"], string>> = { accepted: "Accepté", refused: "Refusé", succeeded: "Exécuté", failed: "Échec" };

/** Dernier ordre de l'action parvenu à l'agent : son statut (reçu ou résultat signé), cliquable. */
function DernierUsage({ o, onOuvrir }: { o?: OrdreVue; onOuvrir: (o: OrdreVue) => void }) {
  if (!o) return <>jamais</>;
  const ok = o.statut === "succeeded" || o.statut === "accepted";
  const ko = o.statut === "failed" || o.statut === "refused";
  const code = o.resultat?.exit_code;
  return (
    <button
      type="button"
      className="ac-der"
      title={o.resultat?.reason ?? o.recu?.reason ?? undefined}
      onClick={(e) => {
        e.stopPropagation();
        onOuvrir(o);
      }}
    >
      <span className={ko ? "ac-ko" : ok ? "" : "t3"} title={`${COURT[o.statut] ?? LIBELLES_STATUT[o.statut]}${code != null ? ` · code ${code}` : ""}`}>
        {ilYA(o.cree_le)}
        {ko ? ` · ${(COURT[o.statut] ?? LIBELLES_STATUT[o.statut]).toLowerCase()}` : ""}
      </span>
    </button>
  );
}

function Table({ titre, droite, actions, p, dernier, choisie, onChoisir, onPreparer, onOuvrir }: {
  titre: string; droite: string; actions: Declaration[]; p: ProjetVue; dernier: Record<string, OrdreVue>; choisie: string | null;
  onChoisir: (id: string) => void; onPreparer: (d: Declaration) => void; onOuvrir: (o: OrdreVue) => void;
}) {
  return (
    <section className="pn gb-pl">
      <header className="pn-t">
        <b>{titre}</b>
        <span className="pn-d">{droite}</span>
      </header>
      <div className="pn-c">
        <table className="tb gb-act">
          <thead>
            <tr>
              <th>Action</th>
              <th>Service</th>
              <th>Signatures</th>
              <th>Irréversible</th>
              <th>Dernier usage</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {actions.map((d) => (
              <tr key={d.id} className={choisie === d.id ? "ac-sel" : undefined} onClick={() => onChoisir(d.id)}>
                <td>
                  <b className="gb-an">{d.label || d.id}</b>
                  <span className="mono t4 gb-ai">{d.id}</span>
                </td>
                <td className="mono t3">{d.service ?? "—"}</td>
                <td>
                  <Signatures niveau={d.level} />
                </td>
                <td className={d.irreversible ? "ambre" : "t4"} title={`environnements : ${envsDe(d, p).join(", ") || "aucun"}`}>
                  {d.irreversible ? "irréversible" : "non"}
                </td>
                <td className="t3">
                  <DernierUsage o={dernier[d.id]} onOuvrir={onOuvrir} />
                </td>
                <td>
                  <button
                    type="button"
                    className="bt sec"
                    disabled={envsDe(d, p).length === 0}
                    onClick={(e) => {
                      e.stopPropagation();
                      onPreparer(d);
                    }}
                  >
                    Préparer
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Declaree({ d }: { d: Declaration }) {
  const k = (t: string) => <span className="k">{t}</span>;
  return (
    <section className="pn gb-pl">
      <header className="pn-t">
        <b>{d.id}</b>
        <span className="pn-d">
          <span className="mono">reçue de l&apos;agent</span>
        </span>
      </header>
      <div className="pn-c">
        <pre className="gb-code">
          {k(`${d.id}:`)}
          {"\n  "}
          {k("label:")} {d.label}
          {d.description ? (
            <>
              {"\n  "}
              {k("description:")} {d.description}
            </>
          ) : null}
          {d.service ? (
            <>
              {"\n  "}
              {k("service:")} {d.service}
            </>
          ) : null}
          {d.command?.length ? (
            <>
              {"\n  "}
              {k("command:")} [{d.command.join(", ")}]
            </>
          ) : null}
          {"\n  "}
          {k("level:")} {d.level}
          {"\n  "}
          {k("environments:")} [{(d.environments ?? []).join(", ")}]
          {d.irreversible ? (
            <>
              {"\n  "}
              {k("irreversible:")} oui
            </>
          ) : null}
          {d.params.length ? (
            <>
              {"\n  "}
              {k("params:")}
              {d.params.map((p) => (
                <span key={p.name}>
                  {"\n    - "}
                  {k("name:")} {p.name} {`{ type: ${p.type}${p.required ? ", required" : ""}${p.min != null ? `, min: ${p.min}` : ""}${p.max != null ? `, max: ${p.max}` : ""}${p.max_length ? `, max_length: ${p.max_length}` : ""}${p.pattern ? `, pattern: ${p.pattern}` : ""}${p.choices?.length ? `, choices: [${p.choices.join(", ")}]` : ""} }`}
                  {p.unusual ? (
                    <>
                      {"\n      "}
                      {k("unusual:")} {`{ ${[p.unusual.above != null ? `above: ${p.unusual.above}` : "", p.unusual.times_average ? `times_average: ${p.unusual.times_average}` : "", p.unusual.unit ? `unit: ${p.unusual.unit}` : ""].filter(Boolean).join(", ")} }`}
                    </>
                  ) : null}
                </span>
              ))}
            </>
          ) : null}
        </pre>
        <p className="gb-nt">
          <Icone nom="info" />
          Le formulaire, le niveau de signature et la garde sont générés depuis cette déclaration. L&apos;agent revérifie tout contre son propre kantama.yaml.
        </p>
      </div>
    </section>
  );
}

function Preparer({ d, p, onFermer, onPrepare, initiales = {} }: { d: Declaration; p: ProjetVue; onFermer: () => void; onPrepare: (o: OrdreVue) => void; initiales?: Record<string, string> }) {
  const envs = envsDe(d, p);
  const [env, setEnv] = useState(() => envs.find((e) => !estProduction(e)) ?? envs[0]);
  const [saisie, setSaisie] = useState<Saisie>(() => Object.fromEntries(d.params.map((x) => [x.name, initiales[x.name] ?? valeurInitiale(x)])));
  // Écrans fidèles (C:relire-coche) : garde « montant inhabituel ». Au-delà, la case fait partie de l'ordre signé.
  const [gardeServeur, setGardeServeur] = useState<Garde | null>(null);
  const [erreurs, setErreurs] = useState<Record<string, string>>({});
  const [erreur, setErreur] = useState<string | null>(null);
  const [enCours, setEnCours] = useState(false);
  const [valeurs, erreursVives] = valider(d, saisie);
  // Planche C:preparer-erreur : le motif est vérifié dès la saisie, avant toute signature.
  const [touches, setTouches] = useState<Set<string>>(() => new Set(Object.keys(initiales)));
  const erreurDe = (nomP: string) => erreurs[nomP] ?? (touches.has(nomP) ? erreursVives[nomP] : undefined);
  const aCorriger = d.params.filter((x) => erreurDe(x.name)).length;
  const gardes: Garde[] = d.params.flatMap((x) => {
    const v = Number(saisie[x.name]);
    const u = x.unusual;
    if (!u || saisie[x.name] === "" || !Number.isInteger(v)) return [];
    if (u.above !== undefined && v > u.above) return [{ param: x.name, libelle: x.label ?? x.name, valeur: v, unite: u.unit ?? "", seuil: u.above, raison: "seuil" as const }];
    if (gardeServeur?.param === x.name && gardeServeur.valeur === v) return [gardeServeur];
    return [];
  });

  useEffect(() => {
    const echap = (e: KeyboardEvent) => e.key === "Escape" && !enCours && onFermer();
    document.addEventListener("keydown", echap);
    return () => document.removeEventListener("keydown", echap);
  }, [onFermer, enCours]);

  async function envoyer(e: React.FormEvent) {
    e.preventDefault();
    setErreur(null);
    const [v, errs] = valider(d, saisie);
    setErreurs(errs);
    if (Object.keys(errs).length) return;
    setEnCours(true);
    try {
      const o = await api.post<OrdreVue>("/v1/ordres/preparation", { projet: p.nom, env, action: d.id, params: v });
      onPrepare(o);
    } catch (err) {
      if (err instanceof ErreurApi && err.detail?.garde) {
        setGardeServeur(err.detail.garde as Garde);
        setEnCours(false);
        return;
      }
      if (err instanceof ErreurApi && err.champ) setErreurs({ [err.champ]: err.message.replace(/^[^:]+ : /, "") });
      else setErreur(err instanceof Error ? err.message : "Préparation impossible.");
      setEnCours(false);
    }
  }

  const commande = commandeAffichee(d.command, valeurs);
  const fixes = commande.filter((m, i) => !d.command?.[i]?.includes("{") && !(m.startsWith("-") && d.command?.[i + 1]?.includes("{")));

  return (
    <>
      <div className="vl" onClick={() => !enCours && onFermer()} aria-hidden="true" />
      <aside className="ti" style={{ width: 500 }} role="dialog" aria-modal="true" aria-labelledby="pr-titre">
        <form className="ac-form" onSubmit={envoyer} noValidate style={{ display: "contents" }}>
          <div className="ti-h">
            <span className="gb-ti">
              <Icone nom="zap" />
            </span>
            <div className="ti-ht">
              <span className="t3">Préparer une action</span>
              <h2 id="pr-titre">{d.label || d.id}</h2>
              <span className="pas">
                <span className="pa">{d.id}</span>
                {d.service ? (
                  <span className="pa">
                    <Icone nom="box" />
                    {d.service}
                  </span>
                ) : null}
                {d.irreversible ? (
                  <span className="pa">
                    <Icone nom="alert-triangle" />
                    irréversible
                  </span>
                ) : null}
              </span>
            </div>
            <button type="button" className="dt-x" onClick={onFermer} aria-label="Fermer" disabled={enCours}>
              <Icone nom="x" />
            </button>
          </div>
          <div className="ti-c">
            {d.description ? <p className="gc-p">{d.description}</p> : null}
            <div className="ch">
              <label id="pr-env">Environnement</label>
              <div className="gb-seg" role="radiogroup" aria-labelledby="pr-env">
                {envs.map((e) => (
                  <button key={e} type="button" role="radio" aria-checked={env === e} className={env === e ? "on" : ""} onClick={() => setEnv(e)}>
                    {estProduction(e) ? <Icone nom="lock" /> : null}
                    {e} · {(d.levels?.[e] ?? d.level) === "double" ? "2 signatures" : "1"}
                  </button>
                ))}
              </div>
            </div>
            {d.params.map((x) => {
              const id = `pr-${x.name}`;
              const err = erreurDe(x.name);
              const v = saisie[x.name];
              const maj = (nv: string | boolean) => {
                setSaisie((s) => ({ ...s, [x.name]: nv }));
                setTouches((t) => new Set(t).add(x.name));
                if (err) setErreurs(({ [x.name]: _, ...reste }) => reste);
              };
              if (x.type === "bool") {
                return (
                  <label key={x.name} className="gb-cb">
                    <input type="checkbox" checked={v === true} onChange={(e) => maj(e.target.checked)} />
                    <span className={`cb${v === true ? " on" : ""}`}>{v === true ? <Icone nom="check" /> : null}</span>
                    {x.label ?? x.name}
                  </label>
                );
              }
              return (
                <div className="ch" key={x.name}>
                  <label htmlFor={id}>
                    {x.label ?? x.name}
                    {x.required ? <span className="t4"> *</span> : null}
                  </label>
                  <div className={`in-f${x.type === "int" ? " mono" : ""}${err ? " err" : ""}`}>
                    {x.type === "int" ? <Icone nom="hash" /> : null}
                    {x.type === "choice" ? (
                      <select id={id} value={typeof v === "string" ? v : ""} onChange={(e) => maj(e.target.value)} aria-invalid={!!err} aria-describedby={`${id}-a`}>
                        {!x.required || !(x.choices ?? []).includes(String(v)) ? <option value="">{x.required ? "Choisir…" : "—"}</option> : null}
                        {(x.choices ?? []).map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id={id}
                        value={typeof v === "string" ? v : ""}
                        onChange={(e) => maj(e.target.value)}
                        inputMode={x.type === "int" ? "numeric" : undefined}
                        maxLength={x.max_length || undefined}
                        aria-invalid={!!err}
                        aria-describedby={`${id}-a`}
                        autoComplete="off"
                        spellCheck={false}
                      />
                    )}
                  </div>
                  <small id={`${id}-a`} className={err ? "err" : undefined}>
                    {err ?? aide(x)}
                  </small>
                </div>
              );
            })}
            {gardes.map((g) => (
              <div className="k-garde" key={g.param}>
                <b>Garde « montant inhabituel »</b>
                <p>{consigneGarde(g, d.label || d.id, p.nom)}</p>

              </div>
            ))}
            {d.command?.length ? (
              <>
                <div className="lb">Commande qui sera signée</div>
                <div className="cmd">
                  <div>
                    <span className="t5">$</span> {fixes.join(" ")}
                  </div>
                  {d.command.map((m, i) =>
                    m.includes("{") ? (
                      <div className="cmd-p" key={i}>
                        <span>{d.command![i - 1]?.startsWith("-") ? d.command![i - 1] : "·"}</span>
                        <b>{commande[i]}</b>
                      </div>
                    ) : null,
                  )}
                </div>
              </>
            ) : null}
            <p className="gb-nt">
              <Icone nom="file-check" />
              Formulaire généré depuis kantama.yaml ({d.id}). Rien n&apos;est envoyé à l&apos;agent avant votre signature.
            </p>
            {erreur ? (
              <p className="k-err" role="alert">
                <Icone nom="alert-triangle" />
                {erreur}
              </p>
            ) : null}
          </div>
          <div className="ti-f">
            <button type="button" className="bt sec grand" onClick={onFermer} disabled={enCours}>
              Annuler
            </button>
            <button type="submit" className="bt sec-bleu grand deux-tiers" disabled={enCours || !env || aCorriger > 0}>
              {aCorriger ? <Icone nom="info" /> : <Enclos taille={14} etat="vous" />}
              {enCours ? "Préparation…" : aCorriger ? `${aCorriger} champ${aCorriger > 1 ? "s" : ""} à corriger` : "Préparer l'ordre"}
            </button>
          </div>
        </form>
      </aside>
    </>
  );
}

export default function Actions() {
  const nom = decodeURIComponent(String(useParams<{ nom: string }>().nom));
  const [p, setP] = useState<ProjetVue | null>(null);
  const [ordres, setOrdres] = useState<OrdreVue[]>([]);
  const [erreur, setErreur] = useState<string | null>(null);
  const [choisie, setChoisie] = useState<string | null>(null);
  const [prep, setPrep] = useState<Declaration | null>(null);
  const [ordre, setOrdre] = useState<OrdreVue | null>(null);
  // Écrans fidèles : « Préparer » depuis l'architecture ou une ligne de journal (?preparer=<id>&<param>=<valeur>).
  const q = useSearchParams();
  const aPreparer = q.get("preparer");
  const initiales = useMemo(() => Object.fromEntries([...q.entries()].filter(([k]) => k !== "preparer")), [q]);
  const [ouvertDepuisLien, setOuvertDepuisLien] = useState<string | null>(null);

  const recharger = useCallback(async () => {
    try {
      const [projet, o] = await Promise.all([api.get<ProjetVue>(`/v1/projets/${encodeURIComponent(nom)}`), api.get<OrdreVue[]>("/v1/ordres")]);
      setP(projet);
      setOrdres(o.filter((x) => x.projet === nom));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof ErreurApi && e.statut === 404 ? `Projet « ${nom} » inconnu dans cet espace.` : e instanceof Error ? e.message : "Actions illisibles.");
    }
  }, [nom]);

  useEffect(() => {
    recharger();
  }, [recharger]);

  useFlux((e) => {
    // ordre.recu_agent (reçu) et ordre.execute (résultat signé) mettent à jour la colonne « Dernier usage ».
    if (e.type.startsWith("agent.") || e.type.startsWith("ordre.")) recharger();
  });

  useEffect(() => {
    if (!p || !aPreparer || ouvertDepuisLien === aPreparer || p.agent?.statut !== "approved") return;
    const d = p.actions.find((x) => x.id === aPreparer);
    if (d) {
      setOuvertDepuisLien(aPreparer);
      setChoisie(d.id);
      setPrep(d);
    }
  }, [p, aPreparer, ouvertDepuisLien]);

  const base = `/projets/${encodeURIComponent(nom)}`;
  useSousMenu("actions", [
    {
      groupe: "kantama.yaml",
      items: (p?.actions ?? []).filter((x) => !x.id.startsWith("core.")).map((x) => ({ nom: x.id, href: `${base}/actions?voir=${encodeURIComponent(x.id)}`, actif: x.id === choisie })),
    },
    {
      groupe: "Socle",
      items: (p?.actions ?? []).filter((x) => x.id.startsWith("core.") && x.id !== "core.secrets.apply" && !politiqueAgent(x.id) && !avecSaPage(x.id)).map((x) => ({ nom: x.id, href: `${base}/actions?voir=${encodeURIComponent(x.id)}`, actif: x.id === choisie })),
    },
  ], !!p);
  const voir = q.get("voir");
  useEffect(() => {
    if (voir) setChoisie(voir);
  }, [voir]);

  // Dernier ordre de chaque action parvenu à l'agent (accepté, refusé, exécuté ou en échec).
  const dernier = useMemo(() => {
    const r: Record<string, OrdreVue> = {};
    const vus = new Set(["accepted", "refused", "succeeded", "failed"]);
    for (const o of ordres) if (vus.has(o.statut) && (!r[o.action] || o.cree_le > r[o.action].cree_le)) r[o.action] = o;
    return r;
  }, [ordres]);

  const ouvrirOrdre = useCallback(async (o: OrdreVue) => {
    try {
      setOrdre(await api.get<OrdreVue>(`/v1/ordres/${encodeURIComponent(o.id)}`));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Ordre illisible.");
    }
  }, []);

  const fermerOrdre = useCallback(() => {
    setOrdre(null);
    recharger();
  }, [recharger]);

  if (!p) {
    return (
      <>
        <div className="tt">
          <div>
            <h1>Actions</h1>
            <p>{nom}</p>
          </div>
        </div>
        {erreur ? (
          <p className="k-err" role="alert">
            <Icone nom="alert-triangle" />
            {erreur}
          </p>
        ) : (
          <div className="k-pouls" style={{ height: 200, borderRadius: 8, background: "var(--n2)" }} />
        )}
      </>
    );
  }

  const declarees = p.actions.filter((a) => !a.id.startsWith("core."));
  // core.secrets.apply se prépare depuis la page Variables : l'ordre y porte l'empreinte d'un lot chiffré.
  // Lot I : gel et politique de l'agent se préparent depuis l'écran Politiques (dates, pièce jointe, formule).
  const socle = p.actions.filter((a) => a.id.startsWith("core.") && a.id !== "core.secrets.apply" && !politiqueAgent(a.id) && !avecSaPage(a.id));
  const detail = p.actions.find((a) => a.id === choisie) ?? declarees[0] ?? socle[0];
  const agentPret = p.agent?.statut === "approved";

  return (
    <>
      <div className="tt">
        <div>
          <h1>Actions</h1>
          <p>
            Lues dans kantama.yaml par l&apos;agent · {declarees.length} déclarée{declarees.length > 1 ? "s" : ""}
            {socle.length ? ` + ${socle.length} du socle` : ""}
          </p>
        </div>
      </div>

      {!agentPret ? (
        <div className="gb-ban">
          <Icone nom="unplug" />
          <div>
            <b>{p.agent ? "L'agent de ce projet n'est pas approuvé" : "Ce projet n'a pas d'agent"}</b>
            <p>Un ordre ne peut être préparé que pour un agent approuvé : c&apos;est lui qui vérifiera la signature.</p>
          </div>
        </div>
      ) : null}
      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      {p.actions.length === 0 ? (
        <section className="pn">
          <header className="pn-t">
            <b>Aucune action déclarée</b>
          </header>
          <div className="pn-c">
            <p className="gc-p">
              L&apos;agent n&apos;a annoncé aucune action. Déclarez-les dans la section <span className="mono">actions</span> du kantama.yaml du serveur : l&apos;agent n&apos;exécute
              que cette liste fermée.
            </p>
          </div>
        </section>
      ) : (
        <div className="gb-g3">
          <div className="gb-col">
            {declarees.length ? (
              <Table titre="Déclarées dans kantama.yaml" droite={p.manifeste_sha256 ? `manifeste ${p.manifeste_sha256.slice(0, 12)}…` : ""} actions={declarees} p={p} dernier={dernier}
                choisie={detail?.id ?? null} onChoisir={setChoisie} onPreparer={agentPret ? setPrep : () => undefined} onOuvrir={ouvrirOrdre} />
            ) : null}
            {socle.length ? (
              <Table titre="Socle Kantama" droite="communes à tous les projets" actions={socle} p={p} dernier={dernier} choisie={detail?.id ?? null} onChoisir={setChoisie}
                onPreparer={agentPret ? setPrep : () => undefined} onOuvrir={ouvrirOrdre} />
            ) : null}
          </div>
          {detail ? <Declaree d={detail} /> : null}
        </div>
      )}

      {prep ? (
        <Preparer
          d={prep}
          p={p}
          initiales={prep.id === aPreparer ? initiales : {}}
          onFermer={() => setPrep(null)}
          onPrepare={(o) => {
            setPrep(null);
            setOrdre(o);
          }}
        />
      ) : null}
      {ordre ? <TiroirOrdre ordre={ordre} onFermer={fermerOrdre} /> : null}
    </>
  );
}
