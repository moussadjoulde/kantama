"use client";
// Agents (planche v8 : C:agents) et assistant « Ajouter un serveur » en direct : commande → détection → empreinte
// (6 mots) → connecté → services → première action. L'étape se déduit du central (lib/assistant-serveur.ts).
//
// L'approbation exige de RECOPIER l'empreinte que l'agent affiche sur son serveur : c'est elle qui
// prouve que l'agent qui s'est présenté au central est bien celui qu'on vient d'installer.

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Fragment, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icone } from "@/components/Icone";
import { Empreinte, Point } from "@/components/marque";
import { Fantome, Graphe, GrapheAttente, Panneau } from "@/components/planche";
import { Decouverte } from "@/components/projet/Decouverte";
import { LogoPlateforme } from "@/components/Plateforme";
import { useSession } from "@/components/session";
import { api, ErreurApi, limiteFormule, type AgentVue, type PasskeyVue } from "@/lib/api";
import { ETAPES_ASSISTANT, etapeAssistant, etapeFaite, etatServices, passkeysConnues, premiereAction, type InventaireAssistant } from "@/lib/assistant-serveur";
import { empreinteSaisie, enMots } from "@/lib/mots";
import type { Decouverte as DecouverteVue } from "@/lib/observation";
import { confirmer } from "@/lib/confirmation";
import { PasskeyAnnulee } from "@/lib/webauthn";
import { useFlux } from "@/lib/flux";
import { compteARebours, heure, idCourt, ilYA } from "@/lib/ordre";
import { type Dernier, lireDernier } from "@/lib/telechargements";
import { TiroirOrdre } from "@/components/TiroirOrdre";
import type { OrdreVue } from "@/lib/api";
import "./agents.css";

type Code = { code: string; expire_le: number; commande: string; emis_le: number };
/** Vérifications annoncées par l'agent à son enrôlement (informatif, hors preuve). */
type Verifs = {
  recu_le: number; ecart_horloge_s: number | null; binaire_sha256?: string; docker?: { version?: string; error?: string };
  manifeste?: { projet: string; actions: number; environnements: string[]; erreur: string | null }; conteneurs?: { nom: string; image: string; etat: string }[];
};
type AgentAvecVerifs = AgentVue & { verifications?: Verifs | null };

function etatAgent(a: AgentVue): { cls: string; point: "ok" | "alerte" | "panne" | ""; texte: string } {
  if (a.statut === "pending") return { cls: "et-n", point: "", texte: "À approuver" };
  if (a.statut === "refused") return { cls: "et-n", point: "", texte: "Refusé" };
  if (a.statut === "revoked") return { cls: "et-n", point: "", texte: "Révoqué" };
  if (!a.connecte) return { cls: "et-panne", point: "panne", texte: "Déconnecté" };
  if (a.muet) return { cls: "et-alerte", point: "alerte", texte: "Muet" };
  return { cls: "et-ok", point: "ok", texte: "En ligne" };
}

function Garanties() {
  return (
    <section className="pn">
      <header className="pn-t">
        <b>Ce que cet agent pourra faire, et jamais</b>
      </header>
      <div className="pn-c">
        <div className="gc-gar">
          <div>
            <span className="gc-gar-i">
              <Icone nom="pen-line" />
            </span>
            <b>Exécuter un ordre signé</b>
            <small>par vos passkeys, avant expiration, une seule fois</small>
          </div>
          <div>
            <span className="gc-gar-i">
              <Icone nom="list-checks" />
            </span>
            <b>Annoncer son inventaire</b>
            <small>services Docker et actions de kantama.yaml</small>
          </div>
          <div>
            <span className="gc-gar-i non">
              <Icone nom="lock" />
            </span>
            <b>Ouvrir un port</b>
            <small>il appelle Kantama en sortie, jamais l&apos;inverse</small>
          </div>
          <div>
            <span className="gc-gar-i non">
              <Icone nom="ban" />
            </span>
            <b>Lancer une commande libre</b>
            <small>seulement les actions de kantama.yaml</small>
          </div>
        </div>
      </div>
    </section>
  );
}

function Etapes({ courante, agent }: { courante: number; agent: AgentVue | null }) {
  return (
    <aside className="pn gc-pas-l" aria-label="Étapes de l'ajout du serveur">
      <ol className="pn-c ag-pas">
        {ETAPES_ASSISTANT.map(([b, s], i) => {
          const fait = etapeFaite(i, courante, agent);
          const on = !fait && (i === courante || (courante === 5 && i === 4));
          return (
            <li key={b} className={`gc-et ${fait ? "fait" : on ? "on" : ""}`} aria-current={on ? "step" : undefined}>
              <span>{fait ? <Icone nom="check" /> : i + 1}</span>
              <div>
                <b>{b}</b>
                <small>{s}</small>
              </div>
            </li>
          );
        })}
      </ol>
      {/* Au téléphone, les étapes se résument à une rangée de pastilles : le nom de l'étape en cours s'écrit ici. */}
      <p className="ag-pas-m">{courante >= 0 ? `Étape ${Math.min(courante, 5) + 1} sur 6 · ${ETAPES_ASSISTANT[Math.min(courante, 5)][0]}` : "Agent refusé ou révoqué"}</p>
    </aside>
  );
}

async function copier(texte: string, repli: () => void): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(texte);
    return true;
  } catch {
    repli();
    return false;
  }
}

/** Code en cours, gardé dans l'onglet : rouvrir l'assistant reprend le même code tant qu'il n'a pas expiré. */
const CLE_CODE = "kantama.ajout-serveur.code";
function codeGarde(): Code | null {
  try {
    const c = JSON.parse(sessionStorage.getItem(CLE_CODE) ?? "null") as Code | null;
    return c && typeof c.code === "string" && c.expire_le > Date.now() / 1000 + 30 ? c : null;
  } catch {
    return null;
  }
}
function garderCode(c: Code | null) {
  try {
    if (c) sessionStorage.setItem(CLE_CODE, JSON.stringify(c));
    else sessionStorage.removeItem(CLE_CODE);
  } catch {
    /* stockage indisponible : l'assistant marche, sans reprise du code */
  }
}

/** Les 6 mots de l'empreinte, en grand, et les 16 caractères en petit (la même empreinte). */
function MotsEmpreinte({ empreinte, groupee }: { empreinte: string; groupee: string }) {
  const mots = enMots(empreinte);
  return (
    <div className="ag-mots">
      {mots ? (
        <ol aria-label={`Empreinte en mots : ${mots.join(" ")}`}>
          {mots.map((m, i) => (
            <li key={i}>
              <small>{i + 1}</small>
              <b>{m}</b>
            </li>
          ))}
        </ol>
      ) : null}
      <span className="mono t3">{groupee}</span>
    </div>
  );
}

function Enrolement({ agents, onFermer, choisi, recharger }: { agents: AgentVue[]; onFermer: () => void; choisi: string | null; recharger: () => Promise<void> }) {
  const [code, setCode] = useState<Code | null>(null);
  const [lance, setLance] = useState(false);
  const [agentId, setAgentId] = useState<string | null>(choisi);
  const [saisie, setSaisie] = useState("");
  const [erreur, setErreur] = useState<string | null>(null);
  // Formules : un code de plus est refusé (402) quand la formule compte déjà tous ses agents.
  const [limite, setLimite] = useState(false);
  const [enCours, setEnCours] = useState<string | null>(null);
  const [copie, setCopie] = useState(false);
  const [confiance, setConfiance] = useState<string[] | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeyVue[]>([]);
  const [inventaire, setInventaire] = useState<InventaireAssistant>(null);
  const [inventaireLe, setInventaireLe] = useState<number | null>(null);
  const [relire, setRelire] = useState(0);
  const [t, setT] = useState(() => Date.now() / 1000);
  // Distribution publique (production/publier-agent.sh) : dernière version et empreintes, ou null si rien n'est publié.
  const [dernier, setDernier] = useState<Dernier | null | undefined>(undefined);
  useEffect(() => {
    fetch("/telecharger/dernier.json", { cache: "no-store" })
      .then(async (r) => setDernier(r.ok ? lireDernier(await r.text()) : null))
      .catch(() => setDernier(null));
  }, []);
  const origine = typeof window === "undefined" ? "" : window.location.origin;

  useEffect(() => {
    const i = setInterval(() => setT(Date.now() / 1000), 1000);
    return () => clearInterval(i);
  }, []);

  const nouveauCode = useCallback(async () => {
    setErreur(null);
    try {
      const c = await api.post<{ code: string; expire_le: number; commande: string }>("/v1/agents/codes");
      const garde = { ...c, emis_le: Date.now() / 1000 };
      setCode(garde);
      garderCode(garde);
      setLance(false);
    } catch (e) {
      setLimite(!!limiteFormule(e));
      setErreur(e instanceof Error ? e.message : "Code impossible à créer.");
    }
  }, []);

  useEffect(() => {
    if (!choisi) {
      const c = codeGarde();
      if (c) setCode(c);
      else nouveauCode();
    }
    api.get<PasskeyVue[]>("/v1/passkeys").then(setPasskeys, () => undefined);
  }, [choisi, nouveauCode]);

  // Un agent « pending » apparu après l'émission du code est celui qu'on attend (détection en direct : la liste des
  // agents se recharge à chaque événement agent.* du flux).
  useEffect(() => {
    if (agentId || !code) return;
    const a = agents.find((x) => x.statut === "pending" && x.cree_le >= code.emis_le - 5);
    if (a) setAgentId(a.id);
  }, [agents, agentId, code]);

  // Reprise : l'adresse porte l'agent suivi ; le code, consommé, n'est plus gardé.
  useEffect(() => {
    if (!agentId) return;
    garderCode(null);
    const u = new URL(window.location.href);
    if (u.searchParams.get("agent") !== agentId || u.searchParams.get("ajout") !== "1") {
      u.searchParams.set("ajout", "1");
      u.searchParams.set("agent", agentId);
      window.history.replaceState(null, "", u.toString());
    }
  }, [agentId]);

  useFlux((e) => {
    if (e.type === "agent.confiance_remise" && e.data.agent === agentId && Array.isArray(e.data.passkeys)) setConfiance(e.data.passkeys as string[]);
    // Tout événement de CET agent (connexion, projet admis, clé…) : l'inventaire a pu changer, on le relit.
    if (agentId && e.data?.agent === agentId) setRelire((n) => n + 1);
  });

  const agent = (agents.find((a) => a.id === agentId) ?? null) as AgentAvecVerifs | null;
  const etape = etapeAssistant(agent, lance);

  // Inventaire (services, manifeste, découverte) relu quand l'agent change d'état, à chacun de ses événements, et
  // toutes les 4 s tant qu'il n'est pas arrivé (l'inventaire lui-même n'émet pas d'événement).
  const approuve = agent?.statut === "approved" ? agent.id : null;
  const attendInventaire = !!approuve && (inventaireLe === null || !inventaire?.decouverte);
  useEffect(() => {
    if (!approuve) return;
    api.get<{ inventaire: InventaireAssistant; inventaire_le: number | null }>(`/v1/agents/${approuve}`).then(
      (d) => {
        setInventaire(d.inventaire ?? null);
        setInventaireLe(d.inventaire_le ?? null);
      },
      () => undefined,
    );
  }, [approuve, relire, agent?.inventaire_le, agent?.connecte]);
  useEffect(() => {
    if (!attendInventaire) return;
    const i = setInterval(() => setRelire((n) => n + 1), 4000);
    return () => clearInterval(i);
  }, [attendInventaire]);

  const lue = empreinteSaisie(saisie);
  const identique = !!agent && lue === agent.empreinte;
  // Saisie complète mais illisible (mot inconnu, 2 bits de contrôle faux) : à signaler, sans attendre.
  const complete = /^[0-9a-f]{16}$/i.test(saisie.replace(/\s+/g, "")) || saisie.trim().split(/[\s·,;-]+/).filter(Boolean).length >= 6;
  const etatSaisie: "" | "ok" | "ko" | "illisible" = !saisie.trim() ? "" : lue ? (identique ? "ok" : "ko") : complete ? "illisible" : "";
  // Commande fournie par le central : l'agent le joint EN DIRECT (HTTP + WebSocket), pas via la console.
  const commande = code ? code.commande : "";
  // Étape 2 du plan : tout en une commande (lib/installer.sh : agent, compte, enrôlement, service systemd).
  const uneCommande = code ? `curl -fsSL ${origine}/installer.sh | sudo sh -s -- --code ${code.code}` : "";
  const reste = code ? code.expire_le - t : 0;

  async function decider(chemin: "approbation" | "refus") {
    if (!agent) return;
    setErreur(null);
    setEnCours(chemin);
    try {
      // « Approuver avec ma passkey » : une confirmation forte, liée à CET agent, en plus de l'empreinte recopiée
      // (envoyée en hexadécimal, même si elle a été saisie en mots : le central compare les 16 caractères).
      const corps = chemin === "approbation" ? { fingerprint: lue ?? saisie, confirmation: await confirmer("agent.approbation", agent.id) } : {};
      await api.post(`/v1/agents/${agent.id}/${chemin}`, corps);
      await recharger();
      if (chemin === "refus") onFermer();
    } catch (e) {
      setErreur(e instanceof PasskeyAnnulee ? "Signature annulée : l'agent n'est pas approuvé." : e instanceof Error ? e.message : "Décision impossible.");
      if (e instanceof ErreurApi && e.statut === 409) await recharger();
    } finally {
      setEnCours(null);
    }
  }

  const titreSous = agent ? `${agent.hote}${agent.systeme ? ` · ${agent.systeme}` : ""}` : "Un agent par serveur · connexion sortante uniquement";
  const annonce =
    etape === 0 ? "Étape 1 sur 6 : lancez la commande sur le serveur."
    : etape === 1 ? "Étape 2 sur 6 : en attente de l'appel de l'agent."
    : etape === 2 ? `Étape 3 sur 6 : l'agent ${agent?.hote ?? ""} s'est présenté. Comparez les 6 mots de son empreinte.`
    : etape === 3 ? "Étape 4 sur 6 : agent approuvé, en attente de son premier signe de vie."
    : etape === 5 ? `Étapes 5 et 6 sur 6 : ${agent?.hote ?? "le serveur"} est connecté.`
    : "Cet agent a été refusé ou révoqué.";
  // L'inventaire relu ici peut précéder la liste des agents (rechargée sur événement ou toutes les 15 s).
  const agentInv = agent ? { ...agent, inventaire_le: inventaireLe ?? agent.inventaire_le } : null;
  const services = agentInv && etape === 5 ? etatServices(agentInv, inventaire) : null;
  const action = agentInv && etape === 5 ? premiereAction(agentInv, inventaire) : null;
  const projet = inventaire?.manifest && typeof inventaire.manifest.project === "string" ? inventaire.manifest.project : agent?.verifications?.manifeste?.projet || null;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Ajouter un serveur</h1>
          <p>{titreSous}</p>
        </div>
        <div className="tt-d">
          <button type="button" className="bt disc" onClick={onFermer}>
            {etape === 5 ? "Terminer" : etape === 3 || etape === -1 ? "Fermer" : "Annuler"}
          </button>
        </div>
      </div>
      <p className="ag-annonce" aria-live="polite" role="status">
        {annonce}
      </p>
      <div className="gc-enr">
        <Etapes courante={etape} agent={agentInv} />
        <div className="gc-col gc-grow">
          {etape === 0 ? (
            <section className="pn">
              <header className="pn-t">
                <b>1 · Installer l&apos;agent sur le serveur</b>
              </header>
              <div className="pn-c">
                <div className="cmd">
                  <div>
                    <span className="t5">#</span> <span className="t3">Sur le serveur (Linux, systemd), une seule commande :</span>
                  </div>
                  <div id="ag-commande" data-installation>
                    <span className="t5">$</span> {uneCommande || "…"}
                  </div>
                </div>
                <ol className="t3 ag-etapes" data-ce-que-fait>
                  <li>installe l&apos;agent, empreinte SHA-256 vérifiée avant toute installation ;</li>
                  <li>crée le compte système <span className="mono">kantama</span> (sans shell, groupe docker) et ses dossiers protégés ;</li>
                  <li>rattache le serveur avec ce code, affiche son empreinte (6 mots) et attend votre approbation ici ;</li>
                  <li>crée le service <span className="mono">kantama-agent</span>, qui se reconnecte et redémarre avec le serveur.</li>
                </ol>
                <details className="ag-manuel">
                  <summary>Installation manuelle (sans le script complet, ou sans systemd)</summary>
                  <div className="cmd">
                    <div>
                      <span className="t5">#</span> <span className="t3">Installer l&apos;agent seul, empreinte vérifiée par le script</span>
                    </div>
                    <div>
                      <span className="t5">$</span> curl -fsSL {origine}/installer.sh | sh
                    </div>
                    <div>
                      <span className="t5">#</span> <span className="t3">Puis rattacher ce serveur avec le code à usage unique :</span>
                    </div>
                    <div>
                      <span className="t5">$</span> {commande || "…"}
                    </div>
                  </div>
                  <p className="t3 ag-dist" data-distribution>
                    {dernier === undefined ? (
                      "Lecture de la dernière version publiée…"
                    ) : dernier ? (
                      <>
                        Agent <b>{dernier.version}</b> · téléchargement direct :{" "}
                        {(["kantama-linux-amd64", "kantama-linux-arm64", "kantama-windows-amd64.exe"] as const).map((f, n) => (
                          <span key={f}>
                            {n ? " · " : ""}
                            <a href={`/telecharger/${dernier.version}/${f}`}>{f.replace("kantama-", "")}</a>
                          </span>
                        ))}{" "}
                        · <a href={`/telecharger/${dernier.version}/SHA256SUMS`}>empreintes SHA-256</a>
                        {dernier.fichiers["kantama-linux-amd64"] ? (
                          <>
                            {" "}
                            (linux-amd64 : <span className="mono">{dernier.fichiers["kantama-linux-amd64"].slice(0, 16)}…</span>)
                          </>
                        ) : null}
                      </>
                    ) : (
                      "Aucune version de l'agent n'est encore publiée sur ce serveur : le script d'installation ne trouvera rien."
                    )}
                  </p>
                </details>
                <div className="gc-code">
                  <div>
                    <span className="t3">Code à usage unique</span>
                    <b className="mono">{code?.code ?? "…"}</b>
                  </div>
                  <div className="gc-code-d">
                    <span className="t3">Expire dans</span>
                    <b className="mono">{code ? compteARebours(reste) : "—"}</b>
                  </div>
                  <button
                    type="button"
                    className="bt sec"
                    disabled={!code || reste <= 0}
                    onClick={async () => {
                      const ok = await copier(uneCommande, () => {
                        const n = document.getElementById("ag-commande");
                        if (n) window.getSelection()?.selectAllChildren(n);
                      });
                      setCopie(ok);
                      setTimeout(() => setCopie(false), 2000);
                    }}
                  >
                    <Icone nom={copie ? "check" : "copy"} />
                    {copie ? "Copiée" : "Copier la commande"}
                  </button>
                </div>
                <div className="gc-note">
                  <Icone nom="radio-tower" />
                  <span>
                    La console écoute en direct : dès que l&apos;agent appelle Kantama avec ce code, l&apos;assistant passe seul à la comparaison de l&apos;empreinte. Le code ne sert qu&apos;une fois, pendant 15 minutes, et
                    n&apos;autorise aucun ordre ; l&apos;agent n&apos;ouvre aucun port.
                  </span>
                </div>
                <div className="gc-bts">
                  {reste <= 0 && code ? (
                    <button type="button" className="bt sec" onClick={nouveauCode}>
                      <Icone nom="refresh-cw" />
                      Nouveau code
                    </button>
                  ) : null}
                  <button type="button" className="bt sec" disabled={!code || reste <= 0} onClick={() => setLance(true)}>
                    J&apos;ai lancé la commande
                    <Icone nom="arrow-right" />
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {etape === 1 ? (
            <section className="pn">
              <header className="pn-t">
                <b>2 · En attente de l&apos;agent</b>
              </header>
              <div className="pn-c">
                <div className="gc-att">
                  <span className="gc-anneau">
                    <Icone nom="server" />
                  </span>
                  <b>Kantama attend l&apos;appel de l&apos;agent…</b>
                  <p>
                    Dès que l&apos;agent se présente avec le code <span className="mono">{code?.code}</span>, ses 6 mots d&apos;empreinte s&apos;affichent ici, sans recharger la page.
                  </p>
                  <div className="gc-code gc-code-c">
                    <div>
                      <span className="t3">Code</span>
                      <b className="mono">{code?.code}</b>
                    </div>
                    <div className="gc-code-d">
                      <span className="t3">Expire dans</span>
                      <b className="mono">{compteARebours(reste)}</b>
                    </div>
                    <button type="button" className="bt disc" onClick={nouveauCode}>
                      <Icone nom="refresh-cw" />
                      Nouveau code
                    </button>
                  </div>
                </div>
                <div className="lb">Journal de la connexion</div>
                <div className="cmd">
                  <div>
                    <span className="t4">{heure(code?.emis_le)}</span> code {code?.code} émis
                  </div>
                  <div>
                    <span className="t4">{heure(t)}</span> {reste > 0 ? "aucune connexion pour l'instant" : "code expiré : émettez-en un nouveau"}
                  </div>
                </div>
                <div className="gc-bts">
                  <button type="button" className="bt disc" onClick={() => setLance(false)}>
                    <Icone nom="arrow-left" />
                    Revoir la commande
                  </button>
                </div>
              </div>
            </section>
          ) : null}

          {etape === 2 && agent ? (
            <section className="pn">
              <header className="pn-t">
                <b>3 · Comparer l&apos;empreinte de l&apos;agent</b>
              </header>
              <div className="pn-c">
                <p className="gc-p">
                  L&apos;agent <b>{agent.hote}</b> s&apos;est présenté ({agent.systeme ?? "système inconnu"}{agent.version ? ` · v${agent.version}` : ""}, {ilYA(agent.cree_le, t)}). Sur le serveur, la commande
                  affiche « Empreinte de cet agent » : vérifiez que ce sont <b>les mêmes 6 mots, dans le même ordre</b>, puis recopiez-les (ou les 16 caractères).
                </p>
                <div className="gc-cmp">
                  <div>
                    <span className="t3">
                      <Icone nom="monitor" />
                      Dans la console
                    </span>
                    <MotsEmpreinte empreinte={agent.empreinte} groupee={agent.empreinte_groupee} />
                  </div>
                  <div>
                    <span className="t3">
                      <Icone nom="terminal" />
                      Sur {agent.hote} (sortie de la commande)
                    </span>
                    <label className={`ag-saisie ${etatSaisie === "ok" ? "ok" : etatSaisie ? "ko" : ""}`}>
                      <input
                        value={saisie}
                        onChange={(e) => setSaisie(e.target.value)}
                        placeholder="les 6 mots, ou xxxx xxxx xxxx xxxx"
                        aria-label="Empreinte affichée par l'agent sur le serveur : 6 mots ou 16 caractères"
                        aria-invalid={etatSaisie === "ko" || etatSaisie === "illisible"}
                        autoComplete="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        maxLength={96}
                      />
                      {etatSaisie ? <Icone nom={etatSaisie === "ok" ? "circle-check" : "circle-x"} /> : null}
                    </label>
                    <small className="t4 ag-saisie-aide" aria-live="polite">
                      {etatSaisie === "ok"
                        ? "Identique : c'est bien cet agent."
                        : etatSaisie === "illisible"
                          ? "Illisible : un mot mal recopié, ou des mots dans le désordre."
                          : "Casse, accents et espaces sans importance."}
                    </small>
                  </div>
                </div>
                {etatSaisie === "ko" ? (
                  <p className="k-err" role="alert">
                    <Icone nom="alert-triangle" />
                    Les empreintes diffèrent. N&apos;approuvez pas : un autre programme a peut-être utilisé votre code. Refusez cet agent et émettez un nouveau code.
                  </p>
                ) : null}
                <div className="gc-q">
                  <b>Les deux empreintes sont-elles identiques ?</b>
                  <div className="gc-bts">
                    <button type="button" className="bt danger" onClick={() => decider("refus")} disabled={!!enCours}>
                      <Icone nom="octagon-x" />
                      {enCours === "refus" ? "Refus…" : "Elles diffèrent"}
                    </button>
                    <button type="button" className={`bt bleu grand${enCours === "approbation" ? " ga-att" : ""}`} onClick={() => decider("approbation")} disabled={!identique || !!enCours}>
                      <Empreinte />
                      {enCours === "approbation" ? "Approbation…" : "Approuver avec ma passkey"}
                    </button>
                  </div>
                </div>
              </div>
            </section>
          ) : null}

          {etape === 2 && agent ? <Verifications agent={agent} t={t} /> : null}
          {etape === 2 && agent ? (
            <Panneau titre="Conteneurs trouvés">
            {agent.verifications?.conteneurs?.length ? (
              <table className="tb">
                <thead>
                  <tr>
                    <th>Conteneur</th>
                    <th>Image</th>
                    <th>État</th>
                  </tr>
                </thead>
                <tbody>
                  {agent.verifications.conteneurs.slice(0, 12).map((c) => (
                    <tr key={c.nom}>
                      <td className="mono">{c.nom}</td>
                      <td className="mono t3">{c.image}</td>
                      <td>
                        <span className={`et ${c.etat === "running" ? "et-ok" : "et-n"}`}>
                          <i className={`d ${c.etat === "running" ? "ok" : ""}`} />
                          {c.etat === "running" ? "en marche" : c.etat}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="gc-p">{agent.verifications?.docker?.version ? "Aucun conteneur en cours sur ce serveur." : "Docker n'a pas répondu à l'agent : aucun conteneur listé."}</p>
            )}
          </Panneau>
          ) : null}

          {etape === 3 && agent ? (
            <section className="pn">
              <header className="pn-t">
                <b>4 · Connexion de l&apos;agent</b>
              </header>
              <div className="pn-c">
                <div className="gc-att">
                  <span className="gc-anneau">
                    <Icone nom="plug" />
                  </span>
                  <b>Approuvé. {agent.hote} reçoit vos passkeys et ouvre sa connexion…</b>
                  <p>
                    L&apos;agent interroge Kantama toutes les quelques secondes : dès son premier signe de vie, l&apos;assistant passe aux services. S&apos;il ne vient pas, vérifiez sur le serveur{" "}
                    <span className="mono">sudo systemctl status kantama-agent</span>.
                  </p>
                </div>
                <Confiance confiance={passkeysConnues(confiance, inventaire)} passkeys={passkeys} />
              </div>
            </section>
          ) : null}

          {etape === 5 && agent && services && action ? (
            <>
              <section className="pn">
                <header className="pn-t">
                  <b>5 · Services vus par l&apos;agent</b>
                  <span className="et et-ok">
                    <i className="d ok" />
                    Connecté
                  </span>
                </header>
                <div className="pn-c">
                  {services.genre === "attente" ? (
                    <p className="gc-p">
                      <Icone nom="hourglass" /> {agent.hote} est connecté ; il lit Docker et son kantama.yaml, l&apos;inventaire arrive dans quelques secondes.
                    </p>
                  ) : services.genre === "ancien" ? (
                    <p className="gc-p">
                      Cet agent (version {services.version ?? "inconnue"}) est antérieur à la découverte des services : il n&apos;annonce que ce que déclare son kantama.yaml. Mettez-le à jour (version 1.1.0 ou
                      plus récente) pour qu&apos;il propose lui-même un kantama.yaml à partir de Docker.
                    </p>
                  ) : services.genre === "lecture" ? (
                    <p className="gc-p">
                      <Icone nom="hourglass" /> Première lecture de Docker en cours (quelques minutes au plus après la connexion).
                    </p>
                  ) : services.genre === "erreur" ? (
                    <p className="k-err">
                      <Icone nom="alert-triangle" />
                      L&apos;agent n&apos;a pas pu lire Docker : {services.message}
                    </p>
                  ) : (
                    <p className="gc-p">
                      <b>{services.declares}</b> service{services.declares > 1 ? "s" : ""} déclaré{services.declares > 1 ? "s" : ""} dans kantama.yaml · <b>{services.nonSuivis}</b> service
                      {services.nonSuivis > 1 ? "s" : ""} Docker non suivi{services.nonSuivis > 1 ? "s" : ""}
                      {services.composeProjet ? (
                        <>
                          {" "}
                          · projet compose <span className="mono">{services.composeProjet}</span>
                        </>
                      ) : null}
                      .
                    </p>
                  )}
                  {projet && inventaire?.decouverte ? (
                    <Decouverte d={inventaire.decouverte as DecouverteVue} base={`/projets/${encodeURIComponent(projet)}`} versionAgent={agent.version} />
                  ) : services.genre === "vu" && services.propose ? (
                    <div className="cmd">
                      <div>
                        <span className="t5">#</span> <span className="t3">Sur le serveur : écrire le kantama.yaml proposé, puis redémarrer l&apos;agent</span>
                      </div>
                      <div>
                        <span className="t5">$</span> sudo kantama agent decouvrir --ecrire /etc/kantama/kantama.yaml
                      </div>
                      <div>
                        <span className="t5">$</span> sudo systemctl restart kantama-agent
                      </div>
                    </div>
                  ) : null}
                </div>
              </section>

              <section className="pn">
                <header className="pn-t">
                  <b>6 · Première action</b>
                </header>
                <div className="pn-c">
                  {action.genre === "actions" ? (
                    <div className="gc-kv">
                      <span>
                        <Icone nom="play" />
                        <em className="ag-txt">
                          Le projet <b>{action.projet}</b> déclare{" "}
                          {action.actions.map((a, i) => (
                            <Fragment key={a}>
                              {i ? ", " : ""}
                              <code>{a}</code>
                            </Fragment>
                          ))}
                          {" "}: lancez-en une, signée par votre passkey.
                        </em>
                      </span>
                      <Link className="bt bleu" href={`/projets/${encodeURIComponent(action.projet)}/actions`}>
                        <Icone nom="arrow-right" />
                        Actions
                      </Link>
                    </div>
                  ) : action.genre === "manifeste" ? (
                    <div className="gc-kv">
                      <span>
                        <Icone nom="file-code" />
                        Aucune action déclarée pour l&apos;instant : écrivez le kantama.yaml (proposé ci-dessus), redémarrez l&apos;agent, puis acceptez la dérive « kantama.yaml ».
                      </span>
                      {action.projet ? (
                        <Link className="bt sec" href={`/projets/${encodeURIComponent(action.projet)}/reglages`}>
                          <Icone nom="arrow-right" />
                          Réglages
                        </Link>
                      ) : null}
                    </div>
                  ) : (
                    <p className="gc-p">
                      <Icone nom="hourglass" /> En attente du premier inventaire de l&apos;agent.
                    </p>
                  )}
                  <div className="gc-fin">
                    <span className="gc-fin-i">
                      <Icone nom="check" />
                    </span>
                    <div>
                      <b>
                        {agent.hote} est gardé par l&apos;agent {idCourt(agent.id)}
                      </b>
                      <p>Il n&apos;exécutera que des ordres signés par les passkeys qu&apos;il connaît, et seulement les actions de son kantama.yaml.</p>
                    </div>
                  </div>
                  <Confiance confiance={passkeysConnues(confiance, inventaire)} passkeys={passkeys} />
                  <div className="lb">Ensuite</div>
                  <div className="gc-kv">
                    <span>
                      <Icone nom="terminal" />
                      <em className="ag-txt">
                        Le service <code>kantama-agent</code> garde la connexion (installation manuelle : <code>kantama agent connecter --central … --manifeste kantama.yaml</code>)
                      </em>
                    </span>
                  </div>
                  <div className="gc-kv">
                    <span>
                      <Icone nom="network" />
                      Voir le serveur dans {projet ? `le projet ${projet}` : "son projet"}
                    </span>
                    {projet ? (
                      <Link className="bt disc" href={`/projets/${encodeURIComponent(projet)}`}>
                        <Icone nom="arrow-right" />
                        Projet
                      </Link>
                    ) : null}
                  </div>
                  <div className="gc-kv">
                    <span>
                      <Icone nom="bell" />
                      Alertes par défaut : agent muet, sondes de santé, certificats
                    </span>
                    <Link className="bt disc" href="/alertes">
                      <Icone nom="arrow-right" />
                      Alertes
                    </Link>
                  </div>
                  <div className="gc-kv">
                    <span>
                      <Icone nom="archive" />
                      Planifier la sauvegarde et son essai de restauration (bloc backups)
                    </span>
                    <Link className="bt disc" href="/sauvegardes">
                      <Icone nom="arrow-right" />
                      Sauvegardes
                    </Link>
                  </div>
                </div>
              </section>
            </>
          ) : null}

          {etape === -1 && agent ? (
            <section className="pn">
              <header className="pn-t">
                <b>Agent {agent.statut === "refused" ? "refusé" : "révoqué"}</b>
              </header>
              <div className="pn-c">
                <p className="gc-p">
                  {agent.hote} ne recevra aucun ordre. Pour rattacher ce serveur, recommencez avec un nouveau code : l&apos;agent devra se présenter à nouveau.
                </p>
              </div>
            </section>
          ) : null}

          {erreur ? (
            <p className="k-err" role="alert">
              <Icone nom="alert-triangle" />
              <span>
                {erreur}
                {limite ? (
                  <>
                    {" "}
                    <Link href="/formule">Voir la formule</Link>
                  </>
                ) : null}
              </span>
            </p>
          ) : null}
          {etape === 2 ? null : <Garanties />}
        </div>
      </div>
    </>
  );
}

/** Passkeys que l'agent a reçues à son approbation (événement agent.confiance_remise du flux). */
function Confiance({ confiance, passkeys }: { confiance: string[] | null; passkeys: PasskeyVue[] }) {
  return (
    <>
      <div className="lb">Passkeys connues de l&apos;agent</div>
      {confiance === null ? (
        <div className="gc-kv">
          <span className="t3">
            <Icone nom="hourglass" />
            L&apos;agent récupère la liste de confiance à sa prochaine interrogation…
          </span>
        </div>
      ) : (
        confiance.map((p) => {
          const pk = passkeys.find((x) => x.id.startsWith(p));
          return (
            <div className="gc-kv" key={p}>
              <span>
                <Icone nom="key-round" />
                {pk ? pk.libelle : `Passkey ${p.slice(0, 8)}…`}
              </span>
              <span className="t3">{pk?.cet_appareil ? "cet appareil" : "transmise"}</span>
            </div>
          );
        })
      )}
    </>
  );
}

/** C:enrol-verifs — ce que l'agent a constaté sur son serveur, relu ici (informatif). */
function Verifications({ agent, t }: { agent: AgentAvecVerifs; t: number }) {
  const v = agent.verifications;
  const ecart = v?.ecart_horloge_s;
  const lignes: [("ok" | "cours" | "att" | "ko"), string, string][] = [
    ["ok", "Connexion établie", `${agent.hote} s'est présenté avec le code · ${ilYA(agent.cree_le, t)}`],
    v?.binaire_sha256 ? ["ok", "Binaire de l'agent", `sha256 ${v.binaire_sha256.slice(0, 8)}…${v.binaire_sha256.slice(-4)}`] : ["att", "Binaire de l'agent", "empreinte non communiquée"],
    ["ok", `Version ${agent.version ?? "inconnue"}`, agent.systeme ?? "système inconnu"],
    v?.docker?.version ? ["ok", `Docker ${v.docker.version} détecté`, `${v.conteneurs?.length ?? 0} conteneur(s) en cours`] : ["ko", "Docker", v?.docker?.error ?? "non vérifié"],
    v?.manifeste
      ? v.manifeste.erreur
        ? ["ko", "kantama.yaml illisible", v.manifeste.erreur]
        : ["ok", "kantama.yaml lu", `${v.manifeste.actions} action(s) déclarée(s) · ${v.manifeste.environnements.length} environnement(s)`]
      : ["att", "kantama.yaml", "non fourni à l'enrôlement : l'agent proposera le sien après sa connexion"],
    ecart === null || ecart === undefined ? ["att", "Horloge", "non mesurée"] : Math.abs(ecart) <= 30 ? ["ok", "Horloge synchronisée", `écart mesuré avec Kantama : ${ecart} s`] : ["ko", "Horloge décalée", `écart de ${ecart} s : les ordres seraient refusés`],
  ];
  const ok = lignes.filter((l) => l[0] === "ok").length;
  return (
    <Panneau titre="Vérifications de l'agent" droite={`${ok} sur ${lignes.length}`}>
      {lignes.map(([e, b, d]) => (
        <div className={`gc-ck ${e === "ko" ? "att k-ko" : e}`} key={b}>
          <span>
            <Icone nom={e === "ok" ? "check" : e === "cours" ? "loader" : e === "ko" ? "x" : "circle-dashed"} />
          </span>
          <div>
            <b>{b}</b>
            <small className="mono">{d}</small>
          </div>
        </div>
      ))}
    </Panneau>
  );
}

type Battements = { attendu_ms: number; agents: Record<string, [number, number][]> };

/** Délai des battements : écart entre deux signes de vie, mesuré par l'horloge du central (en mémoire). */
const ENTETES_AGENTS = ["Serveur", "Projet", "Version", "Battement", "Connexion", "File d'envoi", "Empreinte", "État", ""];

function DelaiBattements({ agents: liste }: { agents: AgentVue[] | null }) {
  const agents = liste ?? [];
  const [b, setB] = useState<Battements | null>(null);
  useEffect(() => {
    const lire = () => api.get<Battements>("/v1/agents-battements").then(setB, () => undefined);
    lire();
    const i = setInterval(lire, 15000);
    return () => clearInterval(i);
  }, []);
  const avec = agents.filter((a) => a.statut === "approved" && (b?.agents[a.id]?.length ?? 0) > 1);
  // En lecture : le graphe vide, à sa hauteur (le panneau d'à côté, ou de dessous au téléphone, ne bouge pas).
  if (!b || !liste) return <GrapheAttente h={180} unite="ms" series={Math.max(1, agents.filter((a) => a.statut === "approved").length)} />;
  if (avec.length === 0) return <p className="gc-p">Les écarts entre battements s&apos;affichent dès que les agents connectés en ont envoyé deux (toutes les {b ? b.attendu_ms / 1000 : 15} s).</p>;
  const n = Math.max(...avec.map((a) => b.agents[a.id].length));
  const debut = Math.min(...avec.map((a) => b.agents[a.id][0][0]));
  const fin = Math.max(...avec.map((a) => b.agents[a.id][b.agents[a.id].length - 1][0]));
  const hm = new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const xs = [0, 0.25, 0.5, 0.75, 1].map((k) => hm.format(new Date((debut + k * (fin - debut)) * 1000)));
  return (
    <Graphe h={180} xs={xs} unite="ms"
      series={avec.map((a) => {
        const pts = b.agents[a.id];
        return { nom: a.hote, ton: a.muet || !a.connecte ? "rouge" : undefined, vals: Array.from({ length: n }, (_, i) => pts[Math.max(0, pts.length - n + i)]?.[1] ?? 0) };
      })} />
  );
}

/** Version a < b (semver x.y.z ; illisible : non comparable). */
function plusAncienne(a: string | null, b: string): boolean {
  if (!a) return false;
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  if (x.length !== 3 || x.some(isNaN)) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}

/** Fichier publié pour le système annoncé par l'agent (« linux/amd64 » → kantama-linux-amd64). */
function fichierPour(systeme: string | null): string | null {
  if (!systeme || !/^[a-z0-9]+\/[a-z0-9]+$/.test(systeme)) return null;
  const [os, arch] = systeme.split("/");
  return `kantama-${os}-${arch}${os === "windows" ? ".exe" : ""}`;
}

function Agents() {
  const params = useSearchParams();
  const premier = params.get("premier") === "1";
  const selection = params.get("agent");
  const { projets } = useSession();
  const [agents, setAgents] = useState<AgentVue[] | null>(null);
  const [erreur, setErreur] = useState<string | null>(null);
  const [ajout, setAjout] = useState<{ choisi: string | null } | null>(null);
  const ferme = useRef(false);
  const [aRevoquer, setARevoquer] = useState<string | null>(null);
  const [enCours, setEnCours] = useState(false);
  // Mise à jour signée (core.agent.update) : dernière version publiée, ordre préparé.
  const [dernier, setDernier] = useState<Dernier | null>(null);
  const [ordreMaj, setOrdreMaj] = useState<OrdreVue | null>(null);
  const [prepMaj, setPrepMaj] = useState<string | null>(null);
  useEffect(() => {
    fetch("/telecharger/dernier.json", { cache: "no-store" })
      .then((r) => (r.ok ? r.text() : ""))
      .then((x) => setDernier(x ? lireDernier(x) : null))
      .catch(() => setDernier(null));
  }, []);

  const recharger = useCallback(async () => {
    try {
      setAgents(await api.get<AgentVue[]>("/v1/agents"));
      setErreur(null);
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Agents illisibles.");
    }
  }, []);

  useEffect(() => {
    recharger();
    const i = setInterval(recharger, 15000); // battements : « en ligne » / « muet » vieillissent sans événement
    return () => clearInterval(i);
  }, [recharger]);

  useFlux((e) => {
    if (e.type.startsWith("agent.")) recharger();
  });

  useEffect(() => {
    // ?ajout=1&agent=… : reprise de l'assistant sur cet agent (l'étape se déduit de son état au central).
    if (!ferme.current && (premier || params.get("ajout") === "1") && agents && (agents.length === 0 || params.get("ajout") === "1") && !ajout)
      setAjout({ choisi: params.get("ajout") === "1" && selection && agents.some((a) => a.id === selection) ? selection : null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [premier, agents]);

  const tries = useMemo(() => {
    const rang: Record<string, number> = { pending: 0, approved: 1, refused: 2, revoked: 3 };
    return [...(agents ?? [])].sort((a, b) => rang[a.statut] - rang[b.statut] || b.cree_le - a.cree_le);
  }, [agents]);

  async function mettreAJour(a: AgentVue) {
    const p = projets?.find((x) => x.agent?.id === a.id);
    const f = fichierPour(a.systeme);
    const sha = f ? dernier?.fichiers[f] : undefined;
    if (!p || !dernier || !sha) return;
    setPrepMaj(a.id);
    setErreur(null);
    try {
      setOrdreMaj(await api.post<OrdreVue>("/v1/ordres/preparation", { projet: p.nom, env: p.environnements[0], action: "core.agent.update", params: { version: dernier.version, sha256: sha } }));
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Préparation impossible.");
    } finally {
      setPrepMaj(null);
    }
  }

  async function revoquer(id: string) {
    setEnCours(true);
    try {
      await api.post(`/v1/agents/${id}/revocation`);
      setARevoquer(null);
      await recharger();
    } catch (e) {
      setErreur(e instanceof Error ? e.message : "Révocation impossible.");
    } finally {
      setEnCours(false);
    }
  }

  if (ajout && agents) {
    return (
      <Enrolement
        agents={agents}
        choisi={ajout.choisi}
        recharger={recharger}
        onFermer={() => {
          // Fermé : l'adresse perd ?ajout=1 (sinon le rechargement périodique rouvrirait l'assistant).
          ferme.current = true;
          const u = new URL(window.location.href);
          u.searchParams.delete("ajout");
          u.searchParams.delete("premier");
          window.history.replaceState(null, "", u.toString());
          setAjout(null);
        }}
      />
    );
  }

  const enLigne = (agents ?? []).filter((a) => a.statut === "approved" && a.connecte).length;

  return (
    <>
      <div className="tt">
        <div>
          <h1>Agents</h1>
          <p>Un agent par serveur · connexion sortante uniquement</p>
        </div>
        <div className="tt-d">
          <button type="button" className="bt sec" onClick={() => { ferme.current = false; setAjout({ choisi: null }); }} disabled={!agents}>
            <Icone nom="plus" />
            Ajouter un serveur
          </button>
        </div>
      </div>

      {erreur ? (
        <p className="k-err" role="alert">
          <Icone nom="alert-triangle" />
          {erreur}
        </p>
      ) : null}

      <section className="pn gc-fixe">
        <header className="pn-t">
          <b>Serveurs gardés</b>
          <span className="pn-d">
            {agents ? `${agents.length} agent${agents.length > 1 ? "s" : ""} · ${enLigne} en ligne · aucun port ouvert sur vos serveurs` : <Fantome>1 agent · 1 en ligne · aucun port ouvert sur vos serveurs</Fantome>}
          </span>
        </header>
        <div className="pn-c">
          {agents === null ? (
            // Squelette : le tableau lui-même (mêmes en-têtes), une rangée en attente.
            <table className="tb" aria-busy="true">
              <thead>
                <tr>
                  {ENTETES_AGENTS.map((t, i) => (
                    <th key={i}>{t}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td colSpan={ENTETES_AGENTS.length}>
                    <Fantome>serveur · projet · version · battement · connexion</Fantome>
                  </td>
                </tr>
              </tbody>
            </table>
          ) : agents.length === 0 ? (
            <div className="ag-vide">
              <b>{premier ? "Votre espace est prêt. Rattachez votre premier serveur." : "Aucun serveur rattaché."}</b>
              <span>
                Installez l&apos;agent sur un serveur, lancez la commande d&apos;enrôlement avec un code à usage unique, puis comparez son empreinte ici. Il se connecte vers Kantama
                en sortie : aucun port à ouvrir.
              </span>
              <button type="button" className="bt sec" onClick={() => { ferme.current = false; setAjout({ choisi: null }); }}>
                <Icone nom="plus" />
                Ajouter un serveur
              </button>
            </div>
          ) : (
            <table className="tb">
              <thead>
                <tr>
                  <th>Serveur</th>
                  <th>Projet</th>
                  <th>Version</th>
                  <th>Battement</th>
                  <th>Connexion</th>
                  <th title="Ce que l'agent garde pour le central (écrit sur son disque), d'après son dernier battement">File d&apos;envoi</th>
                  <th>Empreinte</th>
                  <th>État</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {tries.map((a) => {
                  const e = etatAgent(a);
                  return (
                    <tr key={a.id} id={`ag-${a.id}`} className={selection === a.id ? "k-sel" : undefined} title={`${idCourt(a.id)} · ${a.systeme ?? ""}`}>
                      <td>
                        <LogoPlateforme id="serveur" taille={13} /> <b>{a.hote}</b>
                      </td>
                      <td>{projets?.find((p) => p.agent?.id === a.id)?.nom ?? <span className="t4">—</span>}</td>
                      <td className="mono">
                        {a.version ?? "—"}
                        {dernier && a.statut === "approved" && plusAncienne(a.version, dernier.version) ? (
                          <span className="et et-bleu ag-maj" title={`Version ${dernier.version} publiée`}>
                            <i className="d bleu" />
                            {dernier.version} publiée
                          </span>
                        ) : null}
                      </td>
                      <td className="mono">{a.statut === "approved" ? <span className={a.connecte && !a.muet ? "" : "rouge"}>{ilYA(a.dernier_signe)}</span> : "—"}</td>
                      <td>{a.statut !== "approved" ? <span className="t4">—</span> : a.connecte ? "sortante · connectée" : a.dernier_signe ? `dernière connexion ${heure(a.dernier_signe).slice(0, 5)}` : "jamais connecté"}</td>
                      <td data-file-attente={a.file ? a.file.pending : ""}>
                        <FileAgent a={a} />
                      </td>
                      <td className="mono t3" title={a.empreinte_groupee}>
                        {a.empreinte_groupee.slice(0, 9)}…
                      </td>
                      <td>
                        <span className={`et ${e.cls}`}>
                          <Point etat={e.point} />
                          {e.texte}
                        </span>
                      </td>
                      <td>
                        <span className="ag-act">
                          {a.statut === "pending" ? (
                            <button type="button" className="bt sec" onClick={() => { ferme.current = false; setAjout({ choisi: a.id }); }}>
                              Comparer l&apos;empreinte
                            </button>
                          ) : null}
                          {(() => {
                            if (!dernier || a.statut !== "approved" || !plusAncienne(a.version, dernier.version)) return null;
                            const p = projets?.find((x) => x.agent?.id === a.id);
                            const f = fichierPour(a.systeme);
                            const signee = !plusAncienne(a.version, "1.8.0"); // core.agent.update existe depuis l'agent 1.8.0
                            if (!p || !f || !dernier.fichiers[f]) return null;
                            if (!signee)
                              return (
                                <span className="t4" title="Cet agent est antérieur à la mise à jour signée (1.8.0) : remplacez son binaire une fois sur le serveur ; les versions suivantes se mettront à jour d'ici.">
                                  mise à jour manuelle
                                </span>
                              );
                            return (
                              <button type="button" className="bt sec-bleu" disabled={!a.connecte || prepMaj !== null} onClick={() => mettreAJour(a)}
                                title={`Télécharger et installer ${dernier.version} (${f}, sha256 ${dernier.fichiers[f].slice(0, 12)}…) : ordre signé`}>
                                <Icone nom="download" />
                                {prepMaj === a.id ? "Préparation…" : "Mettre à jour"}
                              </button>
                            );
                          })()}
                          {a.statut === "approved" && aRevoquer !== a.id ? (
                            <button type="button" className="bt disc" onClick={() => setARevoquer(a.id)}>
                              Révoquer
                            </button>
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {aRevoquer ? (
            <div className="ag-conf" role="alertdialog" aria-labelledby="ag-rv">
              <Icone nom="alert-triangle" />
              <b id="ag-rv">
                Révoquer {agents?.find((a) => a.id === aRevoquer)?.hote} ? Il sera déconnecté et refusera tout ordre. Pour le rattacher de nouveau, il faudra un nouvel enrôlement.
              </b>
              <button type="button" className="bt disc" onClick={() => setARevoquer(null)} disabled={enCours}>
                Annuler
              </button>
              <button type="button" className="bt danger" onClick={() => revoquer(aRevoquer)} disabled={enCours}>
                {enCours ? "Révocation…" : "Révoquer l'agent"}
              </button>
            </div>
          ) : null}
        </div>
      </section>

      {ordreMaj ? (
        <TiroirOrdre
          ordre={ordreMaj}
          onFermer={() => setOrdreMaj(null)}
          onChange={(o) => {
            setOrdreMaj(o);
            recharger();
          }}
        />
      ) : null}

      <div className="gc-2e gc-grow">
        <Panneau titre="Délai des battements" unite="ms">
          <DelaiBattements agents={agents} />
        </Panneau>
        <Panneau titre="Ce qu'un agent accepte">
          {[
            ["pen-line", "Seulement les ordres signés par vos passkeys connues"],
            ["timer", "Jamais un ordre expiré ou déjà joué"],
            ["eye-off", "Il masque les secrets avant d'envoyer une sortie"],
            ["arrow-up-right", "Il se connecte vers Kantama, jamais l'inverse"],
            ["file-code", "Il n'exécute que ce que déclare kantama.yaml"],
          ].map(([i, t]) => (
            <div className="gc-kv gc-kv-l" key={t}>
              <span>
                <Icone nom={i} />
                {t}
              </span>
            </div>
          ))}
        </Panneau>
      </div>
    </>
  );
}

/** Lot H : file d'envoi de l'agent (au dernier battement). Agent d'avant le lot H : rien d'annoncé, file en mémoire. */
function FileAgent({ a }: { a: AgentVue }) {
  const f = a.file;
  if (a.statut !== "approved") return <span className="t4">—</span>;
  if (!f) return <span className="t4" title="Aucun état annoncé : agent d'avant la file écrite sur disque, ou pas encore de battement">—</span>;
  const vieux = f.at ? ` (au battement de ${heure(f.at).slice(0, 5)})` : "";
  if (f.error) return <span className="rouge" title={`Écriture impossible sur le disque de l'agent${vieux}`}>disque : {f.error}</span>;
  if (!f.pending) return <span className="t3" title={`Rien à remonter${vieux}`}>vide</span>;
  return (
    <span className={a.connecte ? "" : "ambre"} title={`${f.bytes} octets${vieux}`}>
      {f.pending} en attente{f.signed ? ` (${f.signed} signé${f.signed > 1 ? "s" : ""})` : ""}
      {f.oldest ? <span className="t3"> · depuis {ilYA(f.oldest)}</span> : null}
      {f.dropped ? <span className="ambre"> · {f.dropped} écarté{f.dropped > 1 ? "s" : ""}</span> : null}
    </span>
  );
}

export default function PageAgents() {
  return (
    <Suspense>
      <Agents />
    </Suspense>
  );
}
