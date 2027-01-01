// Essai du lot H (fiabilité et accès), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent + vrai Docker compose + faux Nimba + faux client SCIM.
//
//   pnpm build && node outils/fiabilite_acces_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Jamais de vrai SMS ni de vraie clé : le central parle à un faux Nimba local (serveur/outils/faux_nimba.py, port tiré
// entre 18000 et 18999, clés tirées au hasard). Parcours :
//   1. Mes notifications : numéro vérifié par un code reçu (faux Nimba), SMS des pannes activés ;
//   2. Provisionnement (SCIM) : jeton créé avec la passkey, faux client SCIM (style Okta puis Entra ID) à travers le relais
//      de la console : création, filtre, désactivation ; journal des appels, membre désactivé dans Membres ;
//   3. file d'envoi : le vrai agent exécute un ordre, le réseau tombe (relais coupé) pendant l'exécution, le résultat
//      signé est écrit sur son disque ; l'agent est TUÉ puis relancé pendant la coupure (sa file est relue) ; l'agent
//      muet part par SMS (texte fixe) ; au retour du réseau, le résultat arrive, une seule fois, et la file se vide.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { AIDES, attendre, CONSOLE_URL, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, portLibre, PY, SERVEUR, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/fiabilite_acces_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const PROJET_COMPOSE = `kantama-essai-${SUFFIXE || "nav"}-fa`;
const BASE = suffixer("kantama_fiabilite");
const ESPACE = "fiabilite";
const TEXTE_AGENT = "Kantama : un agent ne répond plus. Ouvrez la console pour le voir.";

const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-fa-nav-"));
const compose = join(dossier, "compose.yml");

// ── Relais TCP : le seul chemin de l'agent vers le central ; le couper, c'est couper le réseau. ──
let relais = null;
const prises = new Set();
function ouvrirRelais(port, cible) {
  return new Promise((ok) => {
    relais = net.createServer((c) => {
      const d = net.connect(cible, "127.0.0.1");
      prises.add(c).add(d);
      const fin = () => {
        c.destroy();
        d.destroy();
        prises.delete(c);
        prises.delete(d);
      };
      c.on("error", fin).on("close", fin);
      d.on("error", fin).on("close", fin);
      c.pipe(d);
      d.pipe(c);
    });
    relais.listen(port, "127.0.0.1", ok);
  });
}
function couperRelais() {
  return new Promise((ok) => {
    relais.close(() => ok());
    for (const p of prises) p.destroy();
    prises.clear();
  });
}

async function portEssai() {
  for (;;) {
    const p = 18000 + Math.floor(Math.random() * 1000);
    if (await portLibre(p)) return p;
  }
}

let nav;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  etape(`Faux Nimba, projet compose « ${PROJET_COMPOSE} », central, console, navigateur, relais`);
  const portNimba = await portEssai();
  const sid = `sid_${randomBytes(6).toString("hex")}`;
  const secret = randomBytes(24).toString("base64url");
  const nimba = `http://127.0.0.1:${portNimba}`;
  lancer(PY, [join(SERVEUR, "outils", "faux_nimba.py"), "--port", String(portNimba), "--service-id", sid, "--secret", secret], { cwd: SERVEUR });
  await jusqua(async () => (await fetch(`${nimba}/_essai/envois`)).ok, 15000, 200, "faux Nimba");
  const envoisNimba = async () => (await (await fetch(`${nimba}/_essai/envois`)).json()).envois;

  writeFileSync(compose, `name: ${PROJET_COMPOSE}\nservices:\n  outil:\n    image: busybox:1.37.0\n    command: [sleep, "86400"]\n`);
  const up = docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: essai-fiabilite, label: Essai fiabilité}
environments: [production]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - id: outil.attendre
    label: Attendre puis répondre
    level: single
    params:
      - {name: texte, label: Texte à répéter, type: string, required: true, max_length: 200}
    run: {service: outil, command: [sh, -c, "sleep 8; echo \\"[$0]\\"", "{texte}"]}
`,
  );
  const central = await demarrerServeurs(BASE, {
    journal: process.env.KANTAMA_DEBUG ? "info" : "warning",
    envCentral: {
      KANTAMA_NIMBA_URL: nimba, KANTAMA_NIMBA_SERVICE_ID: sid, KANTAMA_NIMBA_SECRET: secret, KANTAMA_NIMBA_EXPEDITEUR: "Kantama",
      // Agent muet en quelques secondes (battements rapprochés) : la coupure ouvre l'alerte, qui part par SMS.
      KANTAMA_BATTEMENT_S: "2", KANTAMA_MUET_S: "8", KANTAMA_SURVEILLANCE_S: "1",
    },
  });
  const portCentral = Number(new URL(central).port);
  const portRelais = await portAuHasard();
  await ouvrirRelais(portRelais, portCentral);
  const parRelais = `http://127.0.0.1:${portRelais}`;
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const api = (chemin) => cdp.eval(`fetch(${JSON.stringify(chemin)}).then(r => r.json())`);

  etape("Espace par passkey, agent enrôlé PAR LE RELAIS et approuvé, formule Entreprise");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "fa@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etatAgent = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", parRelais, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const connecter = () => lancer(AGENT, ["agent", "connecter", "--central", parRelais, "--manifeste", manifeste, "--dossier", etatAgent]);
  let agent = connecter();
  await jusqua(() => cdp.eval("fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === 'essai-fiabilite'))"), 60000, 500, "projet annoncé");
  const f = spawnSync(PY, [join(SERVEUR, "outils", "formule.py"), "changer", ESPACE, "entreprise", "--raison", "essai du lot H"], {
    cwd: SERVEUR, encoding: "utf-8", env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8" },
  });
  if (f.status !== 0) throw new Error(f.stderr);
  const agentId = await jusqua(async () => (await api("/v1/agents")).find((a) => a.statut === "approved")?.id, 15000, 300, "agent approuvé");
  await jusqua(async () => (await api(`/v1/agents/${agentId}`)).file?.persistent === true, 30000, 500, "état de la file au battement");
  verifier(true, "agent connecté par le relais ; sa file d'envoi, écrite sur le disque, est annoncée à chaque battement");

  etape("Mes notifications : numéro vérifié par un code reçu par SMS (faux Nimba), SMS des pannes activés");
  await aller("/alertes/notifications");
  await voir("SMS des pannes");
  await remplir("Numéro de téléphone", "+224 621 00 00 07");
  await cliquer("Recevoir un code");
  await voir("Code envoyé par SMS");
  const verif = await jusqua(async () => (await envoisNimba()).find((x) => x.genre === "verification" && x.to === "224621000007"), 10000, 250, "code chez le faux Nimba");
  verifier(verif.sender_name === "Kantama" && verif.message.includes(verif.code) && !/http/.test(verif.message), `code envoyé par la route des codes, expéditeur « ${verif.sender_name} », sans lien`);
  await remplir("Code reçu", verif.code);
  await cliquer("^Vérifier$");
  await voir("Numéro vérifié");
  await jusqua(() => cdp.eval("(() => { const c = document.querySelector('[data-case=sms] input'); if (!c || c.disabled) return false; if (!c.checked) c.click(); return true; })()"), 15000, 250, "case SMS");
  await jusqua(async () => (await api("/v1/moi/alertes")).sms === true, 10000, 250, "SMS activés");
  const pref = await api("/v1/moi/alertes");
  verifier(pref.telephone.numero === "+224621000007" && pref.envois[0].numero !== "+224621000007", "numéro gardé après le code ; tronqué dans les derniers SMS");
  await capturer("mes-notifications");

  etape("Provisionnement (SCIM) : jeton créé avec la passkey, faux client SCIM à travers la console");
  await aller("/provisionnement");
  await voir("Adresse de base SCIM");
  await cliquer("Créer le jeton avec ma passkey");
  const jeton = await jusqua(() => cdp.eval("(document.querySelector('[data-jeton]') || {}).innerText"), 20000, 250, "jeton affiché une fois");
  const adresse = await cdp.eval("document.querySelector('[data-adresse]').innerText.trim()");
  verifier(/^kscim_/.test(jeton.trim()) && adresse === `${CONSOLE_URL}/v1/scim/v2`, `jeton montré une fois ; adresse ${adresse}`);
  await capturer("scim-jeton");
  const J = jeton.trim();
  const scim = (methode, chemin, corps, j = J) =>
    fetch(`${adresse}${chemin}`, { method: methode, headers: { Authorization: `Bearer ${j}`, "Content-Type": "application/scim+json", Accept: "application/scim+json" }, body: corps ? JSON.stringify(corps) : undefined });
  verifier((await (await scim("GET", "/ServiceProviderConfig")).json()).patch.supported === true, "ServiceProviderConfig lu à travers le relais de la console");
  const refus = await scim("GET", "/Users", null, "kscim_faux");
  verifier(refus.status === 401 && (await refus.json()).schemas[0] === "urn:ietf:params:scim:api:messages:2.0:Error", "jeton faux : 401 au format SCIM");
  const creer = async (email, prenom, nom) => {
    const r = await scim("POST", "/Users", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: email, name: { givenName: prenom, familyName: nom },
      emails: [{ value: email, primary: true, type: "work" }], active: true, externalId: randomBytes(4).toString("hex") });
    if (r.status !== 201) throw new Error(`création SCIM ${r.status} ${await r.text()}`);
    return r.json();
  };
  const awa = await creer("awa@acme-fa.com", "Awa", "Camara"); // style Okta
  const binta = await creer("binta@acme-fa.com", "Binta", "Diallo");
  const trouve = await (await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "BINTA@acme-fa.com"')}`)).json();
  verifier(trouve.totalResults === 1 && trouve.Resources[0].id === binta.id, "filtre userName eq (insensible à la casse)");
  const patch = await scim("PATCH", `/Users/${binta.id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "active", value: "False" }] });
  verifier(patch.status === 200 && (await patch.json()).active === false, "désactivation style Entra ID (« Replace », « False » en texte)");
  await aller("/provisionnement");
  await jusqua(() => cdp.eval("document.querySelectorAll('[data-appel]').length >= 5"), 15000, 300, "journal des appels");
  const journalScim = await cdp.eval("document.querySelector('[data-journal-scim]').innerText");
  verifier(/PATCH \/Users\//.test(journalScim) && /désactivé/.test(journalScim) && !journalScim.includes(J), "journal des appels : PATCH « désactivé », jamais le jeton");
  verifier((await cdp.eval("document.querySelector('[data-suspendus]').innerText")) === "1" && (await cdp.eval("document.querySelector('[data-en-attente]').innerText")) === "1", "1 membre en attente, 1 désactivé");
  await capturer("scim-journal");
  await aller("/membres");
  await voir("désactivé par le fournisseur");
  verifier(await cdp.eval(`/Awa Camara[\\s\\S]*en attente d.approbation/.test(document.body.innerText)`), "Awa créée par SCIM : en attente d'approbation");
  await capturer("membres-scim");

  etape("Désactivation annulée (D197, révisée le 2026-11-17) : SCIM ne tient plus les membres, un gestionnaire réactive dans la console");
  verifier(await cdp.eval("!document.querySelector('[data-reactiver]')"), "tant que SCIM tient les membres, pas de « Réactiver » : le fournisseur fait foi");
  const revoque = await cdp.eval("fetch('/v1/scim/jeton', { method: 'DELETE' }).then(r => r.status)");
  verifier(revoque === 200, "jeton SCIM révoqué (le fournisseur ne pousse plus rien)");
  await aller("/membres");
  await jusqua(() => cdp.eval("!!document.querySelector('[data-suspendu=\"Binta Diallo\"] [data-reactiver]')"), 15000, 250, "bouton Réactiver de Binta");
  await capturer("membre-reactivable");
  await cdp.eval("document.querySelector('[data-suspendu=\"Binta Diallo\"] [data-reactiver]').click(), true");
  await jusqua(() => cdp.eval("!document.querySelector('[data-suspendu=\"Binta Diallo\"]') && !!document.querySelector('[data-approbation=\"Binta Diallo\"]')"), 20000, 250, "Binta en attente");
  const binta2 = (await cdp.eval("fetch('/v1/membres').then(r => r.json())")).membres.find((m) => m.nom === "Binta Diallo");
  verifier(binta2.etat === "en_attente" && /^\d{6}$/.test(binta2.code), "Binta réactivée par passkey : en attente d'approbation, nouveau code (rien n'est rouvert seul)");
  await capturer("membre-reactive");

  etape("File d'envoi : ordre exécuté pendant une coupure, agent tué puis relancé pendant la coupure");
  await aller("/projets/essai-fiabilite/actions");
  await jusqua(
    () => cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.innerText.includes('outil.attendre')); const b = tr && [...tr.querySelectorAll('button')].find(b => /Préparer/.test(b.innerText) && !b.disabled); if (!b) return false; b.click(); return true; })()`),
    30000, 300, "Préparer outil.attendre",
  );
  await voir("Préparer l'ordre");
  await remplir("Texte à répéter", "pendant la coupure");
  await cliquer("Préparer l'ordre");
  await voir("Sceau de l.ordre");
  const o = (await api("/v1/ordres?statut=draft")).find((x) => x.action === "outil.attendre");
  await cliquer("^Signer et ");
  await jusqua(async () => (await api(`/v1/ordres/${o.id}`)).statut === "accepted", 30000, 200, "ordre accepté par l'agent");
  await couperRelais();
  verifier(true, "réseau coupé pendant l'exécution (relais fermé)");
  const fileEnvoi = join(etatAgent, "file-envoi");
  const signesSurDisque = () => (existsSync(fileEnvoi) ? readdirSync(fileEnvoi).filter((n) => n.endsWith(".json")).map((n) => readFileSync(join(fileEnvoi, n), "utf-8")).filter((t) => /"type":"result"/.test(t)) : []);
  await jusqua(() => signesSurDisque().length === 1, 60000, 300, "résultat signé écrit dans la file sur le disque");
  verifier(true, "le résultat signé est sur le disque de l'agent (file-envoi/)");
  agent.kill();
  await jusqua(() => agent.exitCode !== null || agent.signalCode !== null, 15000, 200, "agent arrêté");
  verifier(signesSurDisque().length === 1, "agent tué : le résultat signé est toujours sur le disque");
  const sms = await jusqua(async () => (await envoisNimba()).find((x) => x.genre === "message" && x.to === "224621000007"), 60000, 500, "SMS de l'agent muet");
  verifier(sms.message === TEXTE_AGENT, `SMS de l'agent muet, texte fixe : « ${sms.message} »`);
  verifier(!/fiabilite|essai|outil|http|cas-prod|127\.0\.0\.1/i.test(sms.message), "aucun nom d'espace, de projet, de serveur ni de lien dans le SMS");
  agent = connecter(); // relancé pendant la coupure : sa file est relue sur le disque
  const relue = await jusqua(() => (agent.sortie.match(/File d'envoi : (\d+) élément\(s\) en attente depuis une coupure \(dont (\d+) signé/) || null), 30000, 200, "file relue au démarrage");
  verifier(Number(relue[1]) >= 1 && Number(relue[2]) === 1, `file relue au redémarrage : ${relue[1]} élément(s), dont ${relue[2]} signé`);
  verifier((await api(`/v1/ordres/${o.id}`)).statut === "accepted", "le central ne sait encore rien (coupure)");
  await aller("/alertes");
  await voir("muet");
  await capturer("alerte-agent-muet");

  etape("Retour du réseau : le résultat signé arrive, une seule fois, et la file se vide");
  await ouvrirRelais(portRelais, portCentral);
  await jusqua(async () => (await api(`/v1/ordres/${o.id}`)).statut === "succeeded", 90000, 500, "résultat remonté après la reconnexion");
  const d = await api(`/v1/ordres/${o.id}`);
  verifier(d.resultat?.status === "succeeded", "résultat signé par l'agent, inscrit par le central");
  const journal = await api("/v1/journal?derniers=300");
  verifier(journal.filter((e) => e.type === "ordre.execute" && e.data.ordre === o.id).length === 1, "une seule exécution inscrite au journal chaîné (aucun doublon)");
  await jusqua(() => (existsSync(fileEnvoi) ? readdirSync(fileEnvoi).filter((n) => n.endsWith(".json")).length === 0 : true), 30000, 500, "file vidée à l'accusé du central");
  verifier(true, "file d'envoi vidée sur le disque après l'accusé du central");
  await jusqua(async () => (await api(`/v1/agents/${agentId}`)).file?.pending === 0, 30000, 500, "file vide annoncée au battement");
  await jusqua(async () => !(await api("/v1/alertes?etat=actives")).alertes.some((a) => a.regle === "agent"), 30000, 500, "alerte « agent muet » résolue");
  verifier(true, "agent revenu : alerte « muet » résolue");
  await aller("/agents");
  await jusqua(() => cdp.eval("[...document.querySelectorAll('[data-file-attente]')].some(t => t.dataset.fileAttente === '0' && /vide/.test(t.innerText))"), 20000, 300, "colonne File d'envoi : vide");
  verifier(true, "Agents : colonne « File d'envoi » vide");
  await capturer("agents-file-envoi");
  await aller(`/activite?ordre=${encodeURIComponent(o.id)}`);
  await voir("pendant la coupure", 30000);
  await capturer("activite-ordre-coupure");
  verifier((await envoisNimba()).filter((x) => x.genre === "message").length === 1, "un seul SMS d'alerte (une fois par alerte)");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
  await attendre(200);
  agent.kill();
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-2500)}`);
    if (process.env.KANTAMA_DEBUG) for (const p of enfants) if (/uvicorn/.test(p.spawnargs.join(" "))) console.error(`--- central\n${p.sortie.slice(-3000)}`);
  })
  .finally(() => {
    if (relais) relais.close();
    for (const p of prises) p.destroy();
    docker("compose", "-f", compose, "down", "-t", "0", "--remove-orphans");
    const reste = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim();
    verifier(!reste, `projet compose « ${PROJET_COMPOSE} » retiré`);
    terminer();
  });
