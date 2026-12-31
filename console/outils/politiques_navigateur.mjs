// Essai du lot I (politiques signées), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent + vrai Docker compose (busybox).
//
//   pnpm build && node outils/politiques_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Parcours : espace par passkey, agent enrôlé et approuvé ; écran Politiques (agent protégé, production ouverte) ;
// gel de la production en un geste, signé, appliqué par l'agent ; l'agent est tué et relancé (la politique est sur
// son disque) ; un ordre valablement signé en production est REFUSÉ par l'agent (le tiroir l'annonçait avant la
// signature) ; un retour en arrière (geste de secours) passe ; fin du gel par l'horloge injectée de l'agent (jamais
// de vraie attente : --essai-horloge-politique, réservé aux essais) ; l'alerte « fin du gel » s'ouvre ; le même
// ordre est accepté et exécuté.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/politiques_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const PROJET_COMPOSE = `kantama-essai-${ESSAI}-pol`;
const BASE = suffixer("kantama_politiques");
const ESPACE = "politiques";
const PROJET = "essai-politiques";

const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-pol-nav-"));
const compose = join(dossier, "compose.yml");
const horloge = join(dossier, "horloge-politique");

let nav;
async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  etape(`Projet compose d'essai « ${PROJET_COMPOSE} », central, console, navigateur`);
  writeFileSync(compose, `name: ${PROJET_COMPOSE}\nservices:\n  outil:\n    image: busybox:1.37.0\n    command: [sleep, "86400"]\n`);
  const up = docker("compose", "-f", compose, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  writeFileSync(horloge, "0");
  const manifeste = join(dossier, "kantama.yaml");
  // Un service « app » (jamais déployé ici) pour que le retour en arrière existe dans la liste fermée ; il échouera
  // faute de version précédente, APRÈS avoir été accepté par la politique : c'est le reçu qui compte.
  writeFileSync(
    manifeste,
    `version: 1
project: {name: ${PROJET}, label: Essai politiques}
environments: [production]
services:
  - {name: outil, kind: compose, compose: compose.yml}
  - name: web
    kind: app
    deploy: {repo: ${JSON.stringify(join(dossier, "depot-absent").replace(/\\/g, "/"))}, branch: main, port: 18765}
actions:
  - id: outil.repeter
    label: Répéter un texte
    level: single
    params:
      - {name: texte, label: Texte à répéter, type: string, required: true, max_length: 200}
    run: {service: outil, command: [printf, "[%s]\\n", "{texte}"]}
`,
  );
  const parCentral = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning", envCentral: { KANTAMA_SURVEILLANCE_S: "2" } });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const api = (chemin, init) => cdp.eval(`fetch(${JSON.stringify(chemin)}, ${JSON.stringify(init ?? {})}).then(r => r.json())`);
  const texteTiroir = () => cdp.eval("(document.querySelector('.ti') || document.body).innerText");
  const fermer = async () => {
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };

  etape("Espace par passkey, agent enrôlé, approuvé, connecté (horloge de la politique injectable)");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "pol@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etatAgent = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", parCentral, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const argsAgent = ["agent", "connecter", "--central", parCentral, "--manifeste", manifeste, "--dossier", etatAgent, "--essai-horloge-politique", horloge,
    "--sondes", "0", "--mesures", "0", "--sauvegardes", "0", "--connecteurs", "0", "--proxy-nom", `kantama-proxy-${ESSAI}`, "--reseau", `kantama-${ESSAI}`];
  const envAgent = { env: { ...process.env, KANTAMA_ESSAI: ESSAI } };
  let agent = lancer(AGENT, argsAgent, envAgent);
  await jusqua(async () => (await api("/v1/politiques"))?.agents?.[0]?.applique === true, 60000, 500, "agent annoncé, politique appliquée");
  verifier(/ESSAI : l'horloge de la politique est décalée/.test(agent.sortie), "l'agent dit que son horloge de politique est en mode essai");

  etape("Écran Politiques : agent protégé, production ouverte");
  await aller("/politiques");
  await voir("Geler un environnement");
  await jusqua(() => cdp.eval("!!document.querySelector('[data-agent] [data-etat-env=\"production\"]') && /ouvert/.test(document.querySelector('[data-agent] [data-etat-env=\"production\"]').innerText)"), 20000, 300, "production ouverte");
  verifier(true, "production ouverte, agent protégé");
  await capturer("politiques-ouvert");

  etape("Gel de la production en un geste, signé, appliqué par l'agent");
  await remplir("Raison", "Campagne Tabaski");
  await cdp.eval(`(() => { const s = document.querySelector('[data-gel-duree]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '3600'); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await cliquer("^Geler production");
  await voir("Sceau de l.ordre");
  const tGel = await texteTiroir();
  verifier(/Geler l.environnement/.test(tGel) && /Campagne Tabaski/.test(tGel), "tiroir : « Geler l'environnement », raison relue dans les octets");
  await capturer("tiroir-gel");
  await cliquer("^Signer et ");
  const gel = await jusqua(async () => (await api("/v1/ordres")).find((o) => o.action === "core.freeze.set" && o.statut === "succeeded"), 60000, 500, "gel exécuté par l'agent");
  verifier(gel.recu.status === "accepted", "reçu signé de l'agent : gel accepté");
  await fermer();
  await jusqua(async () => (await api("/v1/politiques")).agents[0].maintenant.production.etat === "refuse", 30000, 500, "gel annoncé par l'agent");
  const pol = await api("/v1/politiques");
  verifier(pol.calendrier.length === 1 && pol.calendrier[0].actif && pol.calendrier[0].reason === "Campagne Tabaski", "calendrier : gel de production en cours");
  await aller("/politiques");
  await jusqua(() => cdp.eval("/gelé jusqu/.test(document.querySelector('[data-agent] [data-etat-env=\"production\"]')?.innerText || '')"), 20000, 300, "état « gelé » affiché");
  await voir("Lever le gel");
  await capturer("politiques-gel");

  etape("L'agent est tué et relancé : sa politique est sur son disque");
  agent.kill();
  await jusqua(() => agent.exitCode !== null || agent.signalCode !== null, 15000, 200, "agent arrêté");
  agent = lancer(AGENT, argsAgent, envAgent);
  await jusqua(() => /Connecté au central/.test(agent.sortie), 60000, 300, "agent reconnecté");
  verifier(true, "agent relancé et reconnecté");

  const preparer = async (motif, champs) => {
    await aller(`/projets/${PROJET}/actions`);
    await jusqua(
      () =>
        cdp.eval(`(() => { const tr = [...document.querySelectorAll('tr')].find(t => t.innerText.includes(${JSON.stringify(motif)})); const b = tr && [...tr.querySelectorAll('button')].find(b => /Préparer/.test(b.innerText) && !b.disabled); if (!b) return false; b.click(); return true; })()`),
      30000,
      300,
      `Préparer ${motif}`,
    );
    await voir("Préparer l'ordre");
    for (const [c, v] of champs) await remplir(c, v);
    await cliquer("Préparer l'ordre");
    await voir("Sceau de l.ordre");
  };

  etape("Pendant le gel : un ordre valablement signé est refusé par l'agent (annoncé avant la signature)");
  await preparer("outil.repeter", [["Texte à répéter", "pendant le gel"]]);
  await jusqua(() => cdp.eval("document.querySelector('.ti [data-politique]')?.dataset.politique === 'refuse'"), 20000, 300, "verdict de la politique dans le tiroir");
  verifier(/Refusé par la politique de l.agent/.test(await texteTiroir()) && /gel de production/.test(await texteTiroir()), "tiroir : « Refusé par la politique de l'agent : gel de production… » avant la signature");
  await capturer("tiroir-refus-annonce");
  await cliquer("^Signer et ");
  const refuse = await jusqua(async () => (await api("/v1/ordres")).find((o) => o.action === "outil.repeter" && o.statut === "refused"), 60000, 500, "reçu de refus");
  verifier(/refusé par la politique de l'agent : gel de production jusqu'au/.test(refuse.recu.reason) && /Campagne Tabaski/.test(refuse.recu.reason), `reçu signé de l'agent : « ${refuse.recu.reason} »`);
  verifier(/refusé : refusé par la politique de l'agent/.test(agent.sortie), "le refus vient de l'agent relancé (sa politique relue sur le disque)");
  await capturer("tiroir-refuse-par-l-agent");
  await fermer();

  etape("Pendant le gel : revenir en arrière (geste de secours) passe");
  await preparer("core.rollback", [["Service", "web"]]);
  await jusqua(() => cdp.eval("document.querySelector('.ti [data-politique]')?.dataset.politique === 'permis'"), 20000, 300, "verdict « geste de secours »");
  verifier(/Geste de secours/.test(await texteTiroir()), "tiroir : « Geste de secours : permis pendant un gel »");
  await capturer("tiroir-secours");
  await cliquer("^Signer et ");
  const retour = await jusqua(async () => (await api("/v1/ordres")).find((o) => o.action === "core.rollback" && ["accepted", "succeeded", "failed"].includes(o.statut) && o.recu), 60000, 500, "reçu du retour en arrière");
  verifier(retour.recu.status === "accepted", "reçu signé : retour en arrière ACCEPTÉ pendant le gel");
  const fin = await jusqua(async () => (await api(`/v1/ordres/${retour.id}`)).resultat ? await api(`/v1/ordres/${retour.id}`) : null, 60000, 500, "résultat du retour en arrière");
  verifier(fin.statut === "failed" && !/politique/.test(JSON.stringify(fin.resultat)), "exécution tentée (aucune version précédente ici) : ce n'est pas la politique qui l'arrête");
  await fermer();

  etape("Fin du gel (horloge injectée de l'agent : +1 h 02, sans attendre), alerte, ordre accepté");
  writeFileSync(horloge, String(3720));
  const r = await cdp.eval(`fetch('/v1/projets/${PROJET}/actualiser', { method: 'POST' }).then(r => r.status)`);
  verifier(r === 202, "nouvel inventaire demandé à l'agent");
  await jusqua(async () => (await api("/v1/politiques")).agents[0].maintenant.production.etat === "permis", 30000, 500, "production rouverte, d'après l'heure de l'agent");
  const alerte = await jusqua(async () => (await api("/v1/alertes")).alertes.find((a) => a.regle === "gel"), 60000, 500, "alerte « fin du gel »");
  verifier(/^Fin du gel de production/.test(alerte.titre), `alerte : « ${alerte.titre} »`);
  await preparer("outil.repeter", [["Texte à répéter", "après le gel"]]);
  await cliquer("^Signer et ");
  const ok = await jusqua(async () => (await api("/v1/ordres")).find((o) => o.action === "outil.repeter" && o.statut === "succeeded"), 90000, 500, "ordre exécuté après le gel");
  verifier(ok.recu.status === "accepted", "le même genre d'ordre est accepté par l'agent une fois le gel fini");
  const lignes = await api(`/v1/ordres/${ok.id}/execution`);
  verifier(lignes.some((l) => l.texte.includes("[après le gel]")), "sortie de la commande : « [après le gel] »");
  await capturer("tiroir-apres-le-gel");
  await fermer();
  await aller("/politiques");
  await jusqua(() => cdp.eval("/ouvert/.test(document.querySelector('[data-agent] [data-etat-env=\"production\"]')?.innerText || '')"), 20000, 300, "production ouverte de nouveau");
  await voir("terminé");
  await capturer("politiques-fin-du-gel");

  etape("Téléphone (390 px) : écran Politiques sans défilement horizontal");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await aller("/politiques");
  await voir("Geler un environnement");
  verifier(await cdp.eval("document.documentElement.scrollWidth <= window.innerWidth + 1"), "390 px : pas de défilement horizontal");
  await capturer("politiques-telephone");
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
    docker("compose", "-f", compose, "down", "-t", "0", "--remove-orphans");
    const reste = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim();
    verifier(!reste, `projet compose « ${PROJET_COMPOSE} » retiré`);
    terminer();
  });
