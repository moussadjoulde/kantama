// Essai de l'authentification unique (lot F, docs/protocole-central-agent.md §44) DANS UN VRAI NAVIGATEUR :
// console (next start) + central (base neuve) + Chrome headless + le VRAI agent (Go), sans Docker + un FAUX
// fournisseur OIDC local (serveur/outils/faux_oidc.py : jamais un vrai fournisseur, clés générées à la volée).
// Deux contextes de navigation séparés (témoins et authentificateurs WebAuthn virtuels à part) : le propriétaire
// (PC et téléphone) et Awa, qui arrive par le fournisseur.
//
//   pnpm build && node outils/sso_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace + second appareil → formule Entreprise (administration) → agent enrôlé et approuvé par
// passkey → écran « Authentification unique » : fournisseur enregistré (secret jamais réaffiché), test réel chez le
// faux fournisseur, activation et provisionnement → Awa : « Continuer avec Acme ID » sur la connexion de l'espace,
// page du fournisseur, retour : en attente, son code ; elle crée sa passkey (en attente aussi) → le propriétaire
// compare le code et l'approuve → rôle signataire en production : ordres de confiance préparés → AVANT qu'ils soient
// signés, la signature d'Awa est REFUSÉE PAR L'AGENT (passkey inconnue de lui) → core.trust.add et core.member.set
// signés à deux appareils et exécutés → la signature d'Awa est acceptée et exécutée → SSO obligatoire : la passkey
// seule d'Awa n'ouvre plus de session, le fournisseur oui ; le propriétaire garde sa passkey.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, CONSOLE_URL, Cdp, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, PORT_CHROME, portLibre, PY, SERVEUR, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/sso_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}

const BASE = suffixer("kantama_sso");
const PORT_OIDC = Number(process.env.KANTAMA_PORT_OIDC ?? 18471);
const EMETTEUR = `http://127.0.0.1:${PORT_OIDC}`;
const CLIENT = "kantama-console";
const SECRET = `secret-${randomBytes(18).toString("hex")}`;
const dossier = mkdtempSync(join(tmpdir(), "kantama-sso-"));
const manifeste = join(dossier, "kantama.yaml");
writeFileSync(
  manifeste,
  `version: 1
project: {name: boutique, label: Boutique}
environments: [production]
services:
  - {name: api, kind: compose, compose: compose.yml}
`,
);

/** Signe l'ordre `id` DANS LA PAGE, avec l'authentificateur branché (même chemin que le tiroir, sans l'interface). */
async function signerDansPage(id) {
  const b = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const v = (x) => btoa(String.fromCharCode(...new Uint8Array(x))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const o = await (await fetch(`/v1/ordres/${encodeURIComponent(id)}`)).json();
  const c = await navigator.credentials.get({ publicKey: { challenge: b(o.defi), rpId: o.rp_id, userVerification: "required" } });
  const r = c.response;
  const credential = {
    id: c.id, rawId: v(c.rawId), type: c.type, clientExtensionResults: {},
    response: { clientDataJSON: v(r.clientDataJSON), authenticatorData: v(r.authenticatorData), signature: v(r.signature), userHandle: r.userHandle ? v(r.userHandle) : null },
  };
  const rep = await fetch(`/v1/ordres/${encodeURIComponent(id)}/approbations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential }) });
  return { statut: rep.status, corps: await rep.json() };
}

/** Un autre contexte de navigation (témoins à part) avec son propre authentificateur virtuel. */
async function ouvrirContexte(captures, nom) {
  const version = await (await fetch(`http://127.0.0.1:${PORT_CHROME}/json/version`)).json();
  const navigateur = new Cdp(version.webSocketDebuggerUrl);
  await navigateur.pret;
  const { browserContextId } = await navigateur.envoyer("Target.createBrowserContext", { disposeOnDetach: false });
  const { targetId } = await navigateur.envoyer("Target.createTarget", { url: "about:blank", browserContextId });
  const cible = await jusqua(async () => (await (await fetch(`http://127.0.0.1:${PORT_CHROME}/json/list`)).json()).find((t) => t.id === targetId), 15000, 200, `onglet ${nom}`);
  const cdp = new Cdp(cible.webSocketDebuggerUrl);
  await cdp.pret;
  await cdp.envoyer("Page.enable");
  await cdp.envoyer("Runtime.enable");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp.envoyer("WebAuthn.enable", { enableUI: false });
  await cdp.envoyer("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  let n = 0;
  const ev = (js) => cdp.eval(js);
  return {
    cdp,
    ev,
    ouvrir: async (url) => {
      await cdp.envoyer("Page.navigate", { url });
      await jusqua(() => ev("document.readyState === 'complete'"), 30000, 200, `${nom} : chargement ${url}`);
    },
    aller: async (chemin) => {
      await cdp.envoyer("Page.navigate", { url: CONSOLE_URL + chemin });
      await jusqua(() => ev("document.readyState === 'complete'"), 30000, 200, `${nom} : chargement ${chemin}`);
    },
    voir: (re, delai = 20000) => jusqua(() => ev(`new RegExp(${JSON.stringify(re)}, 'i').test(document.body.innerText)`), delai, 250, `${nom} : texte /${re}/`),
    cliquer: (re) => jusqua(() => ev(`(${AIDES}, window.__k.cliquer(${JSON.stringify(re)}))`), 15000, 250, `${nom} : bouton /${re}/`),
    remplir: (re, v) => jusqua(() => ev(`(${AIDES}, window.__k.remplir(${JSON.stringify(re)}, ${JSON.stringify(v)}))`), 15000, 250, `${nom} : champ /${re}/`),
    capturer: async (quoi) => {
      await attendre(400);
      const { data } = await cdp.envoyer("Page.captureScreenshot", { format: "png" });
      const f = join(captures, `${nom}-${String(++n).padStart(2, "0")}-${quoi}.png`);
      writeFileSync(f, Buffer.from(data, "base64"));
      console.log(`  capture : ${f}`);
    },
  };
}

const controle = async (d) => {
  const r = await fetch(`${EMETTEUR}/_controle`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(d) });
  if (!r.ok) throw new Error(`faux fournisseur : ${r.status}`);
  return r.json();
};

let nav;
let agent;
let central;
async function main() {
  if (!(await portLibre(PORT_OIDC))) throw new Error(`le port ${PORT_OIDC} est occupé : choisissez-en un autre avec KANTAMA_PORT_OIDC (18000-18999)`);
  const oidc = lancer(PY, [join(SERVEUR, "outils", "faux_oidc.py"), "--port", String(PORT_OIDC)], { cwd: SERVEUR });
  await jusqua(() => /faux fournisseur OIDC sur/.test(oidc.sortie), 15000, 200, "faux fournisseur OIDC");
  central = await demarrerServeurs(BASE, {
    envCentral: { KANTAMA_SSO_CLE: randomBytes(32).toString("base64url"), KANTAMA_SSO_HTTP_LOCAL: "true", KANTAMA_SSO_JWKS_MIN_S: "0" },
  });
  await controle({
    client: { client_id: CLIENT, secret: SECRET, redirect_uris: [`${CONSOLE_URL}/v1/sso/retour`] },
    interactif: true,
  });
  await controle({ utilisateur: { email: "dg@acme.com", nom: "Ibrahima D." } });
  await controle({ utilisateur: { email: "awa@acme.com", nom: "Awa Camara" } });

  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin, methode = "GET", corps) =>
    ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)}, headers: { 'Content-Type': 'application/json' }${corps ? `, body: ${JSON.stringify(JSON.stringify(corps))}` : ""} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);
  const signer = (page, id) => page.eval(`(${signerDansPage.toString()})(${JSON.stringify(id)})`);

  // Propriétaire : deux appareils (PC, téléphone), un seul authentificateur branché à la fois.
  const opts = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };
  const cles = { pc: [], tel: [] };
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
  /** Coche une case de l'écran (étiquette, pas un bouton) dès qu'elle est active. */
  const cocher = (cle) => jusqua(() => ev(`(() => { const c = document.querySelector('[data-case=${cle}] input'); if (!c || c.disabled) return false; if (!c.checked) c.click(); return c.checked; })()`), 15000, 250, `case ${cle}`);
  const fini = (o) => ["succeeded", "failed", "refused"].includes(o?.statut);
  const attendreOrdre = (id, quoi) => jusqua(async () => {
    const r = await api(`/v1/ordres/${id}`);
    return fini(r.corps) ? r.corps : null;
  }, 45000, 500, `issue de ${quoi}`);

  etape("Propriétaire : espace, second appareil, formule Entreprise, agent enrôlé et approuvé par passkey");
  await aller("/inscription");
  await remplir("Adresse", "acme");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "dg@acme.com");
  await remplir("Nom de cet appareil", "PC HP · Windows Hello");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await aller("/appareils");
  await cliquer("^Ajouter un appareil$");
  await voir("Ajouter un appareil de confiance");
  await remplir("Nom de l.appareil", "iPhone 15 · Face ID");
  await utiliser("tel");
  await cliquer("^Créer la passkey$");
  await voir("Les agents ne le connaissent pas encore");
  await utiliser("pc");
  await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");
  const refus = await api("/v1/sso/test", "POST");
  verifier(refus.statut === 402 && refus.corps?.detail?.ressource === "sso", "Solo : SSO refusé (402, formule Entreprise)");
  const f = spawnSync(PY, [join(SERVEUR, "outils", "formule.py"), "changer", "acme", "entreprise", "--raison", "essai du lot F"], {
    cwd: SERVEUR, encoding: "utf-8", env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8" },
  });
  if (f.status !== 0) throw new Error(f.stderr);
  await aller("/agents?ajout=1");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 20000, 250, "code d'enrôlement");
  await cliquer("^J.ai lanc");
  const etat = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etat, "--manifeste", manifeste]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir("Vérifications en direct", 30000);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver avec ma passkey");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--sondes", "0", "--mesures", "0", "--connecteurs", "0"]);
  await jusqua(() => ev("fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === 'boutique'))"), 30000, 300, "projet annoncé");
  verifier(true, "agent réel enrôlé ; il ne connaît que les passkeys du propriétaire");

  etape("Écran « Authentification unique » : fournisseur, secret chiffré, test réel, activation");
  await aller("/authentification-unique");
  await voir("Fournisseur OpenID Connect");
  verifier(await ev(`document.querySelector('[data-redirect-uri]')?.getAttribute('data-redirect-uri') === ${JSON.stringify(`${CONSOLE_URL}/v1/sso/retour`)}`),
    "adresse de retour à déclarer chez le fournisseur affichée (hôte de la console)");
  await remplir("Nom affiché", "Acme ID");
  await remplir("Émetteur", EMETTEUR);
  await remplir("Identifiant client", CLIENT);
  await remplir("Secret client", SECRET);
  await remplir("Domaines e-mail", "acme.com");
  await capturer("sso-formulaire");
  await cliquer("^Enregistrer avec ma passkey$");
  await voir("Fournisseur enregistré");
  const vue = await api("/v1/sso");
  verifier(vue.corps.fournisseur.secret_defini === true && !JSON.stringify(vue.corps).includes(SECRET), "secret client enregistré (chiffré), jamais renvoyé par le central");
  verifier(await ev(`document.getElementById('so-secret').value === ''`), "le champ du secret est vide après l'enregistrement (rien n'est relu)");
  verifier(await ev("!!document.querySelector('[data-case=actif] input:disabled')"), "activation impossible avant un test réussi");
  await capturer("sso-enregistre");
  await controle({ identite: "dg@acme.com" });
  await cliquer("^Tester la connexion$");
  await jusqua(() => ev(`location.origin === ${JSON.stringify(EMETTEUR)}`), 20000, 250, "page du faux fournisseur");
  await voir("Fournisseur d.identité FACTICE");
  await capturer("fournisseur-test");
  await cliquer("Se connecter en tant que");
  await jusqua(() => ev("location.pathname === '/authentification-unique'"), 30000, 250, "retour du test");
  await voir("Test réussi");
  verifier(/dg@acme\.com/.test(await ev("document.body.innerText")), "test réussi : identité reçue affichée, aucune session ouverte par le test");
  await capturer("sso-teste");
  await cocher("actif");
  await cocher("provisionnement");
  await jusqua(() => ev("document.querySelector('[data-enregistrer-acces]') && !document.querySelector('[data-enregistrer-acces]').disabled"), 10000, 200, "bouton des accès");
  await ev("document.querySelector('[data-enregistrer-acces]').click(), true");
  await voir("Accès enregistrés");
  verifier(await ev("document.querySelector('[data-etat-sso]')?.getAttribute('data-etat-sso') === 'actif'"), "SSO actif, provisionnement juste à temps");
  await capturer("sso-actif");

  etape("Awa : « Continuer avec Acme ID », provisionnement en attente, sa passkey (en attente elle aussi)");
  const awa = await ouvrirContexte(CAPTURES, "awa");
  await awa.aller("/connexion");
  await awa.remplir("Adresse de l.espace", "acme");
  await jusqua(() => awa.ev("!!document.querySelector('[data-sso]')"), 15000, 250, "bouton du fournisseur");
  await awa.capturer("connexion-sso");
  await controle({ identite: "awa@acme.com" });
  await awa.cliquer("^Continuer avec Acme ID$");
  await jusqua(() => awa.ev(`location.origin === ${JSON.stringify(EMETTEUR)}`), 20000, 250, "Awa chez le fournisseur");
  await awa.capturer("fournisseur");
  await awa.cliquer("Se connecter en tant que");
  await jusqua(() => awa.ev(`location.origin === ${JSON.stringify(CONSOLE_URL)} && !!document.querySelector('[data-attente-approbation]')`), 30000, 250, "Awa en attente");
  const codeAwa = await awa.ev("document.querySelector('[data-code-approbation]').innerText.trim()");
  verifier(/^\d{6}$/.test(codeAwa), `Awa est entrée, EN ATTENTE d'approbation (code ${codeAwa}) ; rien d'autre ne lui est lisible`);
  const ferme = await awa.ev("fetch('/v1/projets').then(r => r.status)");
  verifier(ferme === 403, "avant l'approbation, les projets lui sont fermés (403)");
  await awa.cliquer("Créer la passkey de cet appareil");
  await jusqua(() => awa.ev("fetch('/v1/moi').then(r => r.json()).then(m => m.passkeys.en_attente === 1)"), 15000, 250, "passkey d'Awa en attente");
  verifier(true, "Awa a créé sa passkey depuis sa session SSO : en attente (ne signe rien, n'ouvre rien)");
  await awa.capturer("attente");

  etape("Le propriétaire compare le code et approuve Awa (et son appareil) avec sa passkey");
  await aller("/membres");
  await voir("Awa Camara");
  const codeVu = await jusqua(() => ev("document.querySelector('[data-approbation=\"Awa Camara\"] [data-code]')?.innerText.trim()"), 15000, 250, "code chez le gestionnaire");
  verifier(codeVu === codeAwa, `même code des deux côtés (${codeVu})`);
  await capturer("membres-attente");
  await cliquer("^Approuver avec ma passkey$");
  await jusqua(() => awa.ev("fetch('/v1/moi').then(r => r.json()).then(m => m.etat === 'actif' && m.passkeys.approuvees === 1)"), 20000, 300, "Awa approuvée");
  verifier(true, "Awa approuvée : son appareil aussi (le code comparé le couvre), rôle lecteur partout");
  const awaId = (await awa.ev("fetch('/v1/moi').then(r => r.json())")).id;
  const roles = await api(`/v1/membres/${awaId}/roles`, "PUT", { roles: { production: "signataire" } });
  const confiance = (roles.corps?.ordres ?? []).map((o) => o.id);
  verifier(roles.statut === 200 && roles.corps.ordres.map((o) => o.action).sort().join() === "core.member.set,core.trust.add",
    "signataire en production : core.trust.add (passkey d'Awa) et core.member.set préparés pour l'agent, à signer");

  etape("Avant la signature de la confiance : la signature d'Awa est REFUSÉE PAR L'AGENT");
  await awa.aller("/");
  await jusqua(() => awa.ev("!!document.querySelector('.gx-m')"), 20000, 250, "console d'Awa");
  const p1 = await awa.ev("fetch('/v1/ordres/preparation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projet: 'boutique', env: 'production', action: 'core.project.pause', params: {} }) }).then(r => r.json())");
  const s1 = await signer(awa.cdp, p1.id);
  verifier(s1.statut === 200, "le central relaie (Awa est signataire en production, passkey approuvée au central)");
  const o1 = await attendreOrdre(p1.id, "la pause signée par Awa");
  verifier(o1.statut === "refused", `l'agent refuse : ${o1.recu?.reason ?? o1.statut} (sa passkey n'est pas dans SA liste de confiance)`);

  etape("core.trust.add et core.member.set signés à deux appareils du propriétaire, exécutés par l'agent");
  for (const id of confiance) {
    await utiliser("pc");
    const a = await signer(cdp, id);
    await utiliser("tel");
    const b = await signer(cdp, id);
    await utiliser("pc");
    if (a.statut !== 200 || b.statut !== 200) throw new Error(`signature de ${id} : ${a.statut} / ${b.statut}`);
  }
  const fins = await jusqua(async () => {
    const l = await Promise.all(confiance.map((id) => api(`/v1/ordres/${id}`).then((r) => r.corps)));
    return l.every(fini) ? l : null;
  }, 45000, 500, "exécution de la confiance");
  verifier(fins.every((o) => o.statut === "succeeded"), `confiance : ${fins.map((o) => `${o.action} ${o.statut}`).join(", ")}`);

  etape("Awa signe avec sa passkey : accepté et exécuté par l'agent");
  const p2 = await awa.ev("fetch('/v1/ordres/preparation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projet: 'boutique', env: 'production', action: 'core.project.pause', params: {} }) }).then(r => r.json())");
  await awa.aller(`/a-signer?ordre=${encodeURIComponent(p2.id)}`);
  await awa.voir("Sceau de l.ordre");
  await awa.capturer("signer");
  await awa.cliquer("^Signer");
  const o2 = await attendreOrdre(p2.id, "la pause signée par Awa");
  verifier(o2.statut === "succeeded", `core.project.pause signé par Awa (entrée par SSO, passkey approuvée et connue de l'agent) : ${o2.statut}`);
  const p3 = (await api("/v1/ordres/preparation", "POST", { projet: "boutique", env: "production", action: "core.project.resume", params: {} })).corps;
  await signer(cdp, p3.id);
  await attendreOrdre(p3.id, "la reprise");

  etape("SSO obligatoire : la passkey seule d'Awa n'ouvre plus de session ; le fournisseur, oui");
  await aller("/authentification-unique");
  await cocher("obligatoire");
  await jusqua(() => ev("document.querySelector('[data-enregistrer-acces]') && !document.querySelector('[data-enregistrer-acces]').disabled"), 10000, 200, "bouton des accès");
  await ev("document.querySelector('[data-enregistrer-acces]').click(), true");
  await voir("Accès enregistrés");
  await capturer("sso-obligatoire");
  await awa.ev("fetch('/v1/session', { method: 'DELETE' }).then(r => r.status)");
  await awa.aller("/connexion");
  await awa.remplir("Adresse de l.espace", "acme");
  await awa.voir("les membres entrent par Acme ID");
  await awa.cliquer("^Continuer avec Windows Hello|^Continuer avec une passkey|^Continuer avec Touch ID");
  await awa.voir("Connexion par Acme ID obligatoire");
  verifier(true, "connexion par passkey seule refusée à un membre (SSO obligatoire)");
  await awa.capturer("passkey-refusee");
  await awa.cliquer("^Continuer avec Acme ID$");
  await jusqua(() => awa.ev(`location.origin === ${JSON.stringify(EMETTEUR)}`), 20000, 250, "Awa chez le fournisseur");
  await awa.cliquer("Se connecter en tant que");
  await jusqua(() => awa.ev(`location.origin === ${JSON.stringify(CONSOLE_URL)} && location.pathname === '/' && !!document.querySelector('.gx-m')`), 30000, 250, "Awa revenue");
  const moi = await awa.ev("fetch('/v1/moi').then(r => r.json())");
  verifier(moi.connexion === "sso" && moi.sso?.obligatoire === true, "Awa entre par le fournisseur ; sa passkey sert ensuite à signer");
  await awa.capturer("console");
  // Suspendue chez le fournisseur : la reconnexion suivante est refusée.
  await controle({ suspendre: "awa@acme.com" });
  await awa.ev("fetch('/v1/session', { method: 'DELETE' }).then(r => r.status)");
  await awa.ouvrir(`${CONSOLE_URL}/v1/sso/debut?espace=acme`);
  await jusqua(() => awa.ev("!!document.querySelector('[data-sso-retour=\"refus\"]')"), 20000, 250, "refus après suspension");
  verifier(/suspendu/.test(await awa.ev("document.body.innerText")), "compte suspendu chez le fournisseur : reconnexion refusée");
  await awa.capturer("suspendue");
  // Le propriétaire garde sa passkey : un fournisseur en panne ne verrouille pas l'espace.
  await ev("fetch('/v1/session', { method: 'DELETE' }).then(r => r.status)");
  await aller("/connexion");
  await remplir("Adresse de l.espace", "acme");
  await cliquer("^Continuer avec Windows Hello|^Continuer avec une passkey|^Continuer avec Touch ID");
  await jusqua(() => ev("location.pathname === '/'"), 20000, 250, "propriétaire connecté par passkey");
  verifier(true, "le propriétaire se connecte toujours avec sa passkey (SSO obligatoire)");
  verifier(nav.erreursConsole.filter((e) => !/Failed to load resource|ERR_|CORS|Access-Control|403|401/.test(e)).length === 0, "aucune erreur dans la console du navigateur");
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    await nav?.diagnostic();
    if (agent) console.error(agent.sortie.slice(-2000));
  })
  .finally(() => terminer());
