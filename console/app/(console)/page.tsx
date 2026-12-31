"use client";
// Vue d'ensemble (planche v8 : C:accueil, de jour compris ; C:accueil-chargement ; C:accueil-erreur ;
// C:accueil-vide ; C:bienvenue ; au téléphone T:accueil). Données réelles : /v1/vue-ensemble (sondes,
// inventaire, ordres, erreurs, sauvegardes), ordres et alertes. Ce qu'aucune source ne mesure (le
// nombre de requêtes) reste à sa place avec « — » et dit pourquoi.

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useBrut } from "@/components/Cadre";
import { Icone } from "@/components/Icone";
import { Enclos, Point } from "@/components/marque";
import { Fantome, Kpi, Panneau, Pastille, Periode, Squelette, Titre, Vide } from "@/components/planche";
import { LogoPlateforme } from "@/components/Plateforme";
import { etatProjet, garderCopie, lireCopie, useSession } from "@/components/session";
import { api, type AgentVue, type AlerteVue, type OrdreVue, type PasskeyVue } from "@/lib/api";
import { useTel } from "@/lib/ecran";
import { useFlux } from "@/lib/flux";
import { largeur, niveau, pct as pctBudget } from "@/lib/budgets";
import { compteARebours } from "@/lib/ordre";
import { classeJour, duree, ms, pourcent, quand, titreDe, type ProjetVueEnsemble, type VueEnsemble } from "@/lib/vue";
import "./vue.css";

const JOUR = 86400;
const SIGNES = ["waiting", "sent", "accepted", "refused", "succeeded", "failed"];
const SANS_REQUETES = "Aucune mesure : l'agent ne compte pas encore les requêtes servies. Rien n'est estimé.";

function dernierOrdre(p: ProjetVueEnsemble, t: number): string {
  const o = p.dernier_ordre;
  if (!o) return "—";
  if (o.statut === "draft" && t < o.cree_le + 300) return `${o.action} · ${o.signees ? `${o.signees}/${o.requises}` : "en attente"}`;
  const etat: Record<string, string> = { succeeded: quand(o.cree_le, t), accepted: quand(o.cree_le, t), failed: "échec", refused: "refusé", expired: "expiré", draft: "expiré", abandoned: "abandonné", waiting: "transmis", sent: "transmis" };
  return `${o.action} · ${etat[o.statut] ?? o.statut}`;
}

function Plateforme({ p }: { p: ProjetVueEnsemble }) {
  if (!p.plateforme) return <span className="t3">—</span>;
  return (
    <>
      <LogoPlateforme id={p.plateforme.sorte} taille={13} />
      <span className="t3">{p.plateforme.sorte === "serveur" ? `Serveur ${p.plateforme.nom}` : p.plateforme.nom}</span>
    </>
  );
}

// ── C:bienvenue ─────────────────────────────────────────────────────────────
function Bienvenue({ prenom, appareils }: { prenom: string; appareils: number | null }) {
  const etapes = [
    { fait: false, i: "server", titre: "Ajouter un serveur", texte: "Installez l'agent sur un serveur : une commande, un binaire signé, une empreinte à comparer.", href: "/agents?ajout=1", bouton: "Ajouter un serveur", d: "5 min" },
    { fait: (appareils ?? 0) >= 2, i: "smartphone", titre: "Lier votre téléphone", texte: "Le second appareil signe les ordres de production : ajoutez la passkey d'un téléphone ou d'une clé de sécurité.", href: "/appareils?ajout=1", bouton: "Lier un téléphone", d: "1 min" },
    { fait: false, i: "file-code-2", titre: "Déclarer vos actions", texte: "Décrivez dans kantama.yaml les gestes métier à protéger : séquestres, retraits, redémarrages.", href: "#exemple", bouton: "Voir un exemple", d: "10 min" },
  ];
  const faites = etapes.filter((e) => e.fait).length;
  return (
    <>
      <Titre h1={`Bienvenue, ${prenom}`} sous="Trois étapes, dans l'ordre que vous voulez. Kantama ne garde rien tant qu'aucun agent n'est installé."
        droite={
          <span className="ga-pg-b">
            <b>{faites} sur 3</b>
            <i>
              <s style={{ width: `${Math.max(4, (faites / 3) * 100)}%` }} />
            </i>
          </span>
        } />
      <div className="ga-3">
        {etapes.map((e, n) => (
          <div className="ga-et" key={e.titre}>
            <div className="ga-et-h">
              <span className="ga-n">{n + 1}</span>
              <span className="t4">{e.fait ? "fait" : e.d}</span>
            </div>
            <span className="ga-et-i">
              <Icone nom={e.fait ? "check" : e.i} />
            </span>
            <b>{e.titre}</b>
            <p>{e.texte}</p>
            <Link className="bt sec" href={e.href}>
              <Icone nom="arrow-right" />
              {e.bouton}
            </Link>
          </div>
        ))}
      </div>
      <div className="ga-2">
        <Panneau titre="Exemple de déclaration" droite="kantama.yaml" id="exemple">
          <div className="cmd">
            <div><span className="t4"># kantama.yaml · lu par l&apos;agent sur le serveur</span></div>
            <div>project: {"{"} name: <b>kaloum-shop</b> {"}"}</div>
            <div>actions:</div>
            <div>&nbsp;&nbsp;- id: escrow.release</div>
            <div>&nbsp;&nbsp;&nbsp;&nbsp;label: <b>Débloquer un séquestre</b></div>
            <div>&nbsp;&nbsp;&nbsp;&nbsp;level: double</div>
            <div>&nbsp;&nbsp;&nbsp;&nbsp;environments: [production]</div>
            <div>&nbsp;&nbsp;&nbsp;&nbsp;params: [{"{"} name: delivery_id, type: int, min: 1 {"}"}]</div>
            <div>&nbsp;&nbsp;&nbsp;&nbsp;run: {"{"} service: api_core, command: [python, -m, app.ops.sequestres, release, --delivery, &quot;{"{delivery_id}"}&quot;] {"}"}</div>
          </div>
        </Panneau>
        <Panneau titre="Ce que Kantama vous garantit">
          {[
            ["shield-check", "Rien ne s'exécute sans signature", "L'agent refuse tout ordre qui n'est pas signé par vos passkeys."],
            ["plug-zap", "Connexion sortante uniquement", "L'agent appelle Kantama ; aucun port n'est ouvert sur vos serveurs."],
            ["eye-off", "Secrets masqués à la source", "Les sorties sont nettoyées par l'agent avant de quitter le serveur."],
            ["smartphone", "Deux appareils en production", "Un ordinateur et un téléphone : un seul appareil volé ne suffit pas."],
          ].map(([i, t, s]) => (
            <div className="ga-pr" key={t}>
              <Icone nom={i} />
              <div>
                <b>{t}</b>
                <span>{s}</span>
              </div>
            </div>
          ))}
        </Panneau>
      </div>
    </>
  );
}

// ── C:accueil-vide ─────────────────────────────────────────────────────────
function AccueilVide() {
  const [p, setP] = useState("24 h");
  return (
    <>
      <Titre h1="Production" sous="Aucun projet pour l'instant" droite={<Periode actif={p} onChoix={setP} />} />
      <section className="pn ga-vz">
        <Vide icone="server" titre="Aucun serveur gardé"
          texte="Kantama surveille et protège les projets dont un agent garde le serveur. Installez-en un pour voir apparaître vos services, vos déploiements et les ordres à signer.">
          <div className="ga-va">
            <Link className="bt sec" href="/agents?ajout=1">
              <Icone nom="plus" />
              Ajouter un serveur
            </Link>
            <Link className="bt disc" href="/?guide=1">
              <Icone nom="book-open" />
              Lire le guide
            </Link>
          </div>
        </Vide>
        <div className="ga-vps">
          {[
            ["1", "Installer l'agent", "une commande et un code à usage unique"],
            ["2", "Comparer l'empreinte", "affichée par le serveur et par la console"],
            ["3", "Ajouter le projet", "kantama.yaml lu à la racine"],
          ].map(([n, t, s]) => (
            <div className="ga-vp" key={n}>
              <span className="ga-n">{n}</span>
              <div>
                <b>{t}</b>
                <span>{s}</span>
              </div>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

// ── C:accueil-chargement ───────────────────────────────────────────────────
function AccueilChargement({ agents }: { agents: number | null }) {
  const [p, setP] = useState("24 h");
  return (
    <>
      <Titre h1="Production" sous={
        <span className="ga-ch">
          <Icone nom="loader-circle" />
          Lecture de l&apos;état {agents ? `des ${agents} agents` : "des agents"}…
        </span>
      } droite={<Periode actif={p} onChoix={setP} />} />
      <div className="kpis" aria-busy="true">
        {["Production", "À signer", "Incidents ouverts", "Requêtes · 24 h", "Erreurs · 24 h", "Sauvegardes testées"].map((l) => (
          <div className="kpi" key={l}>
            <span className="kpi-l">{l}</span>
            <div className="ga-sk">
              <Squelette n={2} h={22} />
            </div>
          </div>
        ))}
      </div>
      <div className="g-512">
        <Panneau titre="À signer">
          <Squelette n={6} h={16} />
        </Panneau>
        <Panneau titre="Requêtes par projet" unite="r/s">
          <div className="ga-gs">
            {[40, 55, 48, 62, 58, 70, 52, 44, 60, 66, 50, 72, 64, 58, 46, 54].map((h, i) => (
              <i key={i} style={{ height: `${h}%` }} />
            ))}
          </div>
        </Panneau>
      </div>
      <Panneau titre="Projets">
        <table className="tb">
          <thead>
            <tr>
              <th>Projet</th>
              <th>Disponibilité · 30 j</th>
              <th>%</th>
              <th>p95</th>
              <th>Dernier ordre</th>
              <th>Sauvegarde</th>
            </tr>
          </thead>
          <tbody>
            {[110, 130, 80, 96, 104, 88].map((w) => (
              <tr key={w}>
                <td><span className="ga-b" style={{ width: w }} /></td>
                <td><span className="ga-b" style={{ width: 300 }} /></td>
                <td><span className="ga-b" style={{ width: 60 }} /></td>
                <td><span className="ga-b" style={{ width: 52 }} /></td>
                <td><span className="ga-b" style={{ width: w + 90 }} /></td>
                <td><span className="ga-b" style={{ width: 64 }} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panneau>
    </>
  );
}

// ── C:accueil-erreur ───────────────────────────────────────────────────────
function AccueilErreur({ vue, ordres }: { vue: VueEnsemble | null; ordres: OrdreVue[] }) {
  const { injoignable, aSigner, rafraichir, moi, projets } = useSession();
  const [t, setT] = useState(() => Date.now() / 1000);
  const [p, setP] = useState("24 h");
  useEffect(() => {
    const i = setInterval(() => setT(Date.now() / 1000), 1000);
    return () => clearInterval(i);
  }, []);
  if (!injoignable) return null;
  const connu = quand(injoignable.connu, t);
  const signes = ordres.filter((o) => SIGNES.includes(o.statut) && t - o.cree_le < JOUR && o.recu);
  const enAttente = aSigner.filter((o) => o.expire_le > injoignable.connu);
  return (
    <>
      <Titre h1="Production" sous={`État connu à ${connu} · ${duree(injoignable.connu, t) === "—" ? "" : `il y a ${duree(injoignable.connu, t)}`}`} droite={<Periode actif={p} onChoix={setP} direct={false} />} />
      <div className="ga-err" role="alert">
        <span className="ga-err-i">
          <Icone nom="cloud-off" />
        </span>
        <div className="ga-err-c">
          <b>Le serveur central de Kantama ne répond plus depuis {quand(injoignable.depuis, t)}</b>
          <p>La console ne reçoit plus l&apos;état de vos agents ni les nouveaux ordres. Ce que vous voyez plus bas est l&apos;état connu à {connu}.</p>
          <div className="ga-err-3">
            <div>
              <span>Ce qui reste sûr</span>
              <p>Vos serveurs tournent normalement. Les agents refusent tout ordre non signé : rien ne peut être exécuté à votre place.</p>
            </div>
            <div>
              <span>Ce qui est suspendu</span>
              <p>
                Les signatures et les ordres en cours.
                {enAttente[0] ? ` L'ordre « ${titreDe(enAttente[0])} » reprendra où il en était s'il n'a pas expiré.` : " Un ordre en cours reprendra où il en était s'il n'a pas expiré."}
              </p>
            </div>
            <div>
              <span>Quoi faire</span>
              <p>Rien n&apos;est urgent. Réessayez dans un instant ou suivez l&apos;incident sur la page d&apos;état.</p>
            </div>
          </div>
        </div>
        <div className="ga-err-a">
          <button type="button" className="bt sec" onClick={() => rafraichir()}>
            <Icone nom="refresh-cw" />
            Réessayer
          </button>
          <a className="bt disc" href={`/statut/${encodeURIComponent(moi.espace.slug)}`} target="_blank" rel="noreferrer">
            <Icone nom="external-link" />
            Page d&apos;état
          </a>
          <span className="mono t4">nouvel essai dans {Math.max(0, Math.round(injoignable.prochain - t))} s</span>
        </div>
      </div>
      <div className="ga-2 ga-gris">
        <Panneau titre="À signer" droite="suspendus jusqu'au retour du serveur">
          {enAttente.map((o) => (
            <div className="od" key={o.id}>
              <Enclos part={Math.max(0, (o.expire_le - t) / 300)} taille={28} etat="attente" />
              <div className="od-c">
                <b>{titreDe(o)}</b>
                <span>
                  <Pastille>{o.projet}</Pastille>
                  <span className="ga-susp">
                    <Icone nom="pause" />
                    suspendu
                  </span>
                </span>
              </div>
            </div>
          ))}
          <div className="od-g">Signés aujourd&apos;hui · copie locale</div>
          {signes.map((o) => (
            <div className="od-h" key={o.id}>
              <Enclos part={1} taille={12} etat="signe" />
              <span className="mono">{quand(o.cree_le, t)}</span>
              <span>
                {titreDe(o)} · {o.projet}
              </span>
              <span className="t4">{o.recu ? `rct_${o.recu.sha256.slice(0, 4)}` : "—"}</span>
            </div>
          ))}
          {signes.length === 0 ? <div className="od-h t4">Aucun ordre signé aujourd&apos;hui dans la copie locale.</div> : null}
          <p className="ga-loc">Les reçus déjà reçus restent consultables : signés par l&apos;agent, ils sont gardés sur cet ordinateur.</p>
        </Panneau>
        <Panneau titre="Projets">
          <table className="tb">
            <thead>
              <tr>
                <th>Projet</th>
                <th className="num">%</th>
                <th className="num">p95</th>
                <th>Dernier ordre</th>
                <th>État</th>
              </tr>
            </thead>
            <tbody>
              {(vue?.projets ?? (projets ?? []).map((x) => ({ nom: x.nom }) as ProjetVueEnsemble)).map((x) => {
                const pr = projets?.find((y) => y.nom === x.nom);
                return (
                  <tr key={x.nom}>
                    <td>
                      <Point etat={pr ? etatProjet(pr) : ""} />
                      {x.nom}
                    </td>
                    <td className="num mono">{pourcent(x.dispo)}</td>
                    <td className="num mono">{ms(x.p95_ms)}</td>
                    <td className="mono t3">{x.jours ? dernierOrdre(x, t) : "—"}</td>
                    <td>
                      <span className="t4">connu à {connu}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Panneau>
      </div>
    </>
  );
}

// ── T:accueil ──────────────────────────────────────────────────────────────
function AccueilTel({ vue, alertesOuvertes }: { vue: VueEnsemble | null; alertesOuvertes: number }) {
  const { projets, aSigner } = useSession();
  const [t, setT] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const i = setInterval(() => setT(Date.now() / 1000), 1000);
    return () => clearInterval(i);
  }, []);
  const enAttente = aSigner.filter((o) => o.expire_le > t).sort((a, b) => a.expire_le - b.expire_le);
  const enLigne = (projets ?? []).filter((p) => etatProjet(p) === "ok").length;
  const horsLigne = (projets ?? []).filter((p) => etatProjet(p) === "panne");
  return (
    <>
      <div className="kpis">
        <Kpi lib="Production" val={String(enLigne)} unite={`/ ${projets?.length ?? 0}`} note={horsLigne.length ? `${horsLigne.map((p) => p.nom).join(", ")} hors ligne` : alertesOuvertes ? `${alertesOuvertes} alerte(s)` : "tout répond"} ton={horsLigne.length ? "rouge" : ""} />
        <Kpi lib="À signer" val={String(enAttente.length)} unite="ordres" note={enAttente[0] ? `1er expire ${compteARebours(enAttente[0].expire_le - t)}` : "rien n'attend"} ton="bleu" />
        <Kpi lib="Requêtes · 24 h" val="—" note="non mesurées" titre={SANS_REQUETES} />
        <Kpi lib="Erreurs · 24 h" val={vue ? String(vue.erreurs_24h) : "…"} unite="occ." />
      </div>
      <Panneau titre="À signer" cls="gc-tp">
        {enAttente.map((o) => (
          <Link href={`/?ordre=${encodeURIComponent(o.id)}`} scroll={false} className="gc-to" key={o.id}>
            <Enclos part={(o.expire_le - t) / 300} taille={34} etat="attente" temps={compteARebours(o.expire_le - t)} />
            <div>
              <b>{titreDe(o)}</b>
              <span>
                <span className="pa">{o.projet}</span>
                <span className="t3">
                  {o.signees} sur {o.requises}
                </span>
              </span>
            </div>
            <Icone nom="chevron-right" />
          </Link>
        ))}
        {enAttente.length === 0 ? <div className="gc-tpj t3">Rien n&apos;attend votre passkey.</div> : null}
      </Panneau>
      <Panneau titre="Projets" cls="gc-tp">
        {(projets ?? []).map((p) => {
          const v = vue?.projets.find((x) => x.nom === p.nom);
          const e = etatProjet(p);
          return (
            <Link href={`/projets/${encodeURIComponent(p.nom)}`} className="gc-tpj" key={p.nom}>
              <Point etat={e} />
              <b>{p.nom}</b>
              {v?.plateforme ? <LogoPlateforme id={v.plateforme.sorte} taille={12} /> : null}
              <span className="mono">
                {!p.agent || !p.agent.dernier_signe || t - p.agent.dernier_signe > 60 ? (
                  <span className="rouge">hors ligne</span>
                ) : v ? (
                  <span className={v.p95_ms && v.p95_ms > 1000 ? "ambre" : e === "panne" ? "rouge" : ""}>
                    {pourcent(v.dispo)} · {ms(v.p95_ms)}
                  </span>
                ) : (
                  "…"
                )}
              </span>
            </Link>
          );
        })}
      </Panneau>
    </>
  );
}

// ── C:accueil ──────────────────────────────────────────────────────────────
function Contenu() {
  const { moi, projets, aSigner, alertes, injoignable } = useSession();
  const router = useRouter();
  const params = useSearchParams();
  const tel = useTel();
  const [vue, setVue] = useState<VueEnsemble | null>(() => lireCopie<VueEnsemble>("vue")?.v ?? null);
  const [ordres, setOrdres] = useState<OrdreVue[]>(() => lireCopie<OrdreVue[]>("ordres")?.v ?? []);
  const [listeAlertes, setListeAlertes] = useState<AlerteVue[] | null>(null);
  const [agents, setAgents] = useState<AgentVue[] | null>(null);
  const [appareils, setAppareils] = useState<number | null>(null);
  const [onglet, setOnglet] = useState<"attente" | "jour" | "expires">("attente");
  const [ongletA, setOngletA] = useState<"ouverte" | "prise" | "sommeil">("ouverte");
  const [filtre, setFiltre] = useState("");
  const [savoir, setSavoir] = useState(false);
  const [erreur, setErreur] = useState<string | null>(null);
  const [frais, setFrais] = useState(false);
  const [t, setT] = useState(() => Date.now() / 1000);

  useEffect(() => {
    const i = setInterval(() => setT(Date.now() / 1000), 1000);
    return () => clearInterval(i);
  }, []);

  const charger = useCallback(async () => {
    try {
      const [v, o, a] = await Promise.all([
        api.get<VueEnsemble>("/v1/vue-ensemble"),
        api.get<OrdreVue[]>("/v1/ordres"),
        api.get<{ alertes: AlerteVue[] }>("/v1/alertes"),
      ]);
      setVue(v);
      setOrdres(o);
      setListeAlertes(a.alertes);
      setFrais(true);
      setErreur(null);
      garderCopie("vue", v);
      garderCopie("ordres", o.slice(0, 60));
    } catch (e) {
      if (!(e instanceof Error && /injoignable|502|503|504/.test(e.message))) setErreur(e instanceof Error ? e.message : "État illisible.");
    }
  }, []);
  useEffect(() => {
    charger();
    api.get<AgentVue[]>("/v1/agents").then(setAgents, () => undefined);
    api.get<PasskeyVue[]>("/v1/passkeys").then((l) => setAppareils(l.length), () => undefined);
    const i = setInterval(charger, 30000); // disponibilité et p95 suivent les sondes
    return () => clearInterval(i);
  }, [charger]);
  useEffect(() => {
    if (!injoignable) charger();
  }, [injoignable, charger]);
  useFlux((e) => {
    if (e.type.startsWith("ordre.") || e.type.startsWith("alerte.") || e.type.startsWith("agent.")) charger();
  });

  const signesJour = useMemo(() => ordres.filter((o) => SIGNES.includes(o.statut) && t - o.cree_le < JOUR), [ordres, t]);
  const expires = useMemo(() => ordres.filter((o) => (o.statut === "expired" || (o.statut === "draft" && o.expire_le <= t)) && t - o.cree_le < JOUR), [ordres, t]);
  const enAttente = aSigner.filter((o) => o.expire_le > t).sort((a, b) => a.expire_le - b.expire_le);

  const prenom = moi.nom.trim().split(/\s+/)[0];
  const vide = projets !== null && projets.length === 0;
  const jamais = vide && agents !== null && agents.filter((a) => a.statut !== "pending").length === 0;
  const guide = params.get("guide") === "1";
  const chargement = !injoignable && (projets === null || (!frais && !vue));
  useBrut(!tel && !injoignable && !chargement && !vide && !guide);

  if (tel && !injoignable && !vide) return <AccueilTel vue={vue} alertesOuvertes={alertes?.ouvertes ?? 0} />;
  if (injoignable) return <AccueilErreur vue={vue} ordres={ordres} />;
  if (guide || (vide && jamais)) return <Bienvenue prenom={prenom} appareils={appareils} />;
  if (vide) return <AccueilVide />;
  if (chargement || !vue) return <AccueilChargement agents={agents ? agents.filter((a) => a.statut === "approved").length : null} />;

  const enLigne = (projets ?? []).filter((p) => etatProjet(p) === "ok").length;
  const nb = projets?.length ?? 0;
  const liste = onglet === "attente" ? enAttente : onglet === "jour" ? signesJour : expires;
  const parEtat = (e: string) => (listeAlertes ?? []).filter((a) => a.etat === e);
  const alertesListe = parEtat(ongletA);
  const visibles = vue.projets.filter((p) => !filtre || p.nom.toLowerCase().includes(filtre.toLowerCase()));
  const premierBleu = enAttente.find((o) => !o.signee_par_moi)?.id;

  async function prendre(a: AlerteVue) {
    try {
      await api.post(`/v1/alertes/${encodeURIComponent(a.id)}/prise`);
      charger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Prise en main impossible.");
    }
  }

  return (
    <>
      <div className="gx-tt">
        <div>
          <h1>Bonjour, {prenom}.</h1>
          <p>
            {nb} projet{nb > 1 ? "s" : ""} sur {vue.plateformes} plateforme{vue.plateformes > 1 ? "s" : ""} · état à {quand(vue.a, t)}
          </p>
        </div>
        <div className="gx-ch">
          {alertes && alertes.ouvertes > 0 ? (
            <Link className="gx-pi rouge" href="/alertes">
              <Icone nom="bell" />
              {alertes.ouvertes} alerte{alertes.ouvertes > 1 ? "s" : ""}
            </Link>
          ) : null}
          {enAttente.length > 0 ? (
            <Link className="gx-pi bleu" href="/a-signer">
              <Enclos part={0.77} taille={12} />
              {enAttente.length} à signer
            </Link>
          ) : null}
          <Link className="gx-pi" href="/agents">
            <Icone nom="shield-check" />
            {vue.agents_en_ligne} agent{vue.agents_en_ligne > 1 ? "s" : ""} en ligne
          </Link>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      <div className="gx-us">
        <div className="gx-ug">
          <div>
            <span title="Projets dont l'agent a donné signe de vie depuis moins d'une minute et dont les sondes répondent.">
              En ligne
              <Icone nom="info" />
            </span>
            <b>
              {enLigne}
              <small> / {nb} projets</small>
            </b>
          </div>
          <div>
            <span title={SANS_REQUETES}>
              Requêtes · 24 h
              <Icone nom="info" />
            </span>
            <b className="t4">—</b>
          </div>
          <div>
            <span title="Occurrences reçues par le point d'erreurs (format Sentry) de vos projets, ces dernières 24 heures.">
              Erreurs · 24 h
              <Icone nom="info" />
            </span>
            <b>
              {vue.erreurs_24h}
              <small> occurrence{vue.erreurs_24h > 1 ? "s" : ""}</small>
            </b>
          </div>
          <div>
            <span title="Sauvegardes déclarées dont la dernière restauration d'essai a réussi.">
              Sauvegardes testées
              <Icone nom="info" />
            </span>
            <b>
              {vue.sauvegardes.testees}
              <small> / {vue.sauvegardes.declarees}</small>
            </b>
          </div>
          <div>
            <span title="Ordres préparés ces dernières 24 heures qui ont réuni toutes leurs signatures.">
              Ordres signés · 24 h
              <Icone nom="info" />
            </span>
            <b>{vue.ordres_signes_24h}</b>
          </div>
        </div>
        <p>
          État depuis {quand(vue.a, t)}. Les mesures d&apos;un projet hors ligne ne sont plus mises à jour.{" "}
          <a href="#savoir" onClick={(e) => (e.preventDefault(), setSavoir((s) => !s))} aria-expanded={savoir}>
            En savoir plus
          </a>
          .
        </p>
        {savoir ? (
          <p className="k-savoir">
            Disponibilité et p95 viennent des sondes de santé de chaque agent (une mesure toutes les 30 s par défaut, regroupées par jour sur 30 jours). Les erreurs viennent du
            point d&apos;erreurs de chaque projet ; les sauvegardes, des essais de restauration annoncés et signés par l&apos;agent. Le nombre de requêtes n&apos;est pas encore
            relevé : il reste vide plutôt qu&apos;estimé.
          </p>
        ) : null}
      </div>

      <div className="gx-2">
        <section>
          <h2>À signer</h2>
          <div className="gx-k">
            <div className="gx-on" role="tablist">
              {(
                [
                  ["attente", "En attente", enAttente.length],
                  ["jour", "Signés aujourd'hui", signesJour.length],
                  ["expires", "Expirés", expires.length],
                ] as const
              ).map(([k, l, n]) => (
                <span key={k} role="tab" tabIndex={0} aria-selected={onglet === k} className={onglet === k ? "on" : ""} onClick={() => setOnglet(k)} onKeyDown={(e) => e.key === "Enter" && setOnglet(k)}>
                  {l}
                  <b>{n}</b>
                </span>
              ))}
            </div>
            {liste.slice(0, 3).map((o) => {
              const brouillon = o.statut === "draft" && o.expire_le > t;
              return (
                <div className="gx-l" key={o.id}>
                  <Enclos part={brouillon ? (o.expire_le - t) / 300 : 1} taille={22} etat={brouillon ? "attente" : o.statut === "expired" || o.statut === "draft" ? "expire" : "signe"} />
                  <div>
                    <b>{titreDe(o)}</b>
                    <span>
                      {o.projet} · {o.env} · {o.signees} sur {o.requises}
                    </span>
                  </div>
                  {brouillon ? <span className="mono bleu">{compteARebours(o.expire_le - t)}</span> : <span className="t3">{quand(o.cree_le, t)}</span>}
                  {brouillon ? (
                    <button type="button" className={`bt ${o.id === premierBleu ? "bleu" : "sec-bleu"}`} onClick={() => router.push(`/?ordre=${encodeURIComponent(o.id)}`, { scroll: false })}>
                      {o.signee_par_moi ? "Relire" : o.id === premierBleu ? "Relire et signer" : "Relire"}
                    </button>
                  ) : (
                    <button type="button" className="bt sec" onClick={() => router.push(`/?ordre=${encodeURIComponent(o.id)}`, { scroll: false })}>
                      Ouvrir
                    </button>
                  )}
                </div>
              );
            })}
            {liste.length === 0 ? (
              <div className="gx-l k-vide">
                <div>
                  <span>{onglet === "attente" ? "Rien n'attend votre passkey." : onglet === "jour" ? "Aucun ordre signé ces dernières 24 heures." : "Aucun ordre expiré ces dernières 24 heures."}</span>
                </div>
              </div>
            ) : null}
            <div className="gx-pd">
              <Link href={onglet === "attente" ? "/a-signer" : onglet === "jour" ? "/a-signer?f=signes" : "/a-signer?f=expires"}>Voir tous les ordres</Link>
            </div>
          </div>
        </section>
        <section>
          <h2>Alertes et incidents</h2>
          <div className="gx-k">
            <div className="gx-on" role="tablist">
              {(
                [
                  ["ouverte", "Ouvertes", alertes?.ouvertes ?? 0],
                  ["prise", "Prises en main", alertes?.prises ?? 0],
                  ["sommeil", "En sommeil", alertes?.sommeil ?? 0],
                ] as const
              ).map(([k, l, n]) => (
                <span key={k} role="tab" tabIndex={0} aria-selected={ongletA === k} className={ongletA === k ? "on" : ""} onClick={() => setOngletA(k)} onKeyDown={(e) => e.key === "Enter" && setOngletA(k)}>
                  {l}
                  <b>{n}</b>
                </span>
              ))}
            </div>
            {alertesListe.slice(0, 3).map((a) => (
              <div className="gx-l" key={a.id}>
                <Point etat={a.etat === "ouverte" ? a.gravite : a.etat === "prise" ? "alerte" : ""} />
                <div>
                  <b>{a.projet && !a.titre.startsWith(a.projet) ? `${a.projet} · ${a.titre}` : a.titre}</b>
                  <span>{a.etat === "prise" ? `prise en main par ${a.prise_par ?? "un membre"}` : a.etat === "sommeil" ? `en sommeil jusqu'à ${quand(a.sommeil_jusqua, t)}` : a.detail}</span>
                </div>
                <span className="t3">{duree(a.ouverte_le, t)}</span>
                {a.etat === "ouverte" ? (
                  <button type="button" className="bt sec" onClick={() => prendre(a)}>
                    Prendre en main
                  </button>
                ) : (
                  <Link className="bt sec" href={`/alertes?f=${a.etat === "prise" ? "prises" : "sommeil"}`}>
                    Ouvrir
                  </Link>
                )}
              </div>
            ))}
            {listeAlertes === null
              ? // En lecture : autant de rangées que la session compte d'alertes dans cet onglet (au plus 3), à leur hauteur.
                Array.from({ length: Math.min(3, (ongletA === "ouverte" ? alertes?.ouvertes : ongletA === "prise" ? alertes?.prises : alertes?.sommeil) ?? 0) }, (_, i) => (
                  <div className="gx-l" key={`attente-${i}`} aria-hidden="true">
                    <Point etat="" />
                    <div>
                      <b>
                        <Fantome>kaloum-shop · service injoignable</Fantome>
                      </b>
                      <span>
                        <Fantome>la sonde ne répond plus</Fantome>
                      </span>
                    </div>
                    <span className="t3">
                      <Fantome>2 h</Fantome>
                    </span>
                    <button type="button" className="bt sec" disabled tabIndex={-1}>
                      Prendre en main
                    </button>
                  </div>
                ))
              : null}
            {alertesListe.length === 0 && (listeAlertes !== null || !(ongletA === "ouverte" ? alertes?.ouvertes : ongletA === "prise" ? alertes?.prises : alertes?.sommeil)) ? (
              <div className="gx-l k-vide">
                <div>
                  <span>{ongletA === "ouverte" ? "Aucune alerte ouverte." : ongletA === "prise" ? "Aucune alerte prise en main." : "Aucune alerte en sommeil."}</span>
                </div>
              </div>
            ) : null}
            <div className="gx-pd">
              <Link href="/alertes">Voir toutes les règles</Link>
            </div>
          </div>
        </section>
      </div>

      <section className="gx-p">
        <div className="gx-pt">
          <h2>Projets</h2>
          <label className="gx-f">
            <Icone nom="search" />
            <input className="k-f" value={filtre} onChange={(e) => setFiltre(e.target.value)} placeholder="Filtrer les projets…" aria-label="Filtrer les projets" />
          </label>
          <Link className="gx-bw" href="/agents?ajout=1">
            <Icone nom="plus" />
            Nouveau projet
          </Link>
        </div>
        <div className="gx-k gx-kt">
          <table className="tb gx-tb">
            <thead>
              <tr>
                <th>Projet</th>
                <th>Plateforme</th>
                <th>Disponibilité · 30 j</th>
                <th className="num">%</th>
                <th className="num">p95</th>
                <th>Dernier ordre</th>
                <th title="Écarts entre l'état signé et l'état réel, constatés et signés par l'agent">Dérive</th>
                <th title="Budget mensuel du projet : consommé ce mois-ci, dans la devise du budget">Budget</th>
                <th>Déploiement</th>
              </tr>
            </thead>
            <tbody>
              {visibles.map((p) => {
                const pr = projets?.find((x) => x.nom === p.nom);
                const e = pr ? etatProjet(pr) : "";
                const hors = !!pr && (!pr.agent || pr.agent.statut !== "approved" || !pr.agent.dernier_signe || t - pr.agent.dernier_signe > 60);
                return (
                  <tr key={p.nom} className="k-lien" onClick={() => router.push(`/projets/${encodeURIComponent(p.nom)}`)}>
                    <td>
                      <Point etat={e} />
                      <Link href={`/projets/${encodeURIComponent(p.nom)}`} onClick={(ev) => ev.stopPropagation()}>
                        <b>{p.nom}</b>
                      </Link>
                    </td>
                    <td>
                      <Plateforme p={p} />
                    </td>
                    <td>
                      <span className="dp" title={p.sondes ? "disponibilité mesurée par les sondes, par jour" : "aucune sonde déclarée"}>
                        {p.jours.map((j) => (
                          <i key={j.debut} className={classeJour(j.dispo)} />
                        ))}
                      </span>
                    </td>
                    <td className="num mono">{p.dispo !== null && p.dispo < 0.99 ? <span className="rouge">{pourcent(p.dispo)}</span> : pourcent(p.dispo)}</td>
                    <td className="num mono">
                      {hors && pr?.agent?.statut === "approved" ? (
                        <span className="rouge">hors ligne</span>
                      ) : p.p95_ms !== null && p.p95_ms > 1000 ? (
                        <span className="ambre">{ms(p.p95_ms)}</span>
                      ) : (
                        ms(p.p95_ms)
                      )}
                    </td>
                    <td className="mono t3">{dernierOrdre(p, t)}</td>
                    <td data-derive-projet={p.nom}>
                      {!p.derive?.surveille ? (
                        <span className="t4">—</span>
                      ) : p.derive.ouvertes ? (
                        <Link href={`/projets/${encodeURIComponent(p.nom)}/derive`} onClick={(ev) => ev.stopPropagation()} className={p.derive.pannes ? "rouge" : "ambre"}>
                          {p.derive.ouvertes} ouverte{p.derive.ouvertes > 1 ? "s" : ""}
                        </Link>
                      ) : (
                        <span className="t3">aucune</span>
                      )}
                    </td>
                    <td data-budget-projet={p.nom}>
                      {p.budget ? (
                        <Link href={`/couts#budget-${p.budget.id}`} onClick={(ev) => ev.stopPropagation()} className="gx-bu" title={`${p.budget.libelle} · ${p.budget.consomme ?? "—"} / ${p.budget.montant} ${p.budget.devise}`}>
                          <span className={`bu-j ${niveau(p.budget.pct, p.budget.seuils)}`}>
                            <i style={{ width: largeur(p.budget.pct) }} />
                          </span>
                          <span className={niveau(p.budget.pct, p.budget.seuils) === "depasse" ? "rouge" : niveau(p.budget.pct, p.budget.seuils) === "seuil" ? "ambre" : undefined}>
                            {pctBudget(p.budget.pct)} · {p.budget.devise}
                          </span>
                        </Link>
                      ) : (
                        <span className="t4">—</span>
                      )}
                    </td>
                    <td className="t3">{p.deploye_le ? quand(p.deploye_le, t) : "—"}</td>
                  </tr>
                );
              })}
              {visibles.length === 0 ? (
                <tr>
                  <td colSpan={9} className="t3">
                    Aucun projet ne correspond à « {filtre} ».
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

export default function VueEnsemblePage() {
  return (
    <Suspense>
      <Contenu />
    </Suspense>
  );
}
