// Outils communs aux essais dans un vrai navigateur : processus, ports, CDP minimal, aides DOM,
// démarrage du central + de la console + de Chrome headless avec authentificateur WebAuthn virtuel.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ICI = dirname(fileURLToPath(import.meta.url));
export const CONSOLE = resolve(ICI, "..");
export const SERVEUR = resolve(CONSOLE, "..", "serveur");
export const PY = join(SERVEUR, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
export const CHROME = process.env.CHROME ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
// La démo de l'utilisateur peut occuper 3000 : l'essai prend 3100 (rp_id « localhost » vaut pour tout port).
export const PORT_CONSOLE = Number(process.env.KANTAMA_PORT_CONSOLE ?? 3100);
export const CONSOLE_URL = `http://localhost:${PORT_CONSOLE}`;
export const PORT_CHROME = Number(process.env.KANTAMA_PORT_CHROME ?? 9333);
/** KANTAMA_ESSAI=a1 : base, proxy et réseau Docker propres à cet essai (agents en parallèle). */
export const SUFFIXE = process.env.KANTAMA_ESSAI ?? "";
export const suffixer = (nom, sep = "_") => (SUFFIXE ? `${nom}${sep}${SUFFIXE}` : nom);
export const attendre = (ms) => new Promise((r) => setTimeout(r, ms));

export const enfants = [];
export const resultats = [];

export function etape(t) {
  console.log(`\n▸ ${t}`);
}
export function verifier(ok, texte) {
  resultats.push(!!ok);
  console.log(`  ${ok ? "OK   " : "ÉCHEC"} ${texte}`);
  return ok;
}
export function lancer(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
  p.sortie = "";
  p.stdout.on("data", (d) => (p.sortie += d));
  p.stderr.on("data", (d) => (p.sortie += d));
  enfants.push(p);
  return p;
}
// Sous Windows, on peut lier 127.0.0.1 alors qu'un autre programme écoute sur toutes les interfaces :
// un port n'est libre que si personne n'y répond.
export async function portLibre(port) {
  return new Promise((r) => {
    const c = net.connect({ port, host: "127.0.0.1" });
    c.once("connect", () => (c.destroy(), r(false))).once("error", () => r(true));
  });
}
export async function portAuHasard() {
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
export async function jusqua(f, delai = 20000, pas = 200, quoi = "condition") {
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

export class Cdp {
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

// Aides DOM injectées dans la page (expression, sans « ; » final).
export const AIDES = `
window.__k = {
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

/** Base neuve, central (port libre) et console (3000). Renvoie l'URL du central.
 *  journal : niveau des journaux du central (« info » : toutes les requêtes, pour les essais qui les fouillent).
 *  origines : origines WebAuthn en plus de la console (app mobile : « android:apk-key-hash:… »).
 *  envCentral / envConsole : variables en plus pour le central et pour la console. */
export async function demarrerServeurs(base, { journal = "warning", origines = [], envCentral = {}, envConsole = {} } = {}) {
  if (!(await portLibre(PORT_CONSOLE))) throw new Error(`le port ${PORT_CONSOLE} est occupé : choisissez-en un autre avec KANTAMA_PORT_CONSOLE`);
  if (!existsSync(join(CONSOLE, ".next", "BUILD_ID"))) throw new Error("pas de build : lancez « pnpm build » dans console/");
  const port = await portAuHasard();
  const central = `http://127.0.0.1:${port}`;
  const prep = spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${base} WITH (FORCE)")
    await a.execute("CREATE DATABASE ${base}")
    await a.close()
asyncio.run(m())`], { encoding: "utf-8" });
  if (prep.status !== 0) throw new Error(prep.stderr);
  const env = { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${base}`, PYTHONPATH: SERVEUR,
    KANTAMA_ORIGINES: JSON.stringify([CONSOLE_URL, ...origines]), KANTAMA_URL_PUBLIQUE: central,
    // Notifications : jamais le vrai service Expo dans un essai (un essai qui en a besoin lève un factice local).
    KANTAMA_PUSH_URL: "http://127.0.0.1:9/push-desactive-dans-les-essais", ...envCentral };
  const mig = spawnSync(PY, ["-m", "alembic", "upgrade", "head"], { cwd: SERVEUR, env, encoding: "utf-8" });
  if (mig.status !== 0) throw new Error(mig.stderr);
  lancer(PY, ["-m", "uvicorn", "kantama_central.app:app", "--host", "127.0.0.1", "--port", String(port), "--log-level", journal, "--ws", "websockets-sansio"], { cwd: SERVEUR, env });
  lancer(process.execPath, [join(CONSOLE, "node_modules", "next", "dist", "bin", "next"), "start", "--port", String(PORT_CONSOLE)], { cwd: CONSOLE, env: { ...process.env, KANTAMA_CENTRAL: central, ...envConsole } });
  await jusqua(async () => (await fetch(`${central}/v1/sante`)).ok, 20000, 200, "central");
  await jusqua(async () => (await fetch(`${CONSOLE_URL}/connexion`)).ok, 30000, 300, "console");
  return central;
}

/** Chrome headless + un authentificateur virtuel ; renvoie les aides de navigation. */
export async function ouvrirNavigateur(captures) {
  mkdirSync(captures, { recursive: true });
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
  await cdp.envoyer("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  let n = 0;
  const capturer = async (nom) => {
    await attendre(400);
    const { data } = await cdp.envoyer("Page.captureScreenshot", { format: "png" });
    const f = join(captures, `${String(++n).padStart(2, "0")}-${nom}.png`);
    writeFileSync(f, Buffer.from(data, "base64"));
    console.log(`  capture : ${f}`);
  };
  const aller = async (chemin) => {
    await cdp.envoyer("Page.navigate", { url: CONSOLE_URL + chemin });
    await jusqua(() => cdp.eval("document.readyState === 'complete'"), 30000, 200, `chargement ${chemin}`);
  };
  const voir = (re, delai = 20000) => jusqua(() => cdp.eval(`new RegExp(${JSON.stringify(re)}, 'i').test(document.body.innerText)`), delai, 250, `texte /${re}/`);
  const cliquer = (re, delai = 15000) => jusqua(() => cdp.eval(`(${AIDES}, window.__k.cliquer(${JSON.stringify(re)}))`), delai, 250, `bouton /${re}/`);
  const remplir = (re, v) => jusqua(() => cdp.eval(`(${AIDES}, window.__k.remplir(${JSON.stringify(re)}, ${JSON.stringify(v)}))`), 15000, 250, `champ /${re}/`);
  const diagnostic = async () => {
    await capturer("echec").catch(() => undefined);
    const texte = await cdp.eval("document.body.innerText").catch(() => "");
    console.error(`  page : ${await cdp.eval("location.pathname").catch(() => "?")}\n  texte : ${texte.slice(0, 1500).replace(/\n+/g, " | ")}`);
    if (erreursConsole.length) console.error(`  console du navigateur : ${erreursConsole.slice(-5).join(" | ")}`);
  };
  return { cdp, capturer, aller, voir, cliquer, remplir, diagnostic, erreursConsole };
}

/** Fin d'essai : traces du central, arrêt des processus, bilan. */
export function terminer() {
  const traces = enfants.filter((p) => /uvicorn/.test(p.spawnargs.join(" ")) && /Traceback/.test(p.sortie));
  resultats.push(traces.length === 0);
  console.log(`  ${traces.length ? "ÉCHEC" : "OK   "} aucune exception dans les journaux du central`);
  for (const p of traces) console.log(p.sortie.slice(-2500));
  for (const p of enfants) p.kill();
  const ok = resultats.length > 0 && resultats.every(Boolean);
  console.log(`\n${ok ? "RÉUSSI" : "ÉCHEC"} : ${resultats.filter(Boolean).length}/${resultats.length} vérifications`);
  setTimeout(() => process.exit(ok ? 0 : 1), 500);
}
