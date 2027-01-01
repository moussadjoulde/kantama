// Essai du lot G (agent hors ligne), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent + vrai Docker compose.
//
//   pnpm build && node outils/hors_ligne_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// L'agent joint le central par un relais TCP local que l'essai coupe et rouvre : c'est la « coupure » (le
// processus de l'agent continue de tourner, comme sur un serveur dont le réseau tombe). Parcours : espace par
// passkey, agent enrôlé ; en Solo, pas de choix « en différé » ; formule Entreprise ; agent coupé du central ;
// ordre préparé, validité « 24 h · en différé » choisie dans le tiroir (dans les octets signés), signé ; fichier
// .kantama-ordre téléchargé par Chrome ; `kantama agent appliquer` sur le serveur (busybox) ; reconnexion :
// reçu signé remonté, « Appliqué hors ligne » dans l'Activité ; le central, qui avait l'ordre en attente, le
// rejoue par la connexion : l'agent le refuse (déjà exécuté) ; le fichier rejoué est refusé aussi.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, PY, SERVEUR, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/hors_ligne_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const PROJET_COMPOSE = `kantama-essai-${SUFFIXE || "nav"}-hl`;
const BASE = suffixer("kantama_hors_ligne");
const ESPACE = "horsligne";
const TEXTE = "appliqué hors ligne";

const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-hl-nav-"));
const compose = join(dossier, "compose.yml");
const telechargements = join(dossier, "telechargements");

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

let nav;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  etape(`Projet compose d'essai « ${PROJET_COMPOSE} », central, console, navigateur, relais`);
  writeFileSync(compose, `name: ${PROJET_COMPOSE}\nservices:\n  outil:\n    image: busybox:1.37.0\n    command: [sleep, "86400"]\n`);
  const up = docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: essai-hors-ligne, label: Essai hors ligne}
environments: [production]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - id: outil.repeter
    label: Répéter un texte
    level: single
    params:
      - {name: texte, label: Texte à répéter, type: string, required: true, max_length: 200}
    run: {service: outil, command: [printf, "[%s]\\n", "{texte}"]}
`,
  );
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  const portCentral = Number(new URL(central).port);
  const portRelais = await portAuHasard();
  await ouvrirRelais(portRelais, portCentral);
  const parRelais = `http://127.0.0.1:${portRelais}`;
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texteTiroir = () => cdp.eval("(document.querySelector('.ti') || document.body).innerText");
  const api = (chemin) => cdp.eval(`fetch(${JSON.stringify(chemin)}).then(r => r.json())`);

  etape("Espace par passkey, agent enrôlé PAR LE RELAIS et approuvé");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "hl@exemple.com");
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
  const agent = lancer(AGENT, ["agent", "connecter", "--central", parRelais, "--manifeste", manifeste, "--dossier", etatAgent]);
  await jusqua(() => cdp.eval("fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === 'essai-hors-ligne'))"), 60000, 500, "projet annoncé");
  await jusqua(async () => (await api("/v1/projets/essai-hors-ligne"))?.agent?.version !== undefined, 20000, 300, "agent connu");
  verifier(true, "agent enrôlé, approuvé et connecté par le relais");

  const preparer = async (texte) => {
    await aller("/projets/essai-hors-ligne/actions");
    await jusqua(
      () =>
        cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.innerText.includes('outil.repeter')); const b = tr && [...tr.querySelectorAll('button')].find(b => /Préparer/.test(b.innerText) && !b.disabled); if (!b) return false; b.click(); return true; })()`),
      30000,
      300,
      "Préparer outil.repeter",
    );
    await voir("Préparer l'ordre");
    await remplir("Texte à répéter", texte);
    await cliquer("Préparer l'ordre");
    await voir("Sceau de l.ordre");
  };
  const fermer = async () => {
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };

  etape("Solo : le choix « en différé » n'est pas proposé");
  await preparer("solo");
  await attendre(1200); // le tiroir a lu le droit de l'espace (GET /v1/espace/hors-ligne)
  const solo = await texteTiroir();
  verifier(!/Validité signée/.test(solo) && !/En différé/.test(solo), "Solo : ni choix de validité ni « en différé » dans le tiroir");
  verifier((await cdp.eval("fetch('/v1/espace/hors-ligne').then(r => r.json())")).droit === false, "Solo : droit hors ligne absent");
  await cliquer("^Refuser$");
  await fermer();
  const f = spawnSync(PY, [join(SERVEUR, "outils", "formule.py"), "changer", ESPACE, "entreprise", "--raison", "essai du lot G"], {
    cwd: SERVEUR, encoding: "utf-8", env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8" },
  });
  if (f.status !== 0) throw new Error(f.stderr);

  etape("Coupure : le serveur ne joint plus le central (l'agent continue de tourner)");
  await couperRelais();
  await jusqua(() => /Connexion perdue/.test(agent.sortie), 30000, 250, "coupure vue par l'agent");
  verifier(agent.exitCode === null, "l'agent tourne toujours pendant la coupure");

  etape("Ordre préparé, « 24 h · en différé » choisi dans le tiroir, signé");
  await preparer(TEXTE);
  await voir("Validité signée");
  verifier(/Valable 5 minutes/.test(await texteTiroir()), "par défaut : valable 5 minutes");
  await capturer("tiroir-5-minutes");
  // Un seul événement « change », comme un clic dans la liste (le contrôle revient à sa valeur tant que le central
  // n'a pas refait les octets : un second événement relirait « 5 minutes »).
  await jusqua(
    () =>
      cdp.eval(`(() => { const s = document.querySelector('.ti .hl-ch select'); if (!s || s.disabled) return false;
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '86400'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`),
    10000,
    250,
    "choix de la validité",
  );
  const choix = await jusqua(() => cdp.eval("(() => { const e = document.querySelector('.ti .k-err'); if (e) return 'erreur : ' + e.innerText; return /En différé · valable 24 h/.test(document.querySelector('.ti').innerText) ? 'ok' : null; })()"), 20000, 250, "validité en différé affichée");
  if (choix !== "ok") throw new Error(choix);
  const ordre = await cdp.eval("(document.querySelector('.ti .sc b.mm') || {}).innerText");
  const ordres = await api("/v1/ordres?statut=draft");
  const o = ordres.find((x) => x.differe);
  verifier(o && o.differe.duree_s === 86400, `validité lue par le central dans les octets : ${o?.differe?.duree_s} s (${ordre})`);
  const contenu = JSON.parse(Buffer.from(o.octets, "base64url").toString("utf-8"));
  verifier(contenu.deferred === true && contenu.expires_at - contenu.issued_at === 86400, "« deferred: true » et 24 h dans les octets à signer");
  verifier(/jusqu.au/.test(await texteTiroir()), "heure de fin affichée avant de signer");
  await capturer("tiroir-en-differe");
  await cliquer("^Signer et ");
  await voir("Télécharger l.ordre signé", 20000);
  verifier((await api(`/v1/ordres/${o.id}`)).statut === "waiting", "signé, en attente de l'agent (coupé)");
  await capturer("signe-telechargeable");

  etape("Fichier .kantama-ordre téléchargé par le navigateur");
  await cdp.envoyer("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: telechargements, eventsEnabled: true });
  await cliquer("Télécharger l.ordre signé");
  const fichier = await jusqua(() => {
    if (!existsSync(telechargements)) return null;
    const n = readdirSync(telechargements).find((x) => x.endsWith(".kantama-ordre"));
    return n ? join(telechargements, n) : null;
  }, 20000, 250, "fichier téléchargé");
  const lu = JSON.parse(readFileSync(fichier, "utf-8"));
  verifier(lu.format === "kantama/ordre-hors-ligne/v1" && lu.envelope.order === o.octets && lu.envelope.approvals.length === 1, `fichier ${fichier.split(/[\\/]/).pop()} : l'enveloppe signée`);

  etape("Sur le serveur : kantama agent appliquer (vérifié comme par la connexion, exécuté)");
  const ap = spawnSync(AGENT, ["agent", "appliquer", fichier, "--manifeste", manifeste, "--dossier", etatAgent], { encoding: "utf-8", timeout: 120000 });
  console.log(ap.stdout.split("\n").map((l) => `    ${l}`).join("\n"));
  verifier(ap.status === 0, `appliquer : code de sortie ${ap.status}${ap.status ? ` (${ap.stderr.trim()})` : ""}`);
  const recu = JSON.parse(readFileSync(`${fichier}.recu.json`, "utf-8"));
  const octetsRecu = JSON.parse(Buffer.from(recu.receipt, "base64url").toString("utf-8"));
  const octetsRes = JSON.parse(Buffer.from(recu.result, "base64url").toString("utf-8"));
  verifier(octetsRecu.status === "accepted" && octetsRecu.via === "file" && octetsRes.status === "succeeded" && octetsRes.via === "file", "reçu et résultat signés « via: file », exécution réussie");
  verifier(recu.lines.some((l) => l.line.includes(`[${TEXTE}]`)), "la sortie de la commande est dans le rapport");
  verifier((await api(`/v1/ordres/${o.id}`)).statut === "waiting", "le central ne sait encore rien (coupure)");
  const encore = spawnSync(AGENT, ["agent", "appliquer", fichier, "--manifeste", manifeste, "--dossier", etatAgent, "--recu", join(dossier, "second.recu.json")], { encoding: "utf-8", timeout: 60000 });
  verifier(encore.status !== 0 && /déjà exécuté/.test(encore.stderr), "le même fichier appliqué une seconde fois : refusé (déjà exécuté)");

  etape("Reconnexion : le reçu signé remonte ; le rejeu par la connexion est refusé par l'agent");
  await ouvrirRelais(portRelais, portCentral);
  await jusqua(async () => (await api(`/v1/ordres/${o.id}`)).statut === "succeeded", 90000, 500, "ordre exécuté, d'après le rapport remonté");
  const d = await api(`/v1/ordres/${o.id}`);
  verifier(d.recu.via === "fichier" && d.recu.at === octetsRecu.at && d.hors_ligne?.accepte, "reçu « appliqué hors ligne », à la date signée par l'agent");
  const journal = await jusqua(async () => {
    const j = await api("/v1/journal?derniers=200");
    return j.some((e) => e.type === "ordre.recu_agent" && e.data.ordre === o.id && e.data.status === "refused" && !e.data.via) ? j : null;
  }, 60000, 500, "rejeu par la connexion refusé");
  verifier(journal.some((e) => e.type === "ordre.recu_agent" && e.data.ordre === o.id && e.data.status === "refused" && e.data.via === "fichier"),
    "le second passage du fichier, refusé, est remonté et inscrit (« Refusé hors ligne »)");
  const refus = journal.find((e) => e.type === "ordre.recu_agent" && e.data.ordre === o.id && e.data.status === "refused" && !e.data.via);
  verifier(refus && /déjà exécuté/.test(refus.data.reason) && /hors ligne/.test(refus.data.reason), `rejeu par la connexion refusé par l'agent : « ${refus?.data?.reason} »`);
  verifier(journal.some((e) => e.type === "ordre.execute" && e.data.ordre === o.id && e.data.via === "fichier"), "journal chaîné : exécution « via fichier »");
  verifier((await api(`/v1/ordres/${o.id}`)).statut === "succeeded", "le refus du rejeu n'efface pas l'application hors ligne");
  await jusqua(() => !existsSync(join(etatAgent, "hors-ligne")) || readdirSync(join(etatAgent, "hors-ligne")).filter((x) => x.endsWith(".json")).length === 0, 30000, 500, "boîte « à remonter » vidée après l'accusé");
  verifier(true, "rapports effacés par l'agent à l'accusé de réception du central");

  etape("Activité : « Appliqué hors ligne »");
  await aller("/activite");
  await voir("Appliqué hors ligne · outil\\.repeter");
  const t = await cdp.eval("document.body.innerText");
  verifier(/appliqué hors ligne le/.test(t), "date d'application affichée");
  verifier(/Ordre signé téléchargé/.test(t) && /Validité choisie/.test(t), "téléchargement et validité choisie inscrits à l'Activité");
  verifier(/Refusé par l.agent · outil\.repeter/.test(t), "le rejeu refusé figure aussi à l'Activité");
  await voir("Chaîne intacte");
  verifier(true, "journal chaîné intact");
  await capturer("activite-hors-ligne");
  await aller(`/activite?ordre=${encodeURIComponent(o.id)}`);
  await jusqua(() => cdp.eval("!!document.querySelector('.ti [data-hors-ligne]')"), 20000, 300, "reçu « appliqué hors ligne » dans le tiroir");
  verifier(/appliqué hors ligne, par fichier, le/.test(await texteTiroir()), "tiroir : origine « appliqué hors ligne, par fichier »");
  await capturer("tiroir-recu-hors-ligne");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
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
