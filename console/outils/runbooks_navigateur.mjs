// Essai du lot N12 (procédures proposées par les alertes), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent dont le kantama.yaml déclare un enregistrement DNS attendu (résolu
//   par un faux serveur DNS local qui répond « introuvable »), un interrupteur à fichier témoin et une procédure qui le bascule.
//
//   pnpm build && node outils/runbooks_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace par passkey (Équipe), agent enrôlé ; Alertes › Réglages : la règle « DNS attendus » du projet est reliée à la
// procédure ; l'alerte DNS s'ouvre (vraie résolution de l'agent) et PROPOSE la procédure, sans qu'aucun ordre n'existe ; « Préparer
// la procédure » ouvre le formulaire, l'ordre est préparé, signé, et l'agent l'exécute (le témoin est créé).

import { createSocket } from "node:dgram";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { AIDES, PY, SUFFIXE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/runbooks_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const BASE = suffixer("kantama_runbooks");
const PROJET = "essai-runbooks";
const dossier = mkdtempSync(join(tmpdir(), "kantama-runbooks-nav-"));
const urgence = join(dossier, "urgence");
const temoin = join(urgence, "maintenance");

// Faux serveur DNS : NXDOMAIN à toute question (l'enregistrement attendu a « disparu »).
const serveurDNS = createSocket("udp4");
serveurDNS.on("message", (q, info) => {
  let i = 12;
  while (q[i] !== 0) i += q[i] + 1;
  const tete = Buffer.alloc(12);
  q.copy(tete, 0, 0, 2);
  tete.writeUInt16BE(0x8183, 2);
  tete.writeUInt16BE(1, 4);
  serveurDNS.send(Buffer.concat([tete, q.subarray(12, i + 5)]), info.port, info.address);
});

function nettoyer() {
  serveurDNS.close();
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.close()
asyncio.run(m())`]);
}

let nav;
async function main() {
  etape("Faux DNS local, central, console, navigateur");
  const port = await new Promise((ok, ko) => {
    const essayer = (p) => {
      serveurDNS.once("error", () => (p < 18999 ? essayer(p + 1) : ko(new Error("aucun port UDP libre"))));
      serveurDNS.bind(p, "127.0.0.1", () => ok(p));
    };
    essayer(18000 + Math.floor(Math.random() * 900));
  });
  mkdirSync(urgence);
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, `version: 1
project: {name: ${PROJET}, label: Essai procédures proposées}
environments: [production]
switches:
  - {id: maintenance, label: Site en maintenance, file: ${JSON.stringify(temoin.replace(/\\/g, "/"))}}
procedures:
  - id: courriels-coupes
    label: Mettre le site en maintenance (courriels coupés)
    environments: [production]
    steps:
      - action: core.switch.set
        params: {switch: maintenance, state: "on"}
dns:
  resolver: 127.0.0.1:${port}
  records:
    - {name: boutique.test, type: MX, expect: [route1.mx.exemple.test]}
`);
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin) => ev(`fetch(${JSON.stringify(chemin)}).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);

  etape("Espace par passkey (Équipe), agent enrôlé et connecté");
  await aller("/inscription");
  await remplir("Adresse", "runbooks");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "runbooks@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/${BASE}")
    await a.execute("UPDATE espaces SET formule = 'equipe'")
    await a.close()
asyncio.run(m())`]);
  await jusqua(() => ev(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etat = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etat]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--mesures", "0", "--sondes", "0", "--sauvegardes", "0",
    "--connecteurs", "0", "--derive", "0", "--securite", "0", "--dns", "5s", "--port-http", "0", "--port-https", "0"], { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  await jusqua(async () => (await api("/v1/runbooks")).corps?.procedures?.[PROJET]?.length === 1, 60000, 1000, "procédure annoncée par l'agent");

  etape("Alertes › Réglages : relier la règle « DNS attendus » à la procédure");
  await aller("/alertes/reglages");
  await voir("Procédures proposées");
  await remplir("Règle d'alerte", "dns");
  await remplir("Motif dans le titre", "MX");
  await cliquer("^Proposer cette procédure");
  await voir("titre contenant « MX »");
  await ev("document.querySelector('[data-runbooks]').scrollIntoView()");
  await capturer("runbooks-reglages");
  verifier(((await api("/v1/runbooks")).corps.runbooks ?? []).length === 1, "lien enregistré (gestionnaire), procédure annoncée");

  etape("L'alerte DNS (vraie résolution de l'agent) propose la procédure ; aucun ordre n'existe");
  const al = await jusqua(async () => ((await api("/v1/alertes")).corps?.alertes ?? []).find((a) => a.regle === "dns" && a.procedure_proposee) ?? null, 60000, 1000, "alerte dns");
  verifier(al.procedure_proposee.procedure === "courriels-coupes" && /introuvable/.test(al.titre), `alerte « ${al.titre} » : procédure proposée`);
  verifier(((await api("/v1/ordres")).corps ?? []).length === 0, "aucun ordre créé par l'alerte");
  await aller("/alertes");
  await voir("Procédure proposée : Mettre le site en maintenance");
  await capturer("runbooks-alerte");

  etape("Préparer la procédure depuis l'alerte, signer : l'agent l'exécute");
  await cliquer("^Préparer la procédure");
  await jusqua(() => ev("location.pathname.endsWith('/procedures') && location.search.includes('preparer=1')"), 15000, 250, "page Procédures");
  await cliquer("^Préparer l.ordre");
  await voir("Exécuter une procédure", 20000);
  await capturer("runbooks-tiroir");
  await cliquer("^Signer et ");
  await jusqua(() => existsSync(temoin), 60000, 500, "témoin créé par l'agent");
  verifier(true, "procédure signée puis exécutée par l'agent : témoin de maintenance créé");
  const types = ((await api("/v1/journal?derniers=100")).corps ?? []).map((e) => e.type);
  verifier(types.includes("runbook.cree"), "journal : lien inscrit");
}

main()
  .catch(async (e) => {
    console.error(`\nÉCHEC : ${e.message}`);
    if (nav) await nav.diagnostic();
    verifier(false, e.message);
  })
  .finally(async () => {
    await attendre(300);
    nettoyer();
    terminer();
  });
