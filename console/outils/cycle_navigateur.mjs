// Essai du cycle de vie de l'espace (lot D) DANS UN VRAI NAVIGATEUR :
//   console (next start) + central (base neuve) + Chrome headless (passkey virtuelle) ; sans agent Go ni Docker :
//   l'agent est une identité Ed25519 qui s'enrôle et se connecte comme le binaire (preuve de connexion, inventaire,
//   reçus signés). Le refus des ordres par le VRAI agent après core.space.close est essayé en Go
//   (agent/internal/central/espace_test.go).
//
//   pnpm build && node outils/cycle_navigateur.mjs DOSSIER_CAPTURES
//
// Parcours (Kantama gratuit, D411) : export complet ouvert à tous → agent connecté → purge à une date injectée (1 an) :
// point de reprise affiché → export JSON téléchargé puis vérifié par le vérificateur de la documentation, CSV → écran
// Espace (rétention, essais garantis) → résiliation : adresse tapée, fermeture signée par la passkey, confirmation,
// l'agent reçoit core.space.close → bandeau partout, lecture seule (écriture refusée), export ouvert → téléphone (390 px).

import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { AIDES, CONSOLE, Cdp, PORT_CHROME, PY, SERVEUR, demarrerServeurs, etape, jusqua, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!CAPTURES) {
  console.error("usage : node outils/cycle_navigateur.mjs DOSSIER_CAPTURES");
  process.exit(2);
}
const BASE = suffixer("kantama_cycle");
const ESPACE = "cycle-de-vie";
const JOUR = 86400;
const TELECHARGEMENTS = join(CAPTURES, "telechargements");
const VERIFICATEUR = resolve(CONSOLE, "..", "docs", "ecrans", "site", "verifier_export.py");
const b64 = (b) => Buffer.from(b).toString("base64url");
const DECLARATIONS = [
  { id: "core.service.restart", label: "Redémarrer un service", level: "single", environments: [], params: [{ name: "service", type: "choice", required: true, choices: ["api"] }] },
  { id: "core.space.close", label: "Fermer l'espace sur cet agent (résiliation)", level: "single", environments: [], params: [] },
  { id: "core.space.reopen", label: "Rouvrir l'espace sur cet agent", level: "single", environments: [], params: [] },
];

/** Un agent factice : enrôlement par code et preuve Ed25519, puis connexion WebSocket comme le binaire. */
function nouvelAgent() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const brute = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const empreinte = createHash("sha256").update(brute).digest().subarray(0, 8).toString("hex");
  const signer = (domaine, ...morceaux) => sign(null, Buffer.concat([Buffer.from(domaine), ...morceaux.flatMap((m) => [Buffer.from([0]), Buffer.from(m)])]), privateKey);
  return { brute, empreinte, signer, id: null, ws: null, recus: [] };
}

async function enroler(central, a, code) {
  const r = await fetch(`${central}/v1/agents/enrolement`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, public_key: b64(a.brute), fingerprint: a.empreinte, hostname: "srv-cycle", version: "0.9.0", os: "linux/amd64", proof: b64(a.signer("kantama/enrolement/v1", code, a.empreinte)) }),
  });
  a.id = (await r.json()).agent_id;
  return r.status;
}

/** Connexion : défi, preuve, « ready », inventaire ; chaque ordre reçu est gardé et reçoit un reçu signé « accepted ». */
async function connecter(central, a, projet) {
  const ws = new WebSocket(central.replace("http", "ws") + "/v1/agents/connexion");
  a.ws = ws;
  const messages = [];
  ws.onmessage = (m) => messages.push(JSON.parse(m.data));
  await jusqua(() => messages.some((m) => m.type === "challenge"), 10000, 50, "défi du central");
  const nonce = Buffer.from(messages.find((m) => m.type === "challenge").nonce, "base64url");
  ws.send(JSON.stringify({ type: "auth", agent_id: a.id, signature: b64(a.signer("kantama/connexion/v1", nonce)), version: "0.9.0" }));
  await jusqua(() => messages.some((m) => m.type === "ready"), 10000, 50, "connexion prête");
  const inventaire = (etat) =>
    ws.send(JSON.stringify({ type: "inventory", services: [], manifest: { project: projet, sha256: "ab".repeat(32), environments: ["production"], actions: DECLARATIONS.map((d) => d.id), declarations: DECLARATIONS }, ...(etat ? { space_state: etat } : {}) }));
  inventaire();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.type !== "order") return;
    const octets = Buffer.from(d.envelope.order, "base64url");
    const o = JSON.parse(octets);
    a.recus.push(o);
    const recu = Buffer.from(JSON.stringify({ v: 1, order_id: o.id, order_sha256: createHash("sha256").update(octets).digest("hex"), agent: a.empreinte, status: "accepted", at: Math.floor(Date.now() / 1000) }));
    ws.send(JSON.stringify({ type: "receipt", receipt: b64(recu), signature: b64(a.signer("kantama/recu/v1", recu)) }));
    if (o.action === "core.space.close") inventaire({ closed: true, closed_at: Math.floor(Date.now() / 1000), closed_by_order: o.id });
  };
  return inventaire;
}

/** Commande d'administration du central (serveur/outils/*.py), sur la base de l'essai. */
function administration(outil, ...args) {
  const r = spawnSync(PY, [join(SERVEUR, "outils", outil), ...args], {
    cwd: SERVEUR,
    encoding: "utf-8",
    env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8", KANTAMA_PUSH_URL: "http://127.0.0.1:9/push-desactive-dans-les-essais" },
  });
  if (r.status !== 0) throw new Error(`outils/${outil} ${args.join(" ")} : ${r.stderr}`);
  return JSON.parse(r.stdout);
}

let nav;
async function main() {
  rmSync(TELECHARGEMENTS, { recursive: true, force: true });
  mkdirSync(TELECHARGEMENTS, { recursive: true });
  const central = await demarrerServeurs(BASE);
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  // Téléchargements : réglés sur le navigateur entier (la cible « page » ne les autorise plus en headless récent).
  const versionChrome = await (await fetch(`http://127.0.0.1:${PORT_CHROME}/json/version`)).json();
  const navigateur = new Cdp(versionChrome.webSocketDebuggerUrl);
  await navigateur.pret;
  await navigateur.envoyer("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: TELECHARGEMENTS });
  const texte = () => cdp.eval("document.body.innerText");
  const ev = (js) => cdp.eval(js);
  const api = (chemin, methode = "GET", corps) =>
    ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)}${corps ? `, headers: {"Content-Type": "application/json"}, body: ${JSON.stringify(JSON.stringify(corps))}` : ""} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const cliquerDans = (sel, re) =>
    jusqua(() => ev(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.getClientRects().length && !x.disabled && new RegExp(${JSON.stringify(re)}, 'i').test(x.innerText.trim())); if (!b) return false; b.click(); return true; })()`), 15000, 250, `bouton /${re}/`);
  const telecharge = (re) => jusqua(() => readdirSync(TELECHARGEMENTS).find((f) => new RegExp(re).test(f) && !f.endsWith(".crdownload")), 20000, 250, `téléchargement /${re}/`);

  etape("Espace : l'export complet de l'Activité est ouvert à tous");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "cycle@exemple.com");
  await remplir("Nom de cet appareil", "PC HP · Windows Hello");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await aller("/activite");
  await voir("Chaîne vérifiable");
  await cliquerDans(".gx-m button", "^Exporter");
  await voir("Activité vérifiable");
  verifier((await api("/v1/activite/export")).statut === 200, "export complet ouvert à tous (Kantama est gratuit)");
  await capturer("export-ouvert");

  etape("Un agent enrôlé, approuvé et connecté (il connaît core.space.close)");
  const agent = nouvelAgent();
  const code = (await api("/v1/agents/codes", "POST")).corps.code;
  verifier((await enroler(central, agent, code)) === 201, "agent enrôlé par code et preuve");
  verifier((await api(`/v1/agents/${agent.id}/approbation`, "POST", { fingerprint: agent.empreinte })).statut === 200, "agent approuvé (empreinte comparée)");
  await connecter(central, agent, "cycle");
  await jusqua(async () => (await api("/v1/projets")).corps.some((p) => p.nom === "cycle"), 15000, 250, "projet annoncé");

  etape("Rétention : purge à une date injectée (J+366, Activité gardée 1 an) ; la page Activité montre le point de reprise");
  const purge = administration("espace.py", "retention", "--a", String(Math.floor(Date.now() / 1000) + 366 * JOUR), "--espace", ESPACE);
  verifier(purge.faits.length === 1 && purge.faits[0].reprise?.jusqua > 0, `purge faite, point de reprise posé (n° 1 à ${purge.faits[0]?.reprise?.jusqua} effacés)`);
  await api("/v1/retours", "POST", { texte: "après la purge" });
  await aller("/activite");
  await voir("Chaîne intacte");
  await voir("vérifiée depuis ce point");
  verifier(/1 an/.test(await texte()), "conservation affichée : 1 an");
  await capturer("activite-point-de-reprise");

  etape("Export de l'Activité : JSON téléchargé puis vérifié hors ligne par le script de la documentation ; CSV");
  await cliquerDans(".gx-m button", "^Exporter");
  await cliquerDans(".k-exp-m button", "Activité vérifiable");
  const fj = await telecharge("^kantama-activite-.*\\.json$");
  const ver = spawnSync(PY, ["-I", "-X", "utf8", VERIFICATEUR, join(TELECHARGEMENTS, fj)], { encoding: "utf-8" });
  verifier(ver.status === 0 && /Export vérifié/.test(ver.stdout) && /point de reprise/.test(ver.stdout), `export vérifié hors ligne (${ver.stdout.split("\n")[0]})`);
  const x = JSON.parse(readFileSync(join(TELECHARGEMENTS, fj), "utf-8"));
  verifier(x.format === "kantama/export-activite/v1" && x.journal.reprise?.jusqua === purge.faits[0].reprise.jusqua && x.agents[0]?.empreinte === agent.empreinte, "export : point de reprise et clé de l'agent présents");
  await cliquerDans(".gx-m button", "^Exporter");
  await cliquerDans(".k-exp-m button", "tableur");
  const fc = await telecharge("^kantama-activite-.*\\.csv$");
  verifier(readFileSync(join(TELECHARGEMENTS, fc), "utf-8").replace(/^﻿/, "").startsWith("seq,date_utc,type,par,details,empreinte"), "CSV lisible (une ligne par événement)");
  await capturer("activite-export");

  etape("Écran Espace : rétention et essais garantis, tout compris");
  await aller("/formule");
  await voir("Activité gardée");
  verifier(/1 an/.test(await texte()) && /au moins un essai réussi chaque jour/.test(await texte()), "écran Espace : rétention (1 an) et essais garantis chaque jour");
  verifier(/Libre : tout est compris/.test(await texte()) && !/Revenir à Solo|Essayer Équipe|Passer à Équipe/.test(await texte()), "aucune offre ni paiement proposé");
  await capturer("espace-tout-compris");

  etape("Résiliation : adresse tapée, fermeture de l'agent signée par la passkey, confirmation forte");
  await voir("Zone dangereuse");
  await cliquerDans(".gx-m button", "^Résilier l.espace$");
  await voir("Les agents refusent aussitôt tout ordre");
  verifier(await ev("[...document.querySelectorAll('.mo [data-agent]')].length === 1"), "l'agent est listé, fermeture à signer");
  await remplir("pour confirmer", ESPACE);
  await voir("adresse exacte");
  await capturer("resiliation-confirmation");
  await cliquerDans(".mo button", "Signer et résilier");
  await voir("Espace résilié", 30000);
  await jusqua(() => agent.recus.some((o) => o.action === "core.space.close"), 15000, 200, "fermeture reçue par l'agent");
  const fermeture = agent.recus.find((o) => o.action === "core.space.close");
  verifier(fermeture.expires_at - fermeture.issued_at > 30 * JOUR - 1, "l'agent a reçu core.space.close, valable 30 jours (agent injoignable : remise à la reconnexion)");
  await jusqua(async () => /fermé : refuse tout ordre/.test(await texte()), 15000, 250, "agent annoncé fermé");
  verifier(await ev("!!document.querySelector('[data-bandeau-resiliation]')"), "bandeau « Espace résilié, lecture seule jusqu'au … »");
  await capturer("espace-resilie");

  etape("Lecture seule : bandeau sur toutes les pages, écriture refusée, export ouvert");
  for (const page of ["/agents", "/activite", "/alertes"]) {
    await aller(page);
    await jusqua(() => ev("!!document.querySelector('[data-bandeau-resiliation]')"), 15000, 250, `bandeau sur ${page}`);
  }
  verifier(true, "bandeau présent sur Agents, Activité, Alertes");
  const refus = await api("/v1/agents/codes", "POST");
  verifier(refus.statut === 403 && refus.corps.detail.code === "espace_resilie", "écriture refusée par le central (403 « espace_resilie »)");
  const prep = await api("/v1/ordres/preparation", "POST", { projet: "cycle", env: "production", action: "core.service.restart", params: { service: "api" } });
  verifier(prep.statut === 403, "aucun ordre ne se prépare plus (hors fermeture et réouverture)");
  await aller("/activite");
  await cliquerDans(".gx-m button", "^Exporter");
  await voir("Activité vérifiable");
  verifier((await api("/v1/activite/export")).statut === 200, "export de l'Activité ouvert pendant la lecture seule");
  await capturer("lecture-seule-export");

  etape("Au téléphone (390 px) : bandeau lisible, sans défilement horizontal");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await aller("/formule");
  await voir("Espace résilié");
  verifier(await ev("document.documentElement.scrollWidth <= window.innerWidth + 1"), "aucun défilement horizontal à 390 px");
  await capturer("T_espace-resilie");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  agent.ws?.close();
  verifier(nav.erreursConsole.filter((e) => !/Failed to load resource/.test(e)).length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` (${nav.erreursConsole.length} réponse(s) d'erreur attendue(s) : 402, 403)` : ""}`);
  if (!existsSync(VERIFICATEUR)) throw new Error("vérificateur introuvable");
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    await nav?.diagnostic();
  })
  .finally(() => terminer());
void AIDES;
