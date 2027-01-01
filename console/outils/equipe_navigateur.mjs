// Essai de l'équipe (lot B) DANS UN VRAI NAVIGATEUR, à deux membres :
//   console (next start) + central (base neuve) + Chrome headless + le vrai agent (Go), sans Docker.
//   Trois contextes de navigation séparés (cookies et authentificateurs WebAuthn virtuels à part) :
//   le propriétaire (deux appareils : PC et téléphone), Awa (signataire), Bob (préparateur en production).
//
//   pnpm build && node outils/equipe_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace → second appareil → enrôlement de l'agent (approuvé par passkey) → essai Équipe → invitation
// d'Awa par lien (code à usage unique) → Awa crée SA passkey, attend, lit son code → le propriétaire compare et
// approuve avec sa passkey → ordres de l'agent (core.trust.add avec membre, core.member.set) signés à deux appareils
// et EXÉCUTÉS par l'agent → Bob invité, rôles réglés dans la grille (préparateur en production) → Bob prépare une
// action « signers: 2 » en production mais ne peut pas la signer (tiroir et central) → le propriétaire signe
// (1 sur 2, « en attente de Awa ») → Awa la voit dans SON À signer et signe → l'agent l'accepte (deux membres
// distincts, reçu signé) → noms des signataires dans l'Activité → retrait de Bob (deux passkeys restantes) : core.member.remove exécuté par
// l'agent, Bob déconnecté. Tout ce qui a été lancé est arrêté à la fin.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, CONSOLE_URL, Cdp, PORT_CHROME, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/equipe_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}

const dossier = mkdtempSync(join(tmpdir(), "kantama-equipe-"));
const manifeste = join(dossier, "kantama.yaml");
writeFileSync(
  manifeste,
  `version: 1
project: {name: boutique, label: Boutique}
environments: [preproduction, production]
services:
  - {name: api, kind: compose, compose: compose.yml}
actions:
  - id: payments.reconcile
    label: Rapprocher un paiement
    level: single
    signers: {production: 2}
    params: [{name: reference, label: Référence, type: string, required: true, pattern: "PAY-[0-9]{6}"}]
    run: {service: api, command: [python, -m, app.ops.paiements, reconcile, "{reference}"]}
`,
);

/** Signe l'ordre `id` DANS LA PAGE, avec l'authentificateur branché : défi relu au central, assertion WebAuthn,
 *  approbation. Même chemin que le tiroir (navigator.credentials.get), sans l'interface. */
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

/** Un autre contexte de navigation (cookies à part) avec son propre authentificateur virtuel. */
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
  return {
    cdp,
    navigateur,
    ev: (js) => cdp.eval(js),
    aller: async (chemin) => {
      await cdp.envoyer("Page.navigate", { url: CONSOLE_URL + chemin });
      await jusqua(() => cdp.eval("document.readyState === 'complete'"), 30000, 200, `${nom} : chargement ${chemin}`);
    },
    voir: (re, delai = 20000) => jusqua(() => cdp.eval(`new RegExp(${JSON.stringify(re)}, 'i').test(document.body.innerText)`), delai, 250, `${nom} : texte /${re}/`),
    cliquer: (re) => jusqua(() => cdp.eval(`(${AIDES}, window.__k.cliquer(${JSON.stringify(re)}))`), 15000, 250, `${nom} : bouton /${re}/`),
    remplir: (re, v) => jusqua(() => cdp.eval(`(${AIDES}, window.__k.remplir(${JSON.stringify(re)}, ${JSON.stringify(v)}))`), 15000, 250, `${nom} : champ /${re}/`),
    capturer: async (quoi) => {
      await attendre(400);
      const { data } = await cdp.envoyer("Page.captureScreenshot", { format: "png" });
      const f = join(captures, `${nom}-${String(++n).padStart(2, "0")}-${quoi}.png`);
      writeFileSync(f, Buffer.from(data, "base64"));
      console.log(`  capture : ${f}`);
    },
  };
}

let nav;
let agent;
async function main() {
  const central = await demarrerServeurs(suffixer("kantama_equipe"));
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
  /** Ordres de confiance préparés pour l'agent : deux appareils du propriétaire, puis exécution par l'agent. */
  async function signerConfiance(ids, quoi) {
    for (const id of ids) {
      await utiliser("pc");
      const a = await signer(cdp, id);
      await utiliser("tel");
      const b = await signer(cdp, id);
      await utiliser("pc");
      if (a.statut !== 200 || b.statut !== 200) throw new Error(`signature de ${id} : ${a.statut} ${JSON.stringify(a.corps)} / ${b.statut} ${JSON.stringify(b.corps)}`);
    }
    const fin = await jusqua(async () => {
      const l = await Promise.all(ids.map((id) => api(`/v1/ordres/${id}`).then((r) => r.corps)));
      return l.every((o) => ["succeeded", "failed", "refused"].includes(o.statut)) ? l : null;
    }, 45000, 500, `exécution de ${quoi}`);
    verifier(fin.every((o) => o.statut === "succeeded"), `${quoi} : ${fin.map((o) => `${o.action} ${o.statut}`).join(", ")} (résultats signés par l'agent)`);
    return fin;
  }

  etape("Propriétaire : espace, second appareil, enrôlement de l'agent approuvé par passkey");
  await aller("/inscription");
  await remplir("Adresse", "equipe");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "equipe@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await aller("/appareils");
  await cliquer("^Ajouter un appareil$");
  await voir("Ajouter un appareil de confiance");
  await remplir("Nom de l.appareil", "iPhone · Face ID");
  await utiliser("tel");
  await cliquer("^Créer la passkey$");
  await voir("Les agents ne le connaissent pas encore");
  await utiliser("pc");
  await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");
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
  const decl = (await api("/v1/projets/boutique")).corps.actions.find((a) => a.id === "payments.reconcile");
  verifier(decl?.signers?.production === 2 && (await api("/v1/projets/boutique")).corps.actions.some((a) => a.id === "core.member.set"),
    "l'agent annonce signers {production: 2} et sait gérer les membres (core.member.set)");

  etape("Solo : une seule personne ; essai Équipe");
  await aller("/membres");
  await voir("Inviter : voir la formule");
  verifier(!(await ev("!!document.querySelector('[data-inviter]')")), "en Solo, pas d'invitation : le bouton mène à la formule");
  const solo = await api("/v1/membres/invitations", "POST", {});
  verifier(solo.statut === 402 && solo.corps.detail.ressource === "membres", "le central refuse l'invitation (402, limite de la formule)");
  await aller("/formule");
  await cliquer("Essayer Équipe");
  await cliquer("^Commencer l.essai$");
  await voir("Formule Équipe");

  /** Invite depuis l'écran Membres ; renvoie le lien montré une seule fois. */
  async function inviter(nom, roles) {
    await aller("/membres");
    await cliquer("^Inviter un membre$");
    await voir("Pour qui");
    await remplir("Pour qui", nom);
    for (const [env, role] of Object.entries(roles)) {
      await ev(`(() => { const s = document.querySelector('[data-role-invite="${env}"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '${role}'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    }
    await capturer(`invitation-${nom}`);
    await cliquer("^Créer l.invitation$");
    const lien = await jusqua(() => ev("document.querySelector('[data-lien-invitation]')?.innerText"), 15000, 250, "lien d'invitation");
    await capturer(`invitation-${nom}-code`);
    await cliquer("^C.est noté$");
    return lien;
  }
  /** La personne invitée ouvre le lien dans SON navigateur, crée sa passkey, puis lit son code d'approbation. */
  async function rejoindre(page, lien, nom) {
    await page.aller(new URL(lien).pathname + new URL(lien).search);
    await page.voir("vous invite");
    await page.remplir("Votre nom", nom);
    await page.remplir("E-mail", `${nom.toLowerCase()}@exemple.com`);
    await page.remplir("Nom de cet appareil", `PC de ${nom}`);
    await page.capturer("invitation");
    await page.cliquer("Créer ma passkey et rejoindre");
    const code = await jusqua(() => page.ev("document.querySelector('[data-code-approbation]')?.innerText"), 20000, 250, `${nom} : code d'approbation`);
    await page.capturer("attente");
    return code.trim();
  }
  /** Le propriétaire compare le code et approuve avec sa passkey ; renvoie les ordres préparés pour l'agent. */
  async function approuver(nom, codeLu) {
    await aller("/membres");
    const vu = await jusqua(() => ev(`document.querySelector('[data-approbation="${nom}"] [data-code]')?.innerText`), 20000, 250, `code de ${nom}`);
    verifier(vu === codeLu, `${nom} : le même code des deux côtés (${vu})`);
    await capturer(`approbation-${nom}`);
    await ev(`document.querySelector('[data-approbation="${nom}"] [data-approuver]').click(), true`);
    await jusqua(() => ev("!!document.querySelector('[data-prepares]')"), 20000, 250, `approbation de ${nom}`);
  }

  etape("Awa : invitée par lien, sa propre passkey, accès fermé jusqu'à l'approbation au code");
  const lienAwa = await inviter("Awa", { preproduction: "signataire", production: "signataire" });
  verifier(/\/invitation\?code=[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(lienAwa), "lien d'invitation de la console, code à usage unique");
  const awa = await ouvrirContexte(CAPTURES, "awa");
  const codeAwa = await rejoindre(awa, lienAwa, "Awa");
  verifier(/^\d{6}$/.test(codeAwa) && (await awa.ev("fetch('/v1/projets').then(r => r.status)")) === 403, "Awa attend : code à 6 chiffres, rien d'autre de lisible (403)");
  verifier((await awa.ev(`fetch('/v1/invitations/consulter', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: ${JSON.stringify(new URL(lienAwa).searchParams.get("code"))} }) }).then(r => r.status)`)) === 409,
    "le code d'invitation ne sert plus (usage unique)");
  await approuver("Awa", codeAwa);
  const avant = (await api("/v1/ordres?statut=draft")).corps.filter((o) => o.action.startsWith("core."));
  verifier(avant.map((o) => o.action).sort().join(",") === "core.member.set,core.trust.add", "ordres préparés pour l'agent : core.trust.add (passkey d'Awa) et core.member.set");
  await capturer("membres-ordres-prepares");
  await awa.voir("Vue d'ensemble|Bonjour", 20000);
  verifier(true, "Awa approuvée : sa console s'ouvre d'elle-même");
  await signerConfiance(avant.map((o) => o.id), "Awa chez l'agent");

  etape("Bob : invité lecteur, puis préparateur en production et signataire en préproduction (grille)");
  const lienBob = await inviter("Bob", {});
  const bob = await ouvrirContexte(CAPTURES, "bob");
  const codeBob = await rejoindre(bob, lienBob, "Bob");
  await approuver("Bob", codeBob);
  await aller("/membres");
  await jusqua(() => ev("!!document.querySelector('[data-role=\"Bob:preproduction\"]')"), 15000, 250, "grille");
  const regler = async (cle, role) => {
    const [nom, env] = cle.split(":");
    await jusqua(() => ev(`!!document.querySelector('[data-role="${cle}"]') && !document.querySelector('[data-role="${cle}"]').disabled`), 15000, 250, `grille ${cle}`);
    await ev(`(() => { const s = document.querySelector('[data-role="${cle}"]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, '${role}'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    // Le rôle est posé quand le central le rend (la grille relit ensuite).
    await jusqua(async () => (await api("/v1/membres")).corps.membres.find((m) => m.nom === nom)?.roles[env] === role, 15000, 250, `rôle ${cle} posé`);
    await jusqua(() => ev(`document.querySelector('[data-role="${cle}"]')?.value === '${role}' && !document.querySelector('[data-role="${cle}"]').disabled`), 15000, 250, `grille ${cle} relue`);
  };
  await regler("Bob:production", "preparateur");
  await regler("Bob:preproduction", "signataire");
  await capturer("membres-grille");
  const ordresBob = (await api("/v1/ordres?statut=draft")).corps.filter((o) => o.action.startsWith("core."));
  const set = ordresBob.find((o) => o.action === "core.member.set");
  verifier(ordresBob.length === 2 && set && /"sign":"preproduction"/.test(Buffer.from(set.octets, "base64url").toString()), "Bob signe en préproduction seulement, chez l'agent aussi (core.member.set)");
  await signerConfiance(ordresBob.map((o) => o.id), "Bob chez l'agent");
  await jusqua(async () => (await api("/v1/membres")).corps.membres.filter((m) => m.agents.length).every((m) => m.agents.every((a) => a.a_jour)), 30000, 500, "inventaire de l'agent");
  await aller("/membres");
  await jusqua(() => ev("[...document.querySelectorAll('[data-agent-membre]')].length === 2 && [...document.querySelectorAll('[data-agent-membre]')].every(x => x.dataset.agentMembre === 'a-jour')"), 30000, 500, "agents à jour");
  verifier(true, "l'inventaire de l'agent annonce Awa et Bob avec leurs environnements : à jour");
  await capturer("membres");

  etape("Action « signers: 2 » en production : Bob prépare mais ne signe pas ; deux membres distincts signent");
  const prep = await bob.ev(`fetch('/v1/ordres/preparation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projet: 'boutique', env: 'production', action: 'payments.reconcile', params: { reference: 'PAY-000042' } }) }).then(async r => ({ statut: r.status, corps: await r.json() }))`);
  verifier(prep.statut === 201 && prep.corps.membres_requis === 2 && prep.corps.attend_ma_signature === false, "Bob (préparateur) prépare l'ordre : 2 membres distincts requis, il n'est pas attendu");
  const oid = prep.corps.id;
  await bob.aller(`/a-signer?ordre=${encodeURIComponent(oid)}`);
  await bob.voir("Votre rôle ne permet pas de signer cet ordre");
  verifier(await bob.ev("!!document.querySelector('[data-bloque]') && document.querySelector('[data-bloque]').disabled"), "tiroir de Bob : signature impossible, « Votre rôle ne permet pas de signer cet ordre »");
  await bob.capturer("tiroir-preparateur");
  const refus = await signer(bob.cdp, oid);
  verifier(refus.statut === 403 && /préparateur/.test(refus.corps.detail), `le central refuse aussi la signature de Bob (403 : ${refus.corps.detail})`);
  await bob.ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");
  await bob.aller("/a-signer");
  await bob.voir("En attente d.un autre membre");
  verifier(await bob.ev("/Ibrahima D\\. ou Awa/.test(document.querySelector('[data-autres-membres]')?.innerText ?? '')"), "À signer de Bob : rien à signer, l'ordre attend « Ibrahima D. ou Awa »");
  await bob.capturer("a-signer");

  await aller("/a-signer");
  await voir("Rapprocher un paiement");
  await capturer("a-signer-proprietaire");
  await aller(`/a-signer?ordre=${encodeURIComponent(oid)}`);
  await voir("Sceau de l.ordre");
  await cliquer("^Signer");
  await voir("En attente d.un autre membre", 20000);
  verifier(/Awa/.test(await ev("document.querySelector('[data-attente-membres]')?.innerText ?? ''")), "propriétaire : 1 membre sur 2, « en attente de » Awa ; son second appareil ne compterait pas");
  await capturer("tiroir-1-sur-2");
  await utiliser("tel");
  const deuxieme = await signer(cdp, oid);
  await utiliser("pc");
  verifier(deuxieme.statut === 409, "le téléphone du même membre est refusé : il faut un autre membre (409)");
  await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");

  await awa.aller("/a-signer");
  await awa.voir("Rapprocher un paiement");
  verifier(await awa.ev("!document.querySelector('[data-autres-membres]')"), "À signer d'Awa : l'ordre attend SA signature");
  await awa.capturer("a-signer");
  await awa.aller(`/a-signer?ordre=${encodeURIComponent(oid)}`);
  await awa.voir("Sceau de l.ordre");
  await awa.cliquer("^Signer");
  const final = await jusqua(async () => {
    const o = (await api(`/v1/ordres/${oid}`)).corps;
    return o.recu ? o : null;
  }, 30000, 500, "reçu de l'agent");
  verifier(final.recu.status === "accepted" && final.signataires.map((s) => s.nom).join(",") === "Ibrahima D.,Awa",
    `l'agent accepte l'ordre signé par deux membres distincts (reçu signé : ${final.recu.status}${final.recu.reason ? ` · ${final.recu.reason}` : ""})`);
  await awa.capturer("tiroir-signe");

  etape("Activité : le nom de chaque signataire");
  await aller("/activite");
  await voir("Awa · PC de Awa", 20000);
  verifier(/Ibrahima D\. · PC HP/.test(await ev("document.body.innerText")), "Activité : « Ibrahima D. · PC HP » puis « Awa · PC de Awa »");
  await capturer("activite");

  etape("Retrait de Bob : immédiat au central, core.member.remove exécuté par l'agent");
  await aller("/membres");
  await jusqua(() => ev("!!document.querySelector('[data-retirer=\"Bob\"]')"), 15000, 250, "bouton Retirer de Bob");
  await ev("document.querySelector('[data-retirer=\"Bob\"]').click(), true");
  await voir("Retirer Bob");
  await capturer("retrait");
  await ev("document.querySelector('[data-confirmer-retrait]').click(), true");
  await jusqua(() => ev("!!document.querySelector('[data-prepares]') && /retiré/.test(document.querySelector('[data-prepares]').innerText)"), 20000, 250, "retrait");
  const retrait = (await api("/v1/ordres?statut=draft")).corps.filter((o) => o.action === "core.member.remove");
  verifier(retrait.length === 1, "un ordre core.member.remove préparé pour l'agent");
  verifier((await bob.ev("fetch('/v1/projets').then(r => r.status)")) === 401, "Bob n'a plus de session au central (401)");
  // D75 (révisée le 2026-11-17) : deux passkeys de gouvernance restent (PC et téléphone du propriétaire ; Awa signe
  // partout) : l'agent exige deux signatures, le central les fait réunir.
  verifier(retrait[0].requises === 2, `retrait d'un membre : deux passkeys restantes exigées (${retrait[0].requises})`);
  const r1 = await signer(cdp, retrait[0].id);
  verifier(r1.statut === 200 && r1.corps.statut === "draft", "une seule passkey ne suffit plus : l'ordre attend une seconde signature");
  await utiliser("tel");
  const r2 = await signer(cdp, retrait[0].id);
  await utiliser("pc");
  verifier(r2.statut === 200, "le téléphone du propriétaire signe à son tour : le retrait part");
  const fin = await jusqua(async () => {
    const o = (await api(`/v1/ordres/${retrait[0].id}`)).corps;
    return o.statut === "succeeded" || o.statut === "failed" ? o : null;
  }, 30000, 500, "exécution du retrait");
  verifier(fin.statut === "succeeded", "core.member.remove exécuté par l'agent (résultat signé)");
  const deroule = (await api(`/v1/ordres/${retrait[0].id}/execution`)).corps.map((l) => l.texte).join(" | ");
  verifier(/membre retiré avec 1 passkey/.test(deroule), `l'agent oublie Bob et sa passkey (déroulé : ${deroule})`);
  await aller("/membres");
  await jusqua(() => ev("!document.querySelector('[data-membre=\"Bob\"]')"), 10000, 250, "Bob absent");
  await capturer("membres-apres-retrait");
  const erreurs = nav.erreursConsole.filter((e) => !/Failed to load resource|40[139]/.test(e));
  verifier(erreurs.length === 0, `aucune erreur dans la console du navigateur${erreurs.length ? ` : ${erreurs.slice(-3).join(" | ")}` : ""}`);
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    await nav?.diagnostic();
    if (agent) console.error(agent.sortie.slice(-2000));
  })
  .finally(() => {
    terminer();
    try {
      rmSync(dossier, { recursive: true, force: true });
    } catch {
      /* déjà retiré */
    }
  });
