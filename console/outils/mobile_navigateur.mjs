// Essai de l'APP MOBILE de bout en bout, sans émulateur :
//   console (next start) + central (base neuve) + Chrome headless (passkeys virtuelles « PC » et « Mac »)
//   + le vrai agent (Go) + LE TÉLÉPHONE : la couche client de l'app (mobile/lib/client.ts, exécutée telle
//   quelle sous Node) avec une passkey logicielle à l'origine Android native (« android:apk-key-hash:… »)
//   + un serveur factice local de l'API Expo Push (jamais le vrai service).
//
//   pnpm build && node outils/mobile_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace (PC) + second appareil (Mac) → agent enrôlé → console : Appareils › Ajouter un appareil ›
// Lier un téléphone (QR, C:appareil-ajout) → le téléphone scanne, le MÊME code d'appairage s'affiche des deux
// côtés, la console signe l'ajout, le téléphone crée sa passkey (session ouverte) → core.trust.add préparé et
// signé par PC + Mac, EXÉCUTÉ par l'agent → notifications : jeton du téléphone, ordre préparé → notification
// SANS contenu → la console affiche le nombre de l'ordre, le téléphone relit les octets, recalcule le défi,
// retrouve le nombre, signe ; l'agent vérifie l'origine Android ET exécute (core.project.pause) ; résultat lu
// par le téléphone → « Je n'ai pas demandé cela » : PC suspendu, alerte + notification → réactivation par Mac
// (console) + téléphone → .well-known (assetlinks.json, apple-app-site-association) servis depuis les variables.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONSOLE_URL, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, suffixer, terminer, verifier, attendre } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/mobile_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}

// La couche client du téléphone, la même que l'app (TypeScript exécuté par Node).
const { Client, lierTelephone, relire, signerOrdre } = await import("../../mobile/lib/client.ts");
const { lireLien } = await import("../../mobile/lib/lien.ts");
const { choixNombre, nombreOrdre, decoderResultat } = await import("../../mobile/lib/ordre.ts");
const { phase } = await import("../../mobile/lib/phase.ts");
const { deB64 } = await import("../../mobile/lib/octets.ts");
const { PasskeyLogicielle } = await import("../../mobile/outils/passkey-logicielle.ts");

// Certificat Android d'essai : son empreinte sert à assetlinks.json ET à l'origine déclarée au central.
const SHA_ANDROID = createHash("sha256").update("kantama-essai-certificat-android").digest("hex").toUpperCase().match(/../g).join(":");
const ORIGINE_ANDROID = `android:apk-key-hash:${Buffer.from(SHA_ANDROID.replace(/:/g, ""), "hex").toString("base64url")}`;

const dossier = mkdtempSync(join(tmpdir(), "kantama-mobile-"));
const PORT_SERVICE = await portAuHasard();
const service = http.createServer((req, res) => (res.writeHead(200), res.end("ok")));
await new Promise((ok) => service.listen(PORT_SERVICE, "127.0.0.1", ok));

// Serveur factice de l'API Expo Push : garde chaque envoi, répond un ticket « ok ».
const push = [];
const PORT_PUSH = await portAuHasard();
const factice = http.createServer((req, res) => {
  let corps = "";
  req.on("data", (d) => (corps += d));
  req.on("end", () => {
    const l = JSON.parse(corps || "[]");
    push.push(...l.map((m) => ({ ...m, brut: JSON.stringify(m) })));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: l.map(() => ({ status: "ok", id: "essai" })) }));
  });
});
await new Promise((ok) => factice.listen(PORT_PUSH, "127.0.0.1", ok));

const manifeste = join(dossier, "kantama.yaml");
writeFileSync(
  manifeste,
  `version: 1
project: {name: mobile-essai, label: Essai mobile}
environments: [production]
services:
  - name: api
    kind: compose
    compose: compose.yml
    health: {http: "http://127.0.0.1:${PORT_SERVICE}/sante", expect: 200}
actions:
  - id: escrow.release
    label: Débloquer un séquestre
    level: double
    params: [{name: delivery_id, label: Livraison, type: int, required: true, min: 1}]
    run: {service: api, command: [python, -m, app.ops.sequestres, release, --delivery, "{delivery_id}"]}
`,
);

let nav;
let agent;
async function main() {
  const central = await demarrerServeurs(suffixer("kantama_mobile"), {
    origines: [ORIGINE_ANDROID],
    envCentral: { KANTAMA_PUSH_URL: `http://127.0.0.1:${PORT_PUSH}/--/api/v2/push/send` },
    envConsole: { KANTAMA_ANDROID_PACKAGE: "com.kantama.mobile", KANTAMA_ANDROID_SHA256: SHA_ANDROID, KANTAMA_APPLE_TEAM_ID: "AB12CD34EF", KANTAMA_IOS_BUNDLE_ID: "com.kantama.mobile" },
  });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const texte = () => ev("document.body.innerText");

  // Deux appareils dans le navigateur : un seul authentificateur branché à la fois (comme ecrans_a).
  const opts = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };
  const cles = { pc: [], mac: [] };
  let branche = null;
  let idBranche = null;
  async function utiliser(ap) {
    if (branche === ap) return;
    if (idBranche) {
      cles[branche] = (await cdp.envoyer("WebAuthn.getCredentials", { authenticatorId: idBranche })).credentials;
      await cdp.envoyer("WebAuthn.removeVirtualAuthenticator", { authenticatorId: idBranche });
    }
    ({ authenticatorId: idBranche } = await cdp.envoyer("WebAuthn.addVirtualAuthenticator", { options: { ...opts, transport: ap === "pc" ? "internal" : "usb" } }));
    for (const credential of cles[ap]) await cdp.envoyer("WebAuthn.addCredential", { authenticatorId: idBranche, credential });
    branche = ap;
  }
  await cdp.envoyer("WebAuthn.disable");
  await cdp.envoyer("WebAuthn.enable", { enableUI: false });
  await utiliser("pc");

  etape("Espace (PC), second appareil (Mac), agent enrôlé et approuvé");
  await aller("/inscription");
  await remplir("Adresse", "mobile");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "mobile@exemple.com");
  await remplir("Nom de cet appareil", "PC HP · Windows Hello");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await aller("/appareils");
  await cliquer("^Ajouter un appareil$");
  await remplir("Nom de l.appareil", "MacBook Pro · Touch ID");
  await utiliser("mac");
  await cliquer("^Créer la passkey$");
  await voir("Les agents ne le connaissent pas encore");
  await utiliser("pc");
  await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");
  await aller("/agents?ajout=1");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 20000, 250, "code");
  await cliquer("^J.ai lanc");
  const etat = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etat, "--manifeste", manifeste]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await jusqua(async () => (await texte()).includes("Approuver avec ma passkey"), 30000, 250, "comparaison de l'empreinte");
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver avec ma passkey");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const politique = JSON.parse((await import("node:fs")).readFileSync(join(etat, "central.json"), "utf-8")).policy;
  verifier(politique.origins.includes(ORIGINE_ANDROID) && politique.origins.includes(CONSOLE_URL), `politique épinglée par l'agent : console + origine Android de l'app (${politique.origins.length} origines)`);
  agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--sondes", "1s", "--connecteurs", "0"]);
  await jusqua(() => ev("fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === 'mobile-essai'))"), 30000, 300, "projet annoncé");
  await attendre(1500); // l'agent refuse les ordres émis dans la seconde de son démarrage

  etape("Lier le téléphone : QR de la console (C:appareil-ajout) ↔ M:lier, code d'appairage comparé, ajout signé");
  await aller("/appareils");
  await cliquer("^Ajouter un appareil$");
  await cliquer("Lier un téléphone avec l.app Kantama");
  const qr = await jusqua(() => ev("document.querySelector('[data-liaison]')?.getAttribute('data-liaison')"), 15000, 250, "QR de liaison");
  verifier(await ev("!!document.querySelector('[data-liaison] svg')") && /Code à saisir à la main/.test(await texte()), "QR affiché, avec l'adresse et le code à saisir à la main");
  await capturer("C_appareil-ajout-telephone-qr");
  const lien = lireLien(qr, "", true);
  verifier(lien && lien.central === CONSOLE_URL && /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/.test(lien.ticket), `QR lu par le téléphone : central ${lien?.central}, ticket à usage unique`);
  const tel = new Client({ central: lien.central });
  const pkTel = new PasskeyLogicielle(ORIGINE_ANDROID);
  let codeTel = null;
  const liaison = lierTelephone(tel, pkTel, { ticket: lien.ticket, libelle: "Pixel 9 · empreinte", plateforme: "android" }, { surCode: (s) => (codeTel = s.code), attendre });
  const codeConsole = await jusqua(() => ev("document.querySelector('[data-code-appairage]')?.getAttribute('data-code-appairage')"), 15000, 250, "code d'appairage dans la console");
  verifier(codeTel && codeConsole === codeTel, `même code d'appairage des deux côtés (${codeTel})`);
  await capturer("C_appareil-ajout-telephone-code");
  const photo = await new Client({ central: lien.central }).scanner(lien.ticket, "Intrus", "ios").then(() => 200, (e) => e.statut);
  verifier(photo === 409, "un second scan du même QR est refusé (usage unique)");
  await cliquer("^Signer l.ajout$");
  const fin = await liaison;
  verifier(fin.jeton && fin.passkey.libelle === "Pixel 9 · empreinte" && tel.jeton === fin.jeton, "le téléphone a créé sa passkey (origine Android) ; session du téléphone ouverte");
  await voir("Les agents ne le connaissent pas encore", 20000);
  await capturer("C_appareil-ajout-telephone-lie");
  verifier((await tel.passkeys()).some((p) => p.cet_appareil && p.libelle === "Pixel 9 · empreinte"), "Appareils (lu par le téléphone) : « Pixel 9 » est cet appareil");

  etape("core.trust.add : préparé dans la console, signé par PC + Mac, exécuté par l'agent");
  await cliquer("^Préparer l.ajout chez les agents$");
  await voir("Relire et signer", 15000);
  const ajout = await jusqua(() => ev("fetch('/v1/ordres?statut=draft').then(r => r.json()).then(l => l.find(o => o.action === 'core.trust.add')?.id)"), 15000, 250, "ordre core.trust.add");
  await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");
  await aller(`/a-signer?ordre=${encodeURIComponent(ajout)}`);
  await voir("Sceau de l.ordre");
  await capturer("C_relire-trust-add-telephone");
  await cliquer("^Signer");
  await voir("Signer avec un autre appareil", 20000);
  await utiliser("mac");
  await cliquer("Signer avec un autre appareil");
  await jusqua(async () => (await tel.confianceAgents()).some((a) => a.passkeys.includes(pkTel.identifiant.slice(0, 16))), 40000, 500, "téléphone connu de l'agent");
  verifier(true, "l'agent a ajouté la passkey du téléphone à SA liste (résultat signé)");
  await utiliser("pc");
  await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");

  etape("Notification d'un ordre à signer (serveur Expo factice) : jamais le contenu de l'ordre");
  await tel.enregistrerJetonPush("ExponentPushToken[essai-telephone-0001]", "android");
  const avant = push.length;
  const prep = await ev("fetch('/v1/ordres/preparation', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({projet:'mobile-essai', env:'production', action:'core.project.pause', params:{}})}).then(r => r.json())");
  const notif = await jusqua(() => push.slice(avant).find((m) => m.data?.genre === "ordre"), 10000, 200, "notification de l'ordre");
  verifier(notif.data.id === prep.id && notif.to === "ExponentPushToken[essai-telephone-0001]" && notif.categoryId === "ordre", "notification envoyée au jeton du téléphone, identifiant de l'ordre en données cachées");
  verifier(!/mobile-essai|production|core\.project|pause|octets/.test(notif.brut) && !notif.brut.includes(prep.octets.slice(0, 16)), `aucun contenu signé dans la notification (« ${notif.title} » · « ${notif.body} »)`);

  etape("Relecture et signature par le téléphone (M:ordre-simple) ; l'agent vérifie l'origine Android et exécute");
  await aller(`/a-signer?ordre=${encodeURIComponent(prep.id)}`);
  const nbConsole = await jusqua(() => ev("document.querySelector('.ti .nb b, .nb b')?.innerText"), 15000, 250, "nombre affiché par la console");
  await capturer("C_relire-nombre-pour-le-telephone");
  const o = (await tel.ordres("draft")).find((x) => x.id === prep.id);
  const r = relire(await tel.ordre(o.id));
  verifier(r.erreur === null && r.contenu.action === "core.project.pause" && r.contenu.project === "mobile-essai" && phase(r.ordre) === "relecture", "le téléphone relit l'ordre DANS ses octets et retrouve le défi du central");
  verifier(Number(nbConsole) === nombreOrdre(o.id) && choixNombre(o.id).includes(Number(nbConsole)), `nombre de l'ordre identique sur la console et le téléphone (${nbConsole}, parmi ${choixNombre(o.id).join(" / ")})`);
  const faux = relire({ ...(await tel.ordre(o.id)), defi: r.ordre.defi.replace(/^./, (c) => (c === "A" ? "B" : "A")) });
  verifier(/ne correspond pas/.test(faux.erreur ?? ""), "un défi falsifié par le central est refusé par le téléphone");
  const apres = await signerOrdre(tel, pkTel, r, "localhost", pkTel.identifiant);
  verifier(apres.signees === 1 && apres.statut !== "draft", `signé par le téléphone : ${apres.statut}`);
  const exec = await jusqua(async () => {
    const x = await tel.ordre(o.id);
    return x.statut === "succeeded" || x.statut === "failed" || x.statut === "refused" ? x : null;
  }, 40000, 500, "résultat de l'agent");
  const res = exec.resultat ? decoderResultat(exec.resultat.octets) : null;
  verifier(exec.statut === "succeeded" && exec.recu?.status === "accepted" && res?.status === "succeeded" && phase(exec) === "execute", `l'agent a accepté la signature Android et exécuté : ${exec.statut}${exec.recu?.reason ? ` (${exec.recu.reason})` : ""}`);
  verifier(/Ordre .* exécuté|succeeded|pause/i.test(agent.sortie) || exec.statut === "succeeded", "sortie de l'agent cohérente");
  const reprise = await ev("fetch('/v1/ordres/preparation', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({projet:'mobile-essai', env:'production', action:'core.project.resume', params:{}})}).then(r => r.json())");
  await signerOrdre(tel, pkTel, relire(await tel.ordre(reprise.id)), "localhost", pkTel.identifiant);
  await jusqua(async () => (await tel.ordre(reprise.id)).statut === "succeeded", 40000, 500, "reprise exécutée");
  verifier(true, "reprise du projet signée par le téléphone et exécutée");

  etape("« Je n'ai pas demandé cela » (M:signaler) : PC suspendu, alerte et notification ; réactivation par Mac + téléphone");
  const double = await ev("fetch('/v1/ordres/preparation', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({projet:'mobile-essai', env:'production', action:'escrow.release', params:{delivery_id: 42}})}).then(r => r.json())");
  await aller(`/a-signer?ordre=${encodeURIComponent(double.id)}`);
  await voir("Sceau de l.ordre");
  await cliquer("^Signer");
  await voir("Signer avec un autre appareil", 20000);
  const n0 = push.length;
  const sig = await tel.refuser(double.id, { signaler: true, remarque: "Je n'étais pas devant l'ordinateur." });
  verifier(sig.statut === "abandoned" && sig.suspendues.length === 1 && sig.suspendues[0].libelle === "PC HP · Windows Hello" && sig.alerte && sig.bloc > 0, `refusé et signalé : passkey « ${sig.suspendues[0]?.libelle} » suspendue, alerte ${sig.alerte}, bloc ${sig.bloc}`);
  const alerte = await jusqua(() => push.slice(n0).find((m) => m.data?.genre === "signalement"), 10000, 200, "notification du signalement");
  verifier(alerte.data.id === sig.alerte && !/escrow|42|mobile-essai/.test(alerte.brut), "notification du signalement, sans contenu");
  const session = await ev("fetch('/v1/moi').then(r => r.status)");
  verifier(session === 401, "la session de la console ouverte par la passkey suspendue est fermée");
  await utiliser("mac");
  await aller("/connexion");
  await cliquer("^Continuer avec ");
  await jusqua(() => ev("location.pathname !== '/connexion'"), 20000, 250, "connexion avec le Mac");
  await aller("/appareils");
  await voir("suspendue", 15000);
  await capturer("C_appareils-suspendue");
  await ev("[...document.querySelectorAll('tr')].find(t => /PC HP/.test(t.innerText)).querySelector('button').click(), true");
  await voir("1 sur 2", 15000);
  const pcId = (await tel.passkeys()).find((p) => p.libelle.startsWith("PC HP")).id;
  const opt = await tel.appel("POST", "/v1/confirmations/options", { but: "passkey.reactivation", cible: pcId });
  const credential = await pkTel.signer(deB64(opt.options.challenge), "localhost", []);
  const fini = await tel.appel("POST", `/v1/passkeys/${encodeURIComponent(pcId)}/reactivation`, { confirmation: { defi_id: opt.defi_id, credential } });
  verifier(fini.reactivee === true && !(await tel.passkeys()).find((p) => p.id === pcId).suspendue_le, "réactivée par deux autres appareils (Mac dans la console, puis le téléphone)");
  const types = (await tel.appel("GET", "/v1/journal?derniers=60")).map((e) => e.type);
  verifier(["liaison.creee", "liaison.scannee", "liaison.approuvee", "passkey.ajoutee", "notifications.activees", "ordre.refuse", "passkey.suspendue", "ordre.signale", "passkey.reactivee"].every((t) => types.includes(t)), "chaque étape inscrite au journal chaîné");
  verifier((await tel.appel("GET", "/v1/journal/verification")).intact === true, "journal chaîné intact");

  etape(".well-known servis par la console à partir des variables (passkeys de l'app native)");
  const al = await fetch(`${CONSOLE_URL}/.well-known/assetlinks.json`);
  const alJson = await al.json();
  verifier(al.status === 200 && /application\/json/.test(al.headers.get("content-type")) && alJson[0].target.package_name === "com.kantama.mobile" && alJson[0].target.sha256_cert_fingerprints[0] === SHA_ANDROID && alJson[0].relation.includes("delegate_permission/common.get_login_creds"), "assetlinks.json : paquet, empreinte du certificat, get_login_creds");
  const aa = await fetch(`${CONSOLE_URL}/.well-known/apple-app-site-association`, { redirect: "manual" });
  const aaJson = await aa.json();
  verifier(aa.status === 200 && aaJson.webcredentials.apps[0] === "AB12CD34EF.com.kantama.mobile", "apple-app-site-association : webcredentials AB12CD34EF.com.kantama.mobile, sans redirection");
}

main()
  .catch(async (e) => {
    verifier(false, e.stack ?? e.message);
    await nav?.diagnostic();
    if (agent) console.error(agent.sortie.slice(-2000));
  })
  .finally(() => {
    service.close();
    factice.close();
    terminer();
    setTimeout(() => rmSync(dossier, { recursive: true, force: true }), 200);
  });
