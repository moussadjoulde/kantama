// Essai du lot N4 (canaux de notification), DANS UN VRAI NAVIGATEUR : console + central + Chrome (passkey virtuelle) + faux
// Telegram local (adresse fixe remplacée par KANTAMA_CANAUX_ESSAIS, essais seulement).
//
//   pnpm build && node outils/canaux_navigateur.mjs DOSSIER_CAPTURES
//
// Parcours : espace par passkey ; Alertes → Réglages : canal Telegram ajouté par le formulaire, adresse masquée (le jeton
// n'apparaît jamais dans la page), « Essai » reçu par le faux Telegram au texte fixe ; Solo : deuxième canal refusé (formule).

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { PY, attendre, demarrerServeurs, etape, jusqua, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!CAPTURES) {
  console.error("usage : node outils/canaux_navigateur.mjs DOSSIER_CAPTURES");
  process.exit(2);
}
const BASE = suffixer("kantama_canaux");
const PORT_FAUX = 18561;
const JETON = "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw0";
const recus = [];

function nettoyer() {
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.close()
asyncio.run(m())`]);
}

let nav;
let faux;
async function main() {
  etape("Faux Telegram local, central (clé des canaux d'essai), console, navigateur");
  faux = createServer((req, res) => {
    let corps = "";
    req.on("data", (d) => (corps += d));
    req.on("end", () => {
      recus.push({ url: req.url, json: JSON.parse(corps || "null") });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
  }).listen(PORT_FAUX, "127.0.0.1");
  await demarrerServeurs(BASE, {
    envCentral: { KANTAMA_CANAUX_CLE: randomBytes(32).toString("base64url"), KANTAMA_CANAUX_ESSAIS: JSON.stringify({ telegram: `http://127.0.0.1:${PORT_FAUX}` }) },
  });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);

  etape("Espace par passkey");
  await aller("/inscription");
  await remplir("Adresse", "canaux");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "canaux@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");

  etape("Canal Telegram ajouté, adresse masquée, essai reçu");
  await aller("/alertes/reglages");
  await voir("Canaux de notification");
  await remplir("Nom du canal", "Astreinte");
  await remplir("Jeton du bot", JETON);
  await remplir("Discussion", "-100123");
  await cliquer("^Ajouter le canal$");
  await voir("bot …saw0 · discussion -100123");
  verifier(!(await ev(`document.body.innerText.includes(${JSON.stringify(JETON)})`)), "le jeton n'apparaît plus dans la page (forme masquée seulement)");
  await cliquer("^Essai$");
  await voir("Essai reçu par « Astreinte »");
  await jusqua(() => recus.length > 0, 10000, 200, "message reçu par le faux Telegram");
  const m = recus.at(-1);
  verifier(m.url === `/bot${JETON}/sendMessage` && m.json.chat_id === "-100123" && m.json.text.startsWith("[essai]"), "message d'essai fixe envoyé à la bonne discussion");
  await capturer("canaux");
  verifier(await ev("/1 sur 1/.test(document.body.innerText) && /1 canal au plus/.test(document.body.innerText)"), "Solo : un canal au plus, formulaire remplacé par la limite");
}

main()
  .catch(async (e) => {
    console.error(`\nÉCHEC : ${e.message}`);
    if (nav) await nav.diagnostic();
    verifier(false, e.message);
  })
  .finally(async () => {
    await attendre(300);
    faux?.close();
    nettoyer();
    terminer();
  });
