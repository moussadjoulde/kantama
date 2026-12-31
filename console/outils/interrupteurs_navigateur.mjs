// Essai du lot N3 (interrupteurs signés), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent dont le kantama.yaml déclare un interrupteur « maintenance »
//   (fichier témoin dans un dossier jetable de cet essai, comme /var/lib/kaloumshop-urgence/maintenance en production).
//
//   pnpm build && node outils/interrupteurs_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace par passkey, agent enrôlé ; page Interrupteurs : état « désactivé » lu par l'agent ; « Activer… » prépare
// core.switch.set, signé dans le tiroir ; l'agent crée le témoin et relit l'état (« activé ») ; « Désactiver… » le retire.

import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { AIDES, PY, SUFFIXE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/interrupteurs_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const BASE = suffixer("kantama_interrupteurs");
const PROJET = "essai-interrupteurs";
const dossier = mkdtempSync(join(tmpdir(), "kantama-interrupteurs-nav-"));
const urgence = join(dossier, "urgence");
const temoin = join(urgence, "maintenance");

function nettoyer() {
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.close()
asyncio.run(m())`]);
}

let nav;
async function main() {
  etape("Central, console, navigateur ; kantama.yaml avec un interrupteur « maintenance » (fichier témoin)");
  mkdirSync(urgence);
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, `version: 1
project: {name: ${PROJET}, label: Essai interrupteurs}
environments: [production]
switches:
  - id: maintenance
    label: Site en maintenance
    description: Le site public répond 503 avec la page de maintenance ; le back-office reste ouvert.
    file: ${JSON.stringify(temoin.replace(/\\/g, "/"))}
`);
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin) => ev(`fetch(${JSON.stringify(chemin)}).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const vue = async () => (await api(`/v1/projets/${PROJET}/interrupteurs`)).corps;

  etape("Espace par passkey, agent enrôlé et connecté");
  await aller("/inscription");
  await remplir("Adresse", "interrupteurs");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "interrupteurs@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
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
    "--connecteurs", "0", "--derive", "0", "--port-http", "0", "--port-https", "0"], { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  const v0 = await jusqua(async () => {
    const x = await vue();
    return x?.interrupteurs?.length === 1 && x.pris_en_charge ? x : null;
  }, 60000, 1000, "interrupteur annoncé par l'agent");
  verifier(v0.interrupteurs[0].state === "off" && v0.interrupteurs[0].kind === "file", "état « désactivé » lu par l'agent (témoin absent)");

  etape("Activer : préparé, signé dans le tiroir, témoin créé, état relu");
  await aller(`/projets/${PROJET}/interrupteurs`);
  await voir("Site en maintenance");
  await voir("désactivé");
  await capturer("interrupteurs-desactive");
  await cliquer("^Activer");
  await voir("Basculer un interrupteur");
  await capturer("interrupteurs-tiroir");
  await cliquer("^Signer et ");
  await jusqua(() => existsSync(temoin), 60000, 500, "témoin créé par l'agent");
  const v1 = await jusqua(async () => ((await vue()).interrupteurs[0].state === "on" ? await vue() : null), 60000, 1000, "état relu « activé »");
  verifier(!!v1, "témoin créé par l'agent, état relu « activé » dans l'inventaire");
  const ordres = (await api(`/v1/ordres?projet=${PROJET}`)).corps;
  const liste = Array.isArray(ordres) ? ordres : ordres?.ordres ?? [];
  const o = liste.find((x) => x.action === "core.switch.set");
  if (o) {
    const d = (await api(`/v1/ordres/${o.id}`)).corps;
    verifier(d.resultat?.switch?.before === "off" && d.resultat?.switch?.after === "on" && /fichier créé/.test(d.resultat?.switch?.gesture ?? ""), "résultat signé : avant off, après on, fichier créé");
  }
  await attendre(500);
  await cliquer("Fermer|×").catch(() => undefined);
  await aller(`/projets/${PROJET}/interrupteurs`);
  await voir("activé");
  await capturer("interrupteurs-active");

  etape("Désactiver : témoin retiré");
  await cliquer("^Désactiver");
  await voir("Basculer un interrupteur");
  await cliquer("^Signer et ");
  await jusqua(() => !existsSync(temoin), 60000, 500, "témoin retiré par l'agent");
  await jusqua(async () => (await vue()).interrupteurs[0].state === "off", 60000, 1000, "état relu « désactivé »");
  verifier(true, "témoin retiré, état relu « désactivé »");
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
