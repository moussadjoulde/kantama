// Essai de bout en bout du lot 2, DANS UN VRAI NAVIGATEUR :
//   console Next.js (next start, port 3100 par défaut) + serveur central (port libre, base neuve « kantama_console »)
//   + Chrome headless piloté par CDP avec deux authentificateurs WebAuthn virtuels (« PC » et « téléphone »)
//   + le vrai binaire de l'agent (Go).
//
//   pnpm build && node outils/bout_en_bout.mjs CHEMIN/kantama(.exe) CHEMIN/kantama.yaml DOSSIER_CAPTURES
//
// Parcours : création d'espace par passkey → second appareil → enrôlement de l'agent (code, empreinte
// recopiée, approbation) → connexion de l'agent → action préparée depuis le formulaire généré → relecture
// et signature dans le tiroir → reçu signé de l'agent ; puis une action « double » signée par les deux appareils.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const ICI = dirname(fileURLToPath(import.meta.url));
const CONSOLE = resolve(ICI, "..");
const SERVEUR = resolve(CONSOLE, "..", "serveur");
const PY = join(SERVEUR, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const [AGENT, MANIFESTE, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !MANIFESTE || !CAPTURES) {
  console.error("usage : node outils/bout_en_bout.mjs AGENT MANIFESTE DOSSIER_CAPTURES");
  process.exit(2);
}
mkdirSync(CAPTURES, { recursive: true });
const BASE = "kantama_console" + (process.env.KANTAMA_ESSAI ? `_${process.env.KANTAMA_ESSAI}` : "");
const URL_BASE = `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`;
const PORT_CONSOLE = Number(process.env.KANTAMA_PORT_CONSOLE ?? 3100); // 3000 peut être pris par une démo
const CONSOLE_URL = `http://localhost:${PORT_CONSOLE}`;
const PORT_CHROME = Number(process.env.KANTAMA_PORT_CHROME ?? 9333);
const enfants = [];
const resultats = [];
const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

function etape(t) {
  console.log(`\n▸ ${t}`);
}
function verifier(ok, texte) {
  resultats.push(!!ok);
  console.log(`  ${ok ? "OK   " : "ÉCHEC"} ${texte}`);
  return ok;
}
function lancer(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
  p.sortie = "";
  p.stdout.on("data", (d) => (p.sortie += d));
  p.stderr.on("data", (d) => (p.sortie += d));
  enfants.push(p);
  return p;
}
// Sous Windows, on peut lier 127.0.0.1 alors qu'un autre programme écoute sur toutes les interfaces :
// un port n'est libre que si personne n'y répond.
async function portLibre(port) {
  return new Promise((r) => {
    const c = net.connect({ port, host: "127.0.0.1" });
    c.once("connect", () => (c.destroy(), r(false))).once("error", () => r(true));
  });
}
async function portAuHasard() {
  for (;;) {
    const p = await new Promise((r) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const { port } = s.address();
        s.close(() => r(port));
      });
    });
    if (await portLibre(p)) return p;
  }
}
async function jusqua(f, delai = 20000, pas = 200, quoi = "condition") {
  const fin = Date.now() + delai;
  let dernier;
  while (Date.now() < fin) {
    try {
      dernier = await f();
      if (dernier) return dernier;
    } catch (e) {
      dernier = e;
    }
    await attendre(pas);
  }
  throw new Error(`délai dépassé : ${quoi}${dernier instanceof Error ? ` (${dernier.message}${dernier.cause ? " · " + (dernier.cause.code ?? dernier.cause.message) : ""})` : ""}`);
}

// ── CDP minimal ─────────────────────────────────────────────────────────────
class Cdp {
  constructor(url) {
    this.n = 0;
    this.attentes = new Map();
    this.ecouteurs = [];
    this.ws = new WebSocket(url);
    this.ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && this.attentes.has(d.id)) {
        const { ok, ko } = this.attentes.get(d.id);
        this.attentes.delete(d.id);
        d.error ? ko(new Error(`${d.error.message} ${d.error.data ?? ""}`)) : ok(d.result);
      } else if (d.method) this.ecouteurs.forEach((f) => f(d));
    };
    this.pret = new Promise((r) => (this.ws.onopen = r));
  }
  envoyer(method, params = {}) {
    const id = ++this.n;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((ok, ko) => this.attentes.set(id, { ok, ko }));
  }
  async eval(expr) {
    const r = await this.envoyer("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
}

// Aides DOM (exécutées dans la page)
const AIDES = `
window.__k = {
  texte: () => document.body.innerText,
  visible: (el) => !!el && el.getClientRects().length > 0,
  bouton: (re) => { const ok = (b) => window.__k.visible(b) && new RegExp(re, 'i').test(b.innerText.trim()) && !b.disabled; const zone = document.querySelector('.ti') || document.querySelector('.gx-m'); return (zone ? [...zone.querySelectorAll('button, a')].find(ok) : null) || [...document.querySelectorAll('button, a')].find(ok); },
  cliquer: (re) => { const b = window.__k.bouton(re); if (!b) return false; b.click(); return true; },
  // Clic limité au tiroir ou au panneau principal, sans repli sur la barre latérale (dont les liens
  // homonymes, comme « Ajouter un serveur », rechargeraient la page avant qu'elle soit prête).
  cliquerZone: (re) => { const zone = document.querySelector('.ti') || document.querySelector('.gx-m'); if (!zone) return false; const b = [...zone.querySelectorAll('button, a')].find((b) => window.__k.visible(b) && new RegExp(re, 'i').test(b.innerText.trim()) && !b.disabled); if (!b) return false; b.click(); return true; },
  champ: (re) => {
    for (const l of document.querySelectorAll('label')) {
      if (new RegExp(re, 'i').test(l.innerText)) {
        const c = l.htmlFor ? document.getElementById(l.htmlFor) : l.querySelector('input,select,textarea');
        if (c) return c;
      }
    }
    return [...document.querySelectorAll('input,select,textarea')].find((c) => new RegExp(re, 'i').test((c.placeholder||'') + ' ' + (c.name||'') + ' ' + (c.getAttribute('aria-label')||'')));
  },
  remplir: (re, v) => {
    const c = window.__k.champ(re); if (!c) return false;
    const proto = c.tagName === 'SELECT' ? HTMLSelectElement.prototype : c.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(c, v);
    c.dispatchEvent(new Event(c.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    c.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  },
}`;

async function main() {
  if (!(await portLibre(PORT_CONSOLE))) throw new Error(`le port ${PORT_CONSOLE} est occupé : choisissez-en un autre avec KANTAMA_PORT_CONSOLE`);
  const PORT = await portAuHasard();
  const CENTRAL = `http://127.0.0.1:${PORT}`;
  if (!existsSync(join(CONSOLE, ".next", "BUILD_ID"))) throw new Error("pas de build : lancez « pnpm build » dans console/");

  etape(`Base neuve, serveur central (${PORT}) et console (${PORT_CONSOLE})`);
  const prep = spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.execute("CREATE DATABASE ${BASE}")
    await a.close()
asyncio.run(m())`], { encoding: "utf-8" });
  if (prep.status !== 0) throw new Error(prep.stderr);
  const env = { ...process.env, KANTAMA_BASE_URL: URL_BASE, PYTHONPATH: SERVEUR, KANTAMA_ORIGINES: `["${CONSOLE_URL}"]`, KANTAMA_URL_PUBLIQUE: CENTRAL };
  const mig = spawnSync(PY, ["-m", "alembic", "upgrade", "head"], { cwd: SERVEUR, env, encoding: "utf-8" });
  if (mig.status !== 0) throw new Error(mig.stderr);
  const central = lancer(PY, ["-m", "uvicorn", "kantama_central.app:app", "--host", "127.0.0.1", "--port", String(PORT), "--log-level", "warning", "--ws", "websockets-sansio"], { cwd: SERVEUR, env });
  const next = lancer(process.execPath, [join(CONSOLE, "node_modules", "next", "dist", "bin", "next"), "start", "--port", String(PORT_CONSOLE)], { cwd: CONSOLE, env: { ...process.env, KANTAMA_CENTRAL: CENTRAL } });
  await jusqua(async () => (await fetch(`${CENTRAL}/v1/sante`)).ok, 20000, 200, "central");
  await jusqua(async () => (await fetch(`${CONSOLE_URL}/connexion`)).ok, 30000, 300, "console");
  verifier(true, "central et console démarrés");

  etape("Chrome headless + deux authentificateurs virtuels");
  const profil = mkdtempSync(join(tmpdir(), "kantama-chrome-"));
  lancer(CHROME, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", `--user-data-dir=${profil}`, `--remote-debugging-port=${PORT_CHROME}`, "about:blank"]);
  const cible = await jusqua(async () => (await (await fetch(`http://127.0.0.1:${PORT_CHROME}/json/list`)).json()).find((t) => t.type === "page"), 20000, 300, "chrome");
  const cdp = new Cdp(cible.webSocketDebuggerUrl);
  await cdp.pret;
  await cdp.envoyer("Page.enable");
  await cdp.envoyer("Runtime.enable");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const erreursConsole = [];
  cdp.ecouteurs.push((d) => {
    if (d.method === "Runtime.exceptionThrown") erreursConsole.push(d.params.exceptionDetails?.exception?.description ?? d.params.exceptionDetails?.text);
    if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") erreursConsole.push(d.params.args.map((a) => a.value ?? a.description).join(" "));
  });
  await cdp.envoyer("WebAuthn.enable", { enableUI: false });
  const options = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };
  // Un seul appareil branché à la fois (Chrome attendrait sinon chaque authentificateur) : à chaque
  // bascule, on garde les clés de l'appareil débranché pour les lui rendre quand il revient.
  const pc = "pc";
  const tel = "tel";
  const cles = { pc: [], tel: [] };
  let branche = null;
  let idBranche = null;
  const utiliser = async (appareil) => {
    if (branche === appareil) return;
    if (idBranche) {
      cles[branche] = (await cdp.envoyer("WebAuthn.getCredentials", { authenticatorId: idBranche })).credentials;
      await cdp.envoyer("WebAuthn.removeVirtualAuthenticator", { authenticatorId: idBranche });
    }
    ({ authenticatorId: idBranche } = await cdp.envoyer("WebAuthn.addVirtualAuthenticator", { options: { ...options, transport: appareil === pc ? "internal" : "usb" } }));
    for (const credential of cles[appareil]) await cdp.envoyer("WebAuthn.addCredential", { authenticatorId: idBranche, credential });
    branche = appareil;
    console.log(`  [appareil branché : ${appareil} · ${idBranche} · ${cles[appareil].length} clé(s)]`);
  };
  await utiliser(pc);

  let n = 0;
  const capturer = async (nom) => {
    await attendre(400);
    const { data } = await cdp.envoyer("Page.captureScreenshot", { format: "png" });
    const f = join(CAPTURES, `${String(++n).padStart(2, "0")}-${nom}.png`);
    writeFileSync(f, Buffer.from(data, "base64"));
    console.log(`  capture : ${f}`);
  };
  diagnostic = async () => {
    await capturer("echec").catch(() => undefined);
    const texte = await cdp.eval("document.body.innerText").catch(() => "");
    console.error(`  page : ${await cdp.eval("location.pathname").catch(() => "?")}\n  texte : ${texte.slice(0, 1200).replace(/\n+/g, " | ")}`);
    if (erreursConsole.length) console.error(`  console du navigateur : ${erreursConsole.slice(-5).join(" | ")}`);
  };
  const aller = async (chemin) => {
    await cdp.envoyer("Page.navigate", { url: CONSOLE_URL + chemin });
    await jusqua(() => cdp.eval("document.readyState === 'complete'"), 30000, 200, `chargement ${chemin}`);
    await cdp.eval(AIDES);
  };
  const voir = (re, delai = 20000) => jusqua(() => cdp.eval(`(${AIDES}, new RegExp(${JSON.stringify(re)}, 'i').test(document.body.innerText))`), delai, 250, `texte /${re}/`);
  const cliquer = (re, delai = 15000) => jusqua(() => cdp.eval(`(${AIDES}, window.__k.cliquer(${JSON.stringify(re)}))`), delai, 250, `bouton /${re}/`);
  const remplir = (re, v) => jusqua(() => cdp.eval(`(${AIDES}, window.__k.remplir(${JSON.stringify(re)}, ${JSON.stringify(v)}))`), 15000, 250, `champ /${re}/`);

  etape("Création de l'espace « ibrahima » avec la passkey de ce PC");
  await aller("/inscription");
  await remplir("Adresse", "ibrahima");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "ibrahima@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await capturer("inscription");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  verifier(true, "espace créé, session ouverte, arrivée sur Agents");
  await voir("serveur|agent");
  await capturer("agents-premier");

  etape("Second appareil (« téléphone ») ajouté AVANT l'enrôlement : il sera dans la liste de confiance");
  await aller("/appareils");
  await voir("PC HP");
  await cliquer("^Ajouter un appareil$");
  await remplir("Nom de l.appareil", "Téléphone");
  await utiliser(tel);
  await cliquer("^Créer la passkey$");
  await jusqua(() => cdp.eval("[...document.querySelectorAll('td, th')].some((c) => c.innerText.includes('Téléphone'))"), 20000, 250, "ligne « Téléphone » dans le tableau");
  verifier(await cdp.eval("document.body.innerText.includes('PC HP') && document.body.innerText.includes('Téléphone')"), "deux passkeys listées");
  await utiliser(pc);
  await capturer("appareils");

  etape("Enrôlement de l'agent : code, commande, empreinte recopiée, approbation");
  await aller("/agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  console.log(`  code affiché : ${code}`);
  await capturer("enrolement-commande");
  const dossier = mkdtempSync(join(tmpdir(), "kantama-agent-"));
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", CENTRAL, "--code", code, "--dossier", dossier]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte de l'agent");
  // Étape 4 du plan : l'agent affiche aussi l'empreinte en 6 mots ; la console doit afficher LES MÊMES (codage Go et
  // codage TS indépendants), et la saisie en mots doit suffire à approuver.
  const mots = (enrol.sortie.match(/Empreinte de cet agent : [0-9a-f ]{19} · ([a-z]+(?: [a-z]+){5})/) || [])[1];
  console.log(`  empreinte affichée par l'agent : ${empreinte} · ${mots}`);
  await voir(empreinte.split(" ")[0]);
  const motsConsole = await jusqua(() => cdp.eval("[...document.querySelectorAll('.ag-mots li b')].map((b) => b.innerText).join(' ')"), 15000, 200, "mots de l'empreinte dans la console");
  verifier(!!mots && motsConsole === mots, `mêmes 6 mots dans la console et sur le serveur (${motsConsole})`);
  await capturer("enrolement-attente");
  // Même étape au téléphone (390 px, émulation CDP) : pas de défilement horizontal, puis retour au bureau.
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await attendre(400);
  verifier(await cdp.eval("document.documentElement.scrollWidth <= window.innerWidth + 1"), "comparaison au téléphone : pas de défilement horizontal");
  await capturer("comparaison-telephone");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await attendre(300);
  await remplir("mpreinte", mots.toUpperCase());
  await voir("Identique : c'est bien cet agent");
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  verifier(/Passkeys de confiance reçues[\s\S]*PC HP[\s\S]*Téléphone/.test(enrol.sortie), "l'agent a reçu les deux passkeys de confiance");
  await capturer("enrolement-fini");

  etape("Connexion de l'agent (inventaire du manifeste)");
  // --sondes 0 : le manifeste d'exemple déclare les sondes de vrais domaines ; l'essai reste local.
  const agent = lancer(AGENT, ["agent", "connecter", "--central", CENTRAL, "--manifeste", MANIFESTE, "--dossier", dossier, "--sondes", "0"]);
  await attendre(1500); // l'agent refuse les ordres émis dans la seconde de son démarrage
  // Le premier inventaire (docker, compose) peut prendre plusieurs secondes sur une machine chargée : les pages du
  // projet ne s'ouvrent qu'une fois le projet annoncé (le fil d'Ariane affiche « kaloum-shop » même avant).
  await jusqua(() => cdp.eval("fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === 'kaloum-shop'))"), 60000, 500, "projet annoncé");
  // L'assistant suit en direct : connecté → services → première action (sans recharger la page).
  await voir("6 · Première action");
  // L'inventaire est relu toutes les 4 s tant qu'il manque : la première action nomme le projet dès qu'il arrive.
  await voir("Le projet kaloum-shop déclare", 20000);
  verifier(await cdp.eval("document.body.innerText.includes('Connecté')"), "assistant passé seul aux services et à la première action");
  await capturer("assistant-premiere-action");
  // Même étape au téléphone (390 px, émulation CDP) : pas de défilement horizontal, puis retour au bureau.
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await attendre(400);
  verifier(await cdp.eval("document.documentElement.scrollWidth <= window.innerWidth + 1"), "assistant fin au téléphone : pas de défilement horizontal");
  await capturer("assistant-fin-telephone");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await attendre(300);
  await aller("/projets/kaloum-shop");
  await voir("kaloum-shop");
  verifier(true, "projet visible dans la console");
  await capturer("projet-vue");

  etape("Action simple préparée depuis le formulaire généré, signée par le PC");
  await aller("/projets/kaloum-shop/actions");
  await voir("payments.reconcile|Rapprocher");
  await capturer("actions");
  await cdp.eval(`(${AIDES}, (() => { const l = [...document.querySelectorAll('*')].filter(e => e.children.length < 40 && /payments\\.reconcile/.test(e.innerText)).sort((a,b)=>a.innerText.length-b.innerText.length); for (const e of l) { const b = [...e.querySelectorAll('button,a')].find(b => /Préparer/i.test(b.innerText)); if (b) { b.click(); return true; } } return false; })())`);
  await remplir("reference|référence", "PAY-123456");
  await cdp.eval(`(${AIDES}, (() => { const s = window.__k.champ('nvironnement'); if (s && s.tagName === 'SELECT') { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(s,'production'); s.dispatchEvent(new Event('change',{bubbles:true})); } return true; })())`);
  await capturer("preparer");
  await cliquer("^Préparer");
  await voir("Sceau de l.ordre");
  await capturer("relire");
  await cliquer("^Signer et ");
  await voir("Accepté|accepté par l'agent|reçu vérifié", 30000);
  verifier(true, "reçu signé de l'agent : accepté");
  await capturer("recu");
  // Lot 4 : l'agent exécute ensuite l'action. Le fichier compose de l'exemple KALOUM-SHOP n'existe pas
  // sur la machine d'essai : échec d'exécution signé, distinct d'un refus, sans toucher à aucun conteneur.
  await voir("Échec · résultat signé", 30000);
  verifier(await cdp.eval("/fichier compose introuvable/.test(document.querySelector('.ti').innerText) && /Vérifié et accepté par l'agent/.test(document.querySelector('.ti').innerText)"),
    "accepté par l'agent puis échec d'exécution signé (fichier compose absent), distinct d'un refus");

  etape("Action « double » : PC puis téléphone");
  await aller("/projets/kaloum-shop/actions");
  await voir("escrow.release|séquestre");
  await cdp.eval(`(${AIDES}, (() => { const l = [...document.querySelectorAll('*')].filter(e => e.children.length < 40 && /escrow\\.release/.test(e.innerText)).sort((a,b)=>a.innerText.length-b.innerText.length); for (const e of l) { const b = [...e.querySelectorAll('button,a')].find(b => /Préparer/i.test(b.innerText)); if (b) { b.click(); return true; } } return false; })())`);
  await remplir("^Livraison", "43");
  await remplir("^Montant", "1250000");
  await remplir("^Motif", "livraison confirmée");
  await cliquer("^Préparer");
  await voir("Sceau de l.ordre");
  await cliquer("Signer \\(1 sur 2\\)");
  await voir("Signer avec un autre appareil");
  await capturer("double-une-signature");
  await utiliser(tel);
  await cliquer("Signer avec un autre appareil");
  await voir("Accepté|accepté par l'agent|reçu vérifié", 30000);
  verifier(true, "double signature acceptée par l'agent");
  await capturer("double-recu");

  etape("À signer, Activité et vérification de la chaîne");
  await aller("/a-signer?f=traites");
  await voir("escrow.release|séquestre|payments");
  await capturer("a-signer-traites");
  await aller("/activite");
  await voir("Chaîne intacte");
  verifier(await cdp.eval("/Chaîne intacte/.test(document.body.innerText)"), "journal chaîné intact");
  await capturer("activite");
  await aller("/");
  await voir("kaloum-shop");
  await capturer("vue-ensemble");

  etape("Déconnexion puis reconnexion par passkey");
  await cdp.eval(`(${AIDES}, document.querySelector('.gx-org')?.click(), true)`);
  await cliquer("Se déconnecter");
  await jusqua(() => cdp.eval("location.pathname === '/connexion'"), 15000, 250, "page de connexion");
  await utiliser(pc);
  await capturer("connexion");
  await cliquer("^Continuer avec");
  await jusqua(() => cdp.eval("location.pathname === '/'"), 20000, 250, "retour sur la vue d'ensemble");
  verifier(true, "reconnexion par passkey");

  verifier(erreursConsole.length === 0, `aucune erreur dans la console du navigateur${erreursConsole.length ? ` : ${erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
  agent.kill();
  void central;
  void next;
}

let diagnostic = async () => undefined;
main()
  .catch(async (e) => {
    resultats.push(false);
    console.error(`\nÉCHEC : ${e.message}`);
    await diagnostic();
    for (const p of enfants) if (p.sortie && /agent|uvicorn|next/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(0, 3).join(" ")}\n${p.sortie.slice(-1500)}`);
  })
  .finally(() => {
    const traces = enfants.filter((p) => /uvicorn/.test(p.spawnargs.join(" ")) && /Traceback/.test(p.sortie));
    resultats.push(traces.length === 0);
    console.log(`  ${traces.length ? "ÉCHEC" : "OK   "} aucune exception dans les journaux du central`);
    for (const p of traces) console.log(p.sortie.slice(-2500));
    for (const p of enfants) p.kill();
    const ok = resultats.length > 0 && resultats.every(Boolean);
    console.log(`\n${ok ? "RÉUSSI" : "ÉCHEC"} : ${resultats.filter(Boolean).length}/${resultats.length} vérifications`);
    setTimeout(() => process.exit(ok ? 0 : 1), 500);
  });
