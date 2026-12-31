"use client";
// Alertes (planche v8 : C:alertes ; ton de M:alertes et M:alerte-detail). Règles évaluées par le central
// à partir des mesures de l'agent ; une alerte ne déclenche jamais d'ordre : agir reste une signature.

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Icone } from "@/components/Icone";
import { Expliquer } from "@/components/Expliquer";
import { Graphe, Periode } from "@/components/planche";
import { useSession } from "@/components/session";
import { api, type AlerteVue, type CompteAlertes, type Regles, type SondeVue, type Surveillance } from "@/lib/api";
import { useFlux } from "@/lib/flux";
import { date, heure } from "@/lib/ordre";
import { CAUSES } from "../activite/libelles";
import "./alertes.css";

type Liste = { alertes: AlerteVue[]; compte: CompteAlertes; regles: Regles };

const SOMMEILS: [number, string][] = [
  [3600, "1 h"],
  [4 * 3600, "4 h"],
  [24 * 3600, "24 h"],
  [7 * 24 * 3600, "7 j"],
];

function duree(s: number): string {
  if (s < 60) return `${Math.max(0, Math.round(s))} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${String(Math.round((s % 3600) / 60)).padStart(2, "0")}`;
  return `${Math.round(s / 86400)} j`;
}

function condition(a: AlerteVue, r: Regles | undefined): string {
  if (a.etat === "resolue") return `${CAUSES[a.cause ?? ""] ?? a.cause ?? "résolue"} · ${a.detail}`;
  if (!r) return a.detail;
  switch (a.regle) {
    case "sonde":
      return `sonde · seuil ${r.sonde_echecs} échecs de suite · relevé : ${a.detail}`;
    case "agent":
      return `aucun battement depuis plus de ${r.muet_s} s`;
    case "certificat":
      return `échéance ≤ ${r.cert_alerte_j} j (alerte), ≤ ${r.cert_panne_j} j (panne) · ${a.detail}`;
    case "execution":
      return `résultat signé « échec » · ${a.detail}`;
    case "sauvegarde":
      return `sauvegarde en échec ou en retard (alerte), restauration d'essai en échec (panne) · ${a.detail}`;
    case "tache":
      return `aucune fin attendue reçue (alerte) ou échec signalé (panne) · ${a.detail}`;
    case "erreur":
      return `nouvelle erreur, erreur revenue (alerte), recrudescence (panne) · ${a.detail}`;
    case "gel":
      return `fin d'un gel annoncée par l'agent · ${a.detail}`;
    case "derive":
      return `écart signé par l'agent entre l'état signé et l'état réel (alerte ; panne pour sa liste de confiance ou sa politique) · ${a.detail}`;
    case "budget":
      return `seuil d'un budget de coûts franchi dans le mois (alerte ; panne au dépassement si le budget le demande) · ${a.detail}`;
    case "anomalie_cout":
      return `coût lu par API en forte hausse d'un jour à l'autre · ${a.detail}`;
    case "securite":
      return `relevé de l'agent : mises à jour de sécurité en attente, redémarrage requis depuis 7 jours, ou root par mot de passe · ${a.detail}`;
    case "dns":
      return `résolution faite par le serveur différente de l'attente déclarée (ou impossible) · ${a.detail}`;
    case "faille":
      return `analyse de sécurité faite par l'agent : faille critique ou secret absent de l'analyse précédente · ${a.detail}`;
    case "ci":
      return `vérifications GitHub du dernier commit de la branche suivie, lues par l'agent · ${a.detail}`;
    case "fumee":
      return `tests de fumée lancés par l'agent depuis le serveur, juste après le déploiement · ${a.detail}`;
    case "sonde_externe":
      return `adresse publique interrogée par Kantama depuis Internet : panne après 2 échecs de suite ; certificat vu de l'extérieur ≤ ${r.cert_alerte_j} j · ${a.detail}`;
  }
}

function queFaire(a: AlerteVue): string {
  switch (a.regle) {
    case "sonde":
      return `La sonde échoue depuis ${heure(a.ouverte_le)} (${a.detail}). Vérifiez le service ; un redémarrage ou une action se prépare dans Actions et ne part qu'une fois signé. L'alerte se résout d'elle-même à la première mesure saine.`;
    case "agent":
      return "L'agent ne bat plus : aucun ordre ne peut être exécuté ni aucune sonde mesurée tant qu'il ne revient pas. Vérifiez le serveur et le service kantama-agent ; l'alerte se résout à sa reconnexion.";
    case "certificat":
      return "Avec deploy.tls, kamal-proxy renouvelle le certificat seul : vérifiez que le domaine pointe vers ce serveur et que le port 80 est joignable. L'alerte se résout au prochain relevé d'un certificat valide.";
    case "execution":
      return "Le résultat signé par l'agent indique un échec. Relisez-le dans Activité, puis préparez l'ordre à nouveau si besoin : une exécution réussie de la même action au même endroit résout l'alerte.";
    case "sauvegarde":
      return "Ouvrez la page Sauvegardes du projet : une sauvegarde ou un essai de restauration se lance par un ordre signé. Une sauvegarde (ou un essai) réussie résout l'alerte.";
    case "tache":
      return "L'application n'a pas signalé la fin attendue, ou a signalé un échec. Vérifiez la tâche sur le serveur ; le prochain signal de réussite résout l'alerte.";
    case "erreur":
      return "Ouvrez la page Erreurs du projet pour lire la pile d'appels. Marquer l'erreur résolue (ou ignorée) clôt l'alerte ; si elle revient, une nouvelle alerte s'ouvre.";
    case "gel":
      return "Le gel a pris fin : l'agent accepte de nouveau les ordres dans cet environnement, selon le reste de sa politique (écran Politiques).";
    case "derive":
      return "Ouvrez l'écran Dérive du projet : l'état signé et l'état observé par l'agent, côte à côte. Reprenez l'état signé (un ordre à signer), corrigez sur le serveur, ou acceptez l'état observé comme nouvelle référence (deux appareils). L'alerte se résout à la fin de la dérive, signée par l'agent.";
    case "budget":
      return "Un budget n'ordonne rien et ne bloque rien. Ouvrez Coûts : la projection, ce qui compte et ce qui est hors devise, et des économies à préparer (retirer une prévisualisation, mettre un projet en pause) qui ne partent qu'une fois signées. L'alerte se ferme au seuil suivant, en fin de mois, ou si le budget change.";
    case "anomalie_cout":
      return "Relevés de l'API de facturation, sans estimation : vérifiez sur la plateforme ce qui a consommé ce jour-là. L'anomalie n'est signalée qu'une fois ; résolvez-la quand c'est compris.";
    case "securite":
      return "Ouvrez la page Serveur du projet, section Sécurité : ce que l'agent a lu sur l'hôte. Installer les mises à jour, redémarrer ou fermer l'accès root se fait sur le serveur ; l'alerte se résout au relevé suivant qui ne le montre plus.";
    case "dns":
      return "Ouvrez la page DNS du projet : la valeur attendue et ce que le serveur résout. Corrigez l'enregistrement chez votre fournisseur DNS ; l'alerte se résout à la première résolution conforme.";
    case "faille":
      return "Ouvrez la page Sécurité du code du projet. Une faille se corrige en montant le paquet à la version indiquée (puis en redéployant) ; un secret trouvé est à changer chez son fournisseur, puis à retirer du fichier. L'alerte se résout à la première analyse qui ne le montre plus.";
    case "ci":
      return "Ouvrez l'échec sur GitHub (lien de la page Procédures du projet, encart « Prochain déploiement »). Corrigez et poussez : l'alerte se résout au premier commit dont la CI passe, ou au déploiement. Aucun ordre n'est proposé tant que la CI échoue.";
    case "sonde_externe":
      return "Ouvrez la page « Vu d'Internet » du projet. Si l'agent est muet aussi, le serveur ou son réseau est sans doute coupé : vérifiez l'hébergeur. S'il est connecté, le serveur tourne mais n'est pas joignable d'Internet : vérifiez le tunnel, le DNS, le proxy ou le pare-feu. L'alerte se résout à la première mesure réussie.";
    case "fumee":
      return "Ouvrez la page Procédures du projet, encart « Tests de fumée en échec » : ce qui a échoué, et le retour arrière au commit d'avant, prêt à relire et signer. Rien ne revient en arrière tout seul. Si le problème venait d'un service qui chauffait, « Relancer les vérifications » résout l'alerte quand elles passent.";
  }
}

/** Fenêtre glissante d'une sonde : une barre par mesure, hauteur = latence, rouge = échec. */
function Mesures({ s }: { s: SondeVue }) {
  const max = Math.max(1, ...s.recentes.map((m) => m[2] ?? 0));
  return (
    <div className="al-m" role="img" aria-label={`${s.recentes.length} dernières mesures, ${s.recentes.filter((m) => !m[1]).length} en échec`}>
      {s.recentes.map((m) => (
        <i key={m[0]} className={m[1] ? "ok" : "ko"} style={{ height: m[1] ? `${Math.max(8, ((m[2] ?? 0) / max) * 100)}%` : "100%" }} title={`${heure(m[0])} · ${m[1] ? `${m[2] ?? "?"} ms` : "échec"}`} />
      ))}
    </div>
  );
}

const FENETRES: Record<string, number> = { "1 h": 3600, "6 h": 6 * 3600, "24 h": 86400, "7 j": 7 * 86400 };
type Historique = { pas: number; debut: number; fin: number; points: [number, number, number, number][] };

/** Latence de la sonde sur la fenêtre choisie (0 quand elle ne répond pas), comme le tableau de la planche. */
function Courbe({ s, fenetre, cle }: { s: SondeVue; fenetre: number; cle: number }) {
  const [h, setH] = useState<Historique | null>(null);
  useEffect(() => {
    api.get<Historique>(`/v1/sondes/${encodeURIComponent(s.id)}/historique?fenetre=${fenetre}`).then(setH, () => setH(null));
  }, [s.id, fenetre, cle]);
  const pts: [number, number, number, number][] =
    h && h.points.length >= 2 ? h.points : s.recentes.map((m) => [m[0], 1, m[1] ? 0 : 1, m[2] ?? 0] as [number, number, number, number]);
  if (pts.length < 2) return <Mesures s={s} />;
  const debut = h && h.points.length >= 2 ? h.debut : pts[0][0];
  const fin = h && h.points.length >= 2 ? h.fin : pts[pts.length - 1][0];
  const hm = new Intl.DateTimeFormat("fr-FR", fenetre > 86400 ? { day: "numeric", month: "short" } : { hour: "2-digit", minute: "2-digit" });
  const xs = [0, 0.25, 0.5, 0.75, 1].map((k) => hm.format(new Date((debut + k * (fin - debut)) * 1000)));
  return <Graphe h={90} xs={xs} series={[{ nom: `${s.service} · latence (ms)`, ton: "rouge", vals: pts.map((p) => (p[2] >= p[1] ? 0 : p[3])) }]} />;
}

function Alertes() {
  const f = useSearchParams().get("f") ?? "";
  const router = useRouter();
  const { projets } = useSession();
  const [periode, setPeriode] = useState("6 h");
  const decalage = 0;
  const [cle, setCle] = useState(0);
  const [l, setL] = useState<Liste | null>(null);
  const [resolues, setResolues] = useState<AlerteVue[] | null>(null);
  const [surv, setSurv] = useState<Surveillance | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [enCours, setEnCours] = useState<string | null>(null);
  const [choixSommeil, setChoixSommeil] = useState<string | null>(null);
  const [t, setT] = useState(() => Date.now() / 1000);

  const charger = useCallback(async () => {
    try {
      const [a, s] = await Promise.all([api.get<Liste>("/v1/alertes"), api.get<Surveillance>("/v1/surveillance")]);
      setL(a);
      setSurv(s);
      setCle((c) => c + 1);
      if (f === "resolues") setResolues((await api.get<Liste>("/v1/alertes?etat=resolues")).alertes);
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Alertes illisibles.");
    }
  }, [f]);

  useEffect(() => {
    charger();
    const i = setInterval(() => {
      setT(Date.now() / 1000);
      charger();
    }, 15000);
    const j = setInterval(() => setT(Date.now() / 1000), 1000);
    return () => {
      clearInterval(i);
      clearInterval(j);
    };
  }, [charger]);

  useFlux((e) => {
    if (e.type.startsWith("alerte.")) charger();
  });

  async function agir(a: AlerteVue, quoi: "prise" | "sommeil" | "reveil" | "resolution", duree_s?: number) {
    setEnCours(a.id);
    setErreur(null);
    try {
      await api.post(`/v1/alertes/${encodeURIComponent(a.id)}/${quoi}`, duree_s ? { duree_s } : {});
      setChoixSommeil(null);
      await charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Action impossible.");
    } finally {
      setEnCours(null);
    }
  }

  const sondes = useMemo(() => new Map((surv?.sondes ?? []).map((s) => [s.id, s])), [surv]);
  const alertes = l?.alertes ?? [];
  const ouvertes = alertes.filter((a) => a.etat === "ouverte");
  const prises = alertes.filter((a) => a.etat === "prise");
  const dormantes = alertes.filter((a) => a.etat === "sommeil");
  const sujetsEnAlerte = new Set(alertes.map((a) => String(a.donnees.sonde ?? a.donnees.hote ?? "")));
  const normales = [
    ...(surv?.sondes ?? [])
      .filter((s) => !sujetsEnAlerte.has(s.id))
      .map((s) => ({ cle: s.id, texte: `${s.projet || "?"} · ${s.service}${s.env ? ` · ${s.env}` : ""}`, etat: s.perimee ? "" : s.ok ? "ok" : "alerte", note: s.perimee ? "données datées" : "" })),
    ...(surv?.certificats ?? [])
      .filter((c) => !sujetsEnAlerte.has(c.hote) && c.gravite === null)
      .map((c) => ({ cle: c.hote, texte: `${c.projet || "?"} · certificat ${c.hote}`, etat: c.expire_le ? "ok" : "", note: c.expire_le ? `${Math.floor((c.expire_le - t) / 86400)} j` : "sans TLS" })),
  ];
  const r = l?.regles;
  const rangsSans = ["agent", "execution"].filter((g) => !alertes.some((a) => a.regle === g));

  // « Préparer « Redémarrer api » » : l'ordre core.service.restart du service de la sonde, à relire et signer.
  async function preparerRedemarrage(a: AlerteVue, service: string, env: string) {
    setEnCours(a.id);
    setErreur(null);
    try {
      const pj = projets?.find((p) => p.nom === a.projet);
      const o = await api.post<{ id: string }>("/v1/ordres/preparation", { projet: a.projet, env: env || pj?.environnements[0] || "production", action: "core.service.restart", params: { service } });
      router.push(`/alertes${f ? `?f=${f}&` : "?"}ordre=${encodeURIComponent(o.id)}`, { scroll: false });
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setEnCours(null);
    }
  }

  /** Lot D : « essai de restauration en retard » propose un ordre core.backup.test, préparé ici, à relire et signer. */
  async function preparerEssai(a: AlerteVue, prep: { projet: string; env: string; action: string; params: Record<string, unknown> }) {
    setEnCours(a.id);
    setErreur(null);
    try {
      const pj = projets?.find((p) => p.nom === prep.projet);
      const o = await api.post<{ id: string }>("/v1/ordres/preparation", { ...prep, env: prep.env || pj?.environnements[0] || "production" });
      router.push(`/alertes${f ? `?f=${f}&` : "?"}ordre=${encodeURIComponent(o.id)}`, { scroll: false });
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setEnCours(null);
    }
  }

  function ligne(a: AlerteVue) {
    const cls = a.etat === "ouverte" ? a.gravite : a.etat === "prise" ? "alerte" : "n";
    const libelle = a.etat === "ouverte" ? (a.gravite === "panne" ? "En panne" : "En alerte") : a.etat === "prise" ? "Pris en main" : a.etat === "sommeil" ? "En sommeil" : "Résolue";
    const depuis =
      a.etat === "resolue"
        ? `résolue le ${date(a.resolue_le)}`
        : a.etat === "sommeil"
          ? a.donnees?.entretien
            ? `ouverte pendant un entretien · réveil à ${heure(a.sommeil_jusqua).slice(0, 5)} si elle dure`
            : `réveil à ${heure(a.sommeil_jusqua).slice(0, 5)} ou si elle s'aggrave`
          : a.etat === "prise"
            ? `depuis ${heure(a.ouverte_le).slice(0, 5)} · ${a.prise_par ?? ""}`
            : `depuis ${heure(a.ouverte_le).slice(0, 5)} · ${duree(t - a.ouverte_le)}`;
    const occupe = enCours === a.id;
    const sommeil =
      choixSommeil === a.id ? (
        <>
          {SOMMEILS.map(([s, txt]) => (
            <button key={s} type="button" className="bt disc" disabled={occupe} onClick={() => agir(a, "sommeil", s)}>
              {txt}
            </button>
          ))}
          <button type="button" className="bt disc" onClick={() => setChoixSommeil(null)}>
            Annuler
          </button>
        </>
      ) : (
        <button type="button" className="bt disc" disabled={occupe} onClick={() => setChoixSommeil(a.id)}>
          Mettre en sommeil
        </button>
      );
    const sd = typeof a.donnees.sonde === "string" ? sondes.get(a.donnees.sonde) : undefined;
    const agirProjet =
      a.projet && a.regle === "sonde" && sd ? (
        <button type="button" className="bt sec-bleu" disabled={occupe} onClick={() => preparerRedemarrage(a, sd.service, sd.env)}>
          Préparer « Redémarrer {sd.service} »
        </button>
      ) : a.regle === "budget" || a.regle === "anomalie_cout" ? (
        <Link className="bt sec-bleu" href={`/couts${typeof a.donnees.budget === "string" ? `#budget-${a.donnees.budget}` : "#budgets"}`} data-voir-budget>
          Voir les budgets
        </Link>
      ) : a.projet && a.regle === "execution" ? (
        <Link className="bt sec-bleu" href={`/projets/${encodeURIComponent(a.projet)}/actions`}>
          Préparer une action
        </Link>
      ) : null;
    const prep = a.donnees.preparer as { projet: string; env: string; action: string; params: Record<string, unknown> } | undefined;
    const essai =
      a.regle === "sauvegarde" && prep && a.etat !== "resolue" ? (
        <button type="button" className="bt sec-bleu" disabled={occupe} onClick={() => preparerEssai(a, prep)} data-preparer-essai>
          <Icone nom="flask-conical" />
          Préparer l&apos;essai
        </button>
      ) : null;
    let boutons: React.ReactNode = null;
    if (a.etat === "ouverte")
      boutons = (
        <>
          {essai}
          {a.regle === "budget" || a.regle === "anomalie_cout" ? agirProjet : null}
          <button type="button" className="bt sec" disabled={occupe} onClick={() => agir(a, "prise")}>
            Prendre en main
          </button>
          {sommeil}
        </>
      );
    else if (a.etat === "prise")
      boutons = (
        <>
          {essai}
          {agirProjet}
          <button type="button" className="bt disc" disabled={occupe} onClick={() => agir(a, "resolution")}>
            Résolu
          </button>
          {choixSommeil === a.id ? sommeil : null}
        </>
      );
    else if (a.etat === "sommeil")
      boutons = (
        <button type="button" className="bt disc" disabled={occupe} onClick={() => agir(a, "reveil")}>
          Réveiller
        </button>
      );
    const s = typeof a.donnees.sonde === "string" ? sondes.get(a.donnees.sonde) : undefined;
    return (
      <>
        <div className={`gc-al ${cls}`} data-alerte={a.id}>
          <span className={`gc-st gc-st-${cls}`}>{libelle}</span>
          <div className="gc-aln">
            <b>{a.titre}</b>
            <span className="mono t4" title={condition(a, r)}>
              {condition(a, r)}
            </span>
          </div>
          {a.projet ? <span className="pa">{a.projet}</span> : <span />}
          <span className="t3 gc-dep">{depuis}</span>
          <span className="gc-ala">{boutons}</span>
        </div>
        {a.etat === "ouverte" ? (
          <div className="gc-ald">
            <div className="gc-ald-g">
              {s && s.recentes.length ? (
                <>
                  <Courbe s={s} fenetre={FENETRES[periode] ?? 6 * 3600} cle={cle} />
                  <p className="al-leg t4">{s.cible}</p>
                </>
              ) : (
                <p className="al-leg t3">{a.detail}</p>
              )}
            </div>
            <div className="gc-ald-t">
              <b>Que faire</b>
              <p>{queFaire(a)}</p>
              {a.procedure_proposee ? (
                <p className="po-n" data-procedure-proposee={a.procedure_proposee.procedure}>
                  <Icone nom="workflow" />
                  Procédure proposée : {a.procedure_proposee.label}. Elle ne part qu&apos;une fois relue et signée.
                </p>
              ) : null}
              <div className="gc-bts">
                <button type="button" className="bt sec" disabled={occupe} onClick={() => agir(a, "prise")}>
                  <Icone nom="hand" />
                  Prendre en main
                </button>
                {a.procedure_proposee ? (
                  <Link className="bt sec" href={`/projets/${encodeURIComponent(a.procedure_proposee.projet)}/procedures?voir=${encodeURIComponent(a.procedure_proposee.procedure)}&preparer=1`}>
                    <Icone nom="workflow" />
                    Préparer la procédure
                  </Link>
                ) : null}
                <Link className="bt disc" href={`/activite?f=alertes${a.projet ? `&projet=${encodeURIComponent(a.projet)}` : ""}`}>
                  <Icone nom="scroll-text" />
                  Ouvrir les journaux
                </Link>
              </div>
              {/* Assistant de diagnostic : explication par l'agent du projet (journaux masqués sur le serveur). */}
              {a.projet ? <Expliquer projet={a.projet} sujet="alert" reference={a.id} /> : null}
            </div>
          </div>
        ) : null}
      </>
    );
  }

  const groupes: [string, AlerteVue[]][] =
    f === "prises" ? [["Prises en main", prises]] : f === "sommeil" ? [["En sommeil", dormantes]] : f === "resolues" ? [["Résolues", resolues ?? []]] : [
      ["En alerte", ouvertes],
      ["Prises en main", prises],
      ["En sommeil", dormantes],
    ];

  return (
    <>
      <div className="tt">
        <div>
          <h1>Alertes</h1>
          <p>Règles évaluées sur les mesures des agents · une alerte ne déclenche jamais d&apos;ordre sans signature</p>
        </div>
        <div className="tt-d">
          <Periode actif={periode} onChoix={setPeriode} decalage={decalage} onDecaler={undefined} onActualiser={charger} />
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      <div className="kpis gb-k4">
        <div className={`kpi ${ouvertes.length ? "st-rouge" : "st-ok"}`}>
          <span className="kpi-l">En alerte</span>
          <span className="kpi-v">
            <b>{l ? ouvertes.length : "…"}</b>
          </span>
          <span className={`kpi-n ${ouvertes.length ? "rouge" : ""}`}>{ouvertes[0]?.titre ?? "aucune alerte ouverte"}</span>
        </div>
        <div className={`kpi ${prises.length ? "st-ambre" : "st-ok"}`}>
          <span className="kpi-l">Prises en main</span>
          <span className="kpi-v">
            <b>{l ? prises.length : "…"}</b>
          </span>
          <span className="kpi-n">{prises[0] ? `${prises[0].projet ?? ""} · par ${prises[0].prise_par ?? "?"}` : "personne n'est dessus"}</span>
        </div>
        <div className="kpi st-ok">
          <span className="kpi-l">En sommeil</span>
          <span className="kpi-v">
            <b>{l ? dormantes.length : "…"}</b>
          </span>
          <span className="kpi-n">jusqu&apos;à l&apos;échéance ou une aggravation</span>
        </div>
        <div className="kpi st-ok">
          <span className="kpi-l">Règles actives</span>
          <span className="kpi-v">
            <b>{surv ? surv.sondes.length + surv.certificats.length : "…"}</b>
          </span>
          <span className="kpi-n">
            {surv ? `${surv.sondes.length} sonde${surv.sondes.length > 1 ? "s" : ""} · ${surv.certificats.length} certificat${surv.certificats.length > 1 ? "s" : ""}` : ""}
          </span>
        </div>
      </div>

      <section className="pn">
        <header className="pn-t">
          <b>Règles</b>
          <span className="pn-d">Prendre en main · mettre en sommeil jusqu&apos;à aggravation</span>
        </header>
        <div className="pn-c">
          {l === null ? <p className="gc-p k-pouls">Chargement des alertes…</p> : null}
          {l
            ? groupes.map(([nom, liste]) => (
                <div key={nom}>
                  <div className="gc-alg">
                    {nom} · {liste.length}
                  </div>
                  {liste.map((a) => (
                    <Fragment key={a.id}>{ligne(a)}</Fragment>
                  ))}
                  {liste.length === 0 ? <p className="gc-p al-vide">{nom === "En alerte" ? "Aucune alerte ouverte." : nom === "Résolues" ? "Aucune alerte résolue." : "Aucune."}</p> : null}
                </div>
              ))
            : null}
          {l && f === "" ? (
            <>
              <div className="gc-alg">Normales · {normales.length + rangsSans.length}</div>
              <div className="gc-norm">
                {normales.map((n) => (
                  <span className="pa" key={n.cle}>
                    <i className={`d ${n.etat}`} />
                    {n.texte}
                    {n.note ? <span className="t4">· {n.note}</span> : null}
                  </span>
                ))}
                {rangsSans.includes("agent") ? (
                  <span className="pa">
                    <i className="d ok" />
                    tous · agent muet &gt; {r?.muet_s ?? "?"} s
                  </span>
                ) : null}
                {rangsSans.includes("execution") ? (
                  <span className="pa">
                    <i className="d ok" />
                    tous · exécution en échec
                  </span>
                ) : null}
              </div>
              {surv && surv.sondes.length === 0 ? (
                <p className="gc-p al-vide">
                  Aucune sonde : déclarez <span className="mono">health.http</span> sur un service, ou <span className="mono">deploy.health</span> sur un service « app » en ligne, dans kantama.yaml.
                  L&apos;agent sonde toutes les 30 s.
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      </section>
    </>
  );
}

export default function PageAlertes() {
  return (
    <Suspense>
      <Alertes />
    </Suspense>
  );
}
