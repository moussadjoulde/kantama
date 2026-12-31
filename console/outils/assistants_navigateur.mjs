// Essai de bout en bout du lot 6 (serveur MCP), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + vrai Docker compose + vrai client MCP (SDK officiel).
//
//   pnpm build && node outils/assistants_navigateur.mjs CHEMIN/kantama(.exe) DOSSIER_CAPTURES
//
// Parcours : espace par passkey → agent enrôlé et approuvé → page « Accès des assistants » : un jeton
// « lecture + préparation » créé, montré une fois → un CLIENT MCP (Python, SDK `mcp`) liste les outils et les
// projets, puis PRÉPARE un ordre → le navigateur ouvre le lien renvoyé : l'ordre est dans À signer, signalé
// « préparé par l'assistant », relu et signé par passkey → le vrai agent l'exécute → le client MCP lit le
// reçu et le résultat signés → le jeton est révoqué dans la console : le client est refusé → Activité, chaîne
// intacte. Le projet compose de l'essai (busybox) est retiré à la fin.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, CONSOLE_URL, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, PY, SERVEUR, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/assistants_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const PROJET_COMPOSE = `kantama-essai-${SUFFIXE || "nav"}-mcp`;
const NOM_JETON = "Claude Code · essai";
const TEXTE = "bonjour depuis l'assistant";

const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-e2e6-nav-"));
const compose = join(dossier, "compose.yml");

/** Le vrai client MCP (SDK officiel, Python) : une connexion par appel, jeton dans l'environnement. */
function clientMcp(url, jeton, ...args) {
  const r = spawnSync(PY, [join(SERVEUR, "outils", "client_mcp.py"), url, ...args], { encoding: "utf-8", env: { ...process.env, KANTAMA_MCP_JETON: jeton }, timeout: 60000 });
  if (r.status !== 0) throw new Error(`client MCP : ${r.stderr.slice(-800)}`);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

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
project: {name: essai-mcp, label: Essai des assistants}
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
  const central = await demarrerServeurs(suffixer("kantama_console6"));
  const URL_MCP = `${central}/mcp`;
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texte = () => cdp.eval("document.body.innerText");
  const texteTiroir = () => cdp.eval("(document.querySelector('.ti') || document.body).innerText");

  etape("Espace par passkey, puis agent enrôlé, approuvé et connecté");
  await aller("/inscription");
  await remplir("Adresse", "assistants");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "assistants@exemple.com");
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
  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--sondes", "0"]);
  // La liste des projets du cadre est lue au chargement : on recharge jusqu'à l'arrivée de l'inventaire.
  await jusqua(async () => (await aller("/"), /essai-mcp/.test(await texte())), 40000, 1500, "projet essai-mcp dans la console");
  verifier(true, "agent enrôlé, approuvé et connecté ; projet essai-mcp visible");

  etape("Accès des assistants : un jeton « lecture + préparation », montré une seule fois");
  await aller("/assistants");
  await voir("Accès des assistants");
  await voir("Aucun jeton");
  verifier(true, "aucun jeton au départ");
  const urlAffichee = await jusqua(() => cdp.eval("(t => t && t !== '…' ? t : null)(document.querySelector('[data-url-mcp]')?.innerText.trim())"), 15000, 250, "adresse du serveur MCP");
  verifier(urlAffichee === URL_MCP, `adresse du serveur MCP affichée : ${urlAffichee}`);
  await remplir("Nom du jeton", NOM_JETON);
  await cliquer("^Lecture \\+ préparation$");
  await cliquer("^90 jours$");
  await cliquer("Créer le jeton");
  const jeton = await jusqua(() => cdp.eval("document.querySelector('[data-jeton]')?.innerText.trim()"), 15000, 250, "jeton affiché");
  verifier(/^kmcp_[A-Za-z0-9_-]{43}$/.test(jeton), "jeton kmcp_… affiché une fois");
  const exemples = await texte();
  verifier(exemples.includes(`claude mcp add --transport http kantama ${URL_MCP}`) && exemples.includes(`Bearer ${jeton}`), "exemple Claude Code avec l'adresse et le jeton");
  verifier(/lecture \+ préparation/.test(exemples) && /actif/.test(exemples), "jeton listé : portée lecture + préparation, actif");
  const bleus = await cdp.eval("[...document.querySelectorAll('.gx-m .bt.bleu, .gx-m .et-bleu, .gx-m .sec-bleu')].length");
  verifier(bleus === 0, "aucun bleu sur la page (rien n'y attend de signature)");
  await capturer("assistants-jeton-cree");
  await aller("/assistants");
  await voir(NOM_JETON);
  verifier(!(await texte()).includes(jeton), "après rechargement, le jeton n'est plus jamais affiché");

  etape("Client MCP (SDK officiel) : outils, projets, préparation d'un ordre");
  const outils = clientMcp(URL_MCP, jeton, "outils");
  verifier(outils.ok && outils.resultat.includes("preparer_ordre") && outils.resultat.length === 11, `${outils.resultat?.length} outils, protocole ${outils.protocole}`);
  verifier(!outils.resultat.some((n) => /sign|approu|approv|transm/.test(n)), "aucun outil pour signer, approuver ou transmettre");
  const projets = clientMcp(URL_MCP, jeton, "appel", "lister_projets");
  verifier(projets.ok && projets.resultat[0]?.nom === "essai-mcp" && projets.resultat[0]?.agent?.en_ligne === true, "lister_projets : essai-mcp, agent en ligne");
  await attendre(1500); // anti-rejeu : l'ordre doit être émis après le démarrage de l'agent
  const prep = clientMcp(URL_MCP, jeton, "appel", "preparer_ordre", JSON.stringify({ projet: "essai-mcp", env: "production", action: "outil.repeter", params: { texte: TEXTE } }));
  verifier(prep.ok && /^ord_/.test(prep.resultat.ordre) && /attend une signature humaine/.test(prep.resultat.statut), `ordre préparé ${prep.resultat?.ordre} : attend une signature humaine`);
  verifier(prep.resultat.lien === `${CONSOLE_URL}/a-signer?ordre=${prep.resultat.ordre}`, "lien de la console renvoyé");
  const oid = prep.resultat.ordre;
  const avant = clientMcp(URL_MCP, jeton, "appel", "voir_ordre", JSON.stringify({ ordre_id: oid }));
  verifier(avant.ok && avant.resultat.statut === "draft" && avant.resultat.signatures === "0/1", "voir_ordre : brouillon, 0 signature sur 1");

  etape("À signer : l'ordre signalé « préparé par l'assistant », relu et signé par passkey");
  await aller("/a-signer");
  await voir(`Préparé par l'assistant « ${NOM_JETON} »`);
  verifier(true, "carte « Préparé par l'assistant » avec le nom du jeton");
  await capturer("a-signer-prepare-par-assistant");
  await aller(new URL(prep.resultat.lien).pathname + new URL(prep.resultat.lien).search);
  await voir("Sceau de l.ordre");
  const relu = await texteTiroir();
  verifier(relu.includes(`préparé par l'assistant « ${NOM_JETON} »`), "le tiroir signale l'assistant");
  verifier(relu.includes(TEXTE), "le paramètre préparé figure dans ce que l'on signe");
  await capturer("tiroir-relire");
  await cliquer("^Signer et ");
  await voir("Exécuté · reçu de l.agent", 60000);
  verifier((await texteTiroir()).includes(`[${TEXTE}]`), "sortie de l'agent : le texte entre crochets");
  await capturer("tiroir-resultat");
  await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");

  etape("Le client MCP lit le reçu et le résultat signés");
  const apres = await jusqua(() => {
    const r = clientMcp(URL_MCP, jeton, "appel", "voir_ordre", JSON.stringify({ ordre_id: oid }));
    return r.ok && r.resultat.statut === "succeeded" ? r : null;
  }, 30000, 1000, "résultat lu par le client MCP");
  const res = apres.resultat;
  verifier(res.recu_agent?.statut === "accepted" && res.signataires?.[0] === "PC HP", "reçu de l'agent accepté, signé par « PC HP »");
  verifier(res.resultat?.signe_par_agent && res.resultat.code_de_sortie === 0 && res.resultat.dernieres_lignes?.includes(`[${TEXTE}]`), "résultat signé : code 0, dernière ligne lue");

  etape("Révocation dans la console : le client MCP est refusé aussitôt");
  await aller("/assistants");
  await voir(NOM_JETON);
  await cliquer("^Révoquer$");
  await cliquer("Confirmer la révocation");
  await voir("révoqué");
  await capturer("assistants-jeton-revoque");
  const refuse = clientMcp(URL_MCP, jeton, "outils");
  verifier(!refuse.ok && /401|Unauthorized|révoqué/i.test(refuse.erreur), `client refusé après révocation (${(refuse.erreur || "").slice(0, 80)})`);

  etape("Activité : appels de l'assistant au journal chaîné, chaîne intacte");
  await aller("/activite");
  await voir("Chaîne intacte");
  const act = await texte();
  verifier(act.includes(`Assistant « ${NOM_JETON} » · preparer_ordre`) && act.includes("par un assistant (MCP)"), "appels de l'assistant et ordre « par un assistant » dans Activité");
  verifier(!act.includes(jeton), "le jeton n'apparaît pas dans le journal");
  await capturer("activite");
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
