// Essai de bout en bout du lot 4, DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + vrai Docker compose.
//
//   pnpm build && node outils/actions_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Crée son PROPRE projet compose « kantama-essai-<KANTAMA_ESSAI>-nav » (busybox), puis : espace créé par
// passkey → agent enrôlé et approuvé → page Actions : une action préparée depuis le formulaire généré,
// relue, signée, sa sortie suivie EN DIRECT, puis son résultat signé (code de sortie) ; une action qui
// échoue ; une tentative d'injection qui reste un argument ; colonne « Dernier usage » et Activité.
// Retire le projet compose à la fin.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/actions_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const PROJET_COMPOSE = `kantama-essai-${SUFFIXE || "nav"}-nav`;
const INJECTION = "x; rm -rf / $(id) `whoami`";

const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-e2e4-nav-"));
const compose = join(dossier, "compose.yml");

let nav;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  etape(`Projet compose d'essai « ${PROJET_COMPOSE} », central, console, navigateur`);
  writeFileSync(compose, `name: ${PROJET_COMPOSE}\nservices:\n  outil:\n    image: busybox:1.37.0\n    command: [sleep, "86400"]\n`);
  const up = docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: essai-actions, label: Essai des actions}
environments: [production, preproduction]
services:
  - {name: outil, kind: compose, compose: compose.yml}
actions:
  - id: outil.sonder
    label: Sonder le réseau interne
    description: Envoie quelques paquets ICMP à l'interface locale du conteneur, une ligne par seconde.
    level: single
    params:
      - {name: paquets, label: Nombre de paquets, type: int, required: true, min: 1, max: 20}
    run: {service: outil, command: [ping, -c, "{paquets}", 127.0.0.1], timeout: 1m}
  - id: outil.lire
    label: Lire un fichier de configuration
    level: single
    params:
      - {name: fichier, label: Fichier, type: choice, required: true, choices: [/etc/hostname, /etc/absent]}
    run: {service: outil, command: [cat, "{fichier}"]}
  - id: outil.repeter
    label: Répéter un texte
    level: single
    params:
      - {name: texte, label: Texte à répéter, type: string, required: true, max_length: 200}
    run: {service: outil, command: [printf, "[%s]\\n", "{texte}"]}
`,
  );
  const central = await demarrerServeurs(suffixer("kantama_console4"));
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texteTiroir = () => cdp.eval("(document.querySelector('.ti') || document.body).innerText");

  etape("Espace par passkey, puis agent enrôlé et approuvé depuis la console");
  await aller("/inscription");
  await remplir("Adresse", "actions");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "actions@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etatAgent = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent]);
  // Le premier inventaire (docker, compose) peut prendre quelques secondes sur une machine chargée : la page des
  // actions ne s'ouvre qu'une fois le projet annoncé.
  await jusqua(() => cdp.eval("fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === 'essai-actions'))"), 60000, 500, "projet annoncé");
  verifier(true, "agent enrôlé, approuvé et connecté");

  const preparer = async (id) => {
    await aller("/projets/essai-actions/actions");
    await jusqua(
      () =>
        cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.innerText.includes(${JSON.stringify(id)})); const b = tr && [...tr.querySelectorAll('button')].find(b => /Préparer/.test(b.innerText) && !b.disabled); if (!b) return false; b.click(); return true; })()`),
      30000,
      300,
      `Préparer ${id}`,
    );
    await voir("Préparer l'ordre");
  };
  const fermer = async () => {
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };

  etape("outil.sonder : formulaire généré, relecture, signature, sortie EN DIRECT, résultat signé");
  await attendre(1500); // anti-rejeu : un ordre doit être émis après le démarrage de l'agent
  await preparer("outil.sonder");
  await remplir("Nombre de paquets", "6");
  await cliquer("Préparer l'ordre");
  await voir("Sceau de l.ordre");
  const relu = await texteTiroir();
  verifier(/\$\s*ping 127\.0\.0\.1/.test(relu) && /-c\s+6/.test(relu), "la commande exacte (paramètre substitué) figure dans ce que l'on signe");
  await capturer("sonder-relire");
  await cliquer("^Signer et ");
  // En direct : des lignes de ping apparaissent AVANT le résultat signé.
  await jusqua(async () => {
    const t = await texteTiroir();
    return /bytes from 127\.0\.0\.1/.test(t) && !/Exécuté · reçu de l.agent/.test(t);
  }, 30000, 150, "première ligne de sortie avant la fin");
  verifier(true, "sortie reçue en direct pendant l'exécution (« bytes from 127.0.0.1 » avant le résultat)");
  verifier(/Exécution en cours/.test(await texteTiroir()), "statut « exécution en cours » pendant ce temps");
  await capturer("sonder-en-direct");
  await voir("Exécuté · reçu de l.agent", 60000);
  const t1 = await texteTiroir();
  verifier(/Terminé · code de sortie 0/.test(t1) && /Code de sortie\s*0/.test(t1), "résultat signé : code de sortie 0");
  verifier(/6 packets transmitted/.test(t1) && /Lignes de sortie\s*\d+/.test(t1), "dernières lignes de ping et nombre de lignes affichés");
  verifier(/Résultat signé par l'agent/.test(t1) && /ed25519 ·/.test(t1), "bloc « Résultat signé par l'agent » avec signature");
  await capturer("sonder-resultat");
  await fermer();

  etape("outil.lire /etc/absent : échec avec code de sortie et sortie d'erreur");
  await preparer("outil.lire");
  await remplir("Fichier", "/etc/absent");
  await cliquer("Préparer l'ordre");
  await voir("Sceau de l.ordre");
  await cliquer("^Signer et ");
  await voir("Échec · résultat signé", 60000);
  const t2 = await texteTiroir();
  verifier(/code de sortie 1/.test(t2) && /No such file or directory/.test(t2), "échec signé : code de sortie 1 et ligne d'erreur visibles");
  verifier(await cdp.eval("!!document.querySelector('.ti .gb-log .dr-err')"), "la sortie d'erreur est distinguée dans le déroulé");
  await capturer("lire-echec");
  await fermer();

  etape("outil.repeter : une tentative d'injection reste un seul argument");
  await preparer("outil.repeter");
  await remplir("Texte à répéter", INJECTION);
  await cliquer("Préparer l'ordre");
  await voir("Sceau de l.ordre");
  await cliquer("^Signer et ");
  await voir("Exécuté · reçu de l.agent", 60000);
  const t3 = await texteTiroir();
  verifier(t3.includes(`[${INJECTION}]`), "sortie : le texte entier, entre crochets, une seule fois");
  verifier(t3.includes(`'${INJECTION}'`), "commande signée affichée avec le paramètre en un seul élément");
  await capturer("repeter-injection");
  await fermer();

  etape("Page Actions (dernier usage) et Activité du projet");
  await aller("/projets/essai-actions/actions");
  // Écrans fidèles : « Dernier usage » affiche la date (planche) ; le statut signé reste dans l'infobulle.
  const statuts = "[...document.querySelectorAll('.ac-der span[title]')].map((s) => s.title).join(' | ')";
  await jusqua(() => cdp.eval(`/Échec · code 1/.test(${statuts})`), 20000, 250, "« Échec · code 1 »");
  verifier(await cdp.eval(`/Exécuté · code 0/.test(${statuts}) && /Échec · code 1/.test(${statuts})`), "Actions : « Exécuté · code 0 » et « Échec · code 1 »");
  await capturer("actions-dernier-usage");
  await aller("/projets/essai-actions/activite");
  // Écrans fidèles : fil de la planche (« Exécuté · action · … · code 0 »), lu dans le journal chaîné.
  await voir("Exécuté · outil\\.sonder.* · code 0");
  verifier(await cdp.eval("/Échec · outil\\.lire.* · code 1/.test(document.body.innerText)"), "Activité : statuts exécuté / échec avec leur code");
  await capturer("activite-projet");
  await aller("/activite");
  await voir("Chaîne intacte");
  verifier(true, "journal chaîné intact");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
  agent.kill();
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-2500)}`);
  })
  .finally(() => {
    docker("compose", "-f", compose, "down", "-t", "0", "--remove-orphans");
    const reste = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim();
    verifier(!reste, `projet compose « ${PROJET_COMPOSE} » retiré`);
    terminer();
  });
