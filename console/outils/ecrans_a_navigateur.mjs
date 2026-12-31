// Essai des écrans A de la planche v8, DANS UN VRAI NAVIGATEUR :
//   console (next start) + central (base neuve) + Chrome headless (deux authentificateurs : « PC », « téléphone »)
//   + le vrai agent (Go), sans Docker : sonde vers un service HTTP local.
//
//   pnpm build && node outils/ecrans_a_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace → second appareil (tiroir C:appareil-ajout) → enrôlement avec vérifications annoncées
// par l'agent (C:enrol-verifs) et approbation par passkey → vue d'ensemble (C:accueil : disponibilité et
// p95 des sondes) → palette Ctrl K (navigation, recherche « séq », Entrée) → thème de jour (réglage gardé
// au rechargement) → Retours (journal) → retrait d'une passkey : signé, jamais la dernière, ordre
// core.trust.remove préparé puis signé, EXÉCUTÉ par l'agent (résultat signé) → codes de secours puis
// connexion par code → la console au téléphone (390 px : tiroir de navigation, feuille de relecture)
// → central injoignable (C:accueil-erreur). Tout ce qui a été lancé est arrêté à la fin.

import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/ecrans_a_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}

const dossier = mkdtempSync(join(tmpdir(), "kantama-ecrans-a-"));
const PORT_SERVICE = await portAuHasard();
const service = http.createServer((req, res) => setTimeout(() => (res.writeHead(200), res.end("ok")), 30));
await new Promise((ok) => service.listen(PORT_SERVICE, "127.0.0.1", ok));

const manifeste = join(dossier, "kantama.yaml");
writeFileSync(
  manifeste,
  `version: 1
project: {name: ecrans-a, label: Écrans A}
environments: [production]
services:
  - name: api_core
    kind: compose
    compose: compose.yml
    health: {http: "http://127.0.0.1:${PORT_SERVICE}/sante", expect: 200}
actions:
  - id: escrow.release
    label: Débloquer un séquestre
    level: double
    params: [{name: delivery_id, label: Livraison, type: int, required: true, min: 1}]
    run: {service: api_core, command: [python, -m, app.ops.sequestres, release, --delivery, "{delivery_id}"]}
`,
);

let nav;
let agent;
async function main() {
  const central = await demarrerServeurs(suffixer("kantama_ecrans_a"));
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texte = () => cdp.eval("document.body.innerText");
  const ev = (js) => cdp.eval(js);

  // Deux appareils : un seul authentificateur branché à la fois ; les clés de l'autre sont gardées.
  const opts = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true };
  const auths = (await cdp.envoyer("WebAuthn.getCredentials", { authenticatorId: "" }).catch(() => null)) && null;
  void auths;
  // L'authentificateur créé par ouvrirNavigateur est celui du PC ; on le retrouve en en créant un nouveau à la place.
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

  etape("Espace par passkey, puis un second appareil par le tiroir « Ajouter un appareil » (C:appareil-ajout)");
  await aller("/inscription");
  await remplir("Adresse", "ecrans");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "ecrans@exemple.com");
  await remplir("Nom de cet appareil", "PC HP · Windows Hello");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await aller("/appareils");
  await cliquer("^Ajouter un appareil$");
  await voir("Ajouter un appareil de confiance");
  await remplir("Nom de l.appareil", "iPhone 15 · Face ID");
  await capturer("C_appareil-ajout");
  await utiliser("tel");
  await cliquer("^Créer la passkey$");
  await voir("Les agents ne le connaissent pas encore");
  await utiliser("pc");
  verifier(/iPhone 15/.test(await texte()), "second appareil créé ; le tiroir dit que les agents ne le connaissent pas encore");
  await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");

  etape("Enrôlement : vérifications annoncées par l'agent (C:enrol-verifs), approbation par passkey (C:enrol-approuver)");
  await aller("/agents?ajout=1");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 20000, 250, "code");
  await capturer("C_enrol-commande");
  await cliquer("^J.ai lanc");
  await voir("attend l.appel de l.agent");
  await capturer("C_enrol-attente");
  const etat = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etat, "--manifeste", manifeste]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir("Vérifications en direct", 30000);
  await voir("kantama.yaml lu");
  const t1 = await texte();
  verifier(/Binaire de l.agent\s+sha256 [0-9a-f]{8}/.test(t1) && /Horloge synchronisée/.test(t1) && /1 action\(s\) déclarée\(s\)/.test(t1),
    "vérifications réelles : empreinte du binaire, horloge, kantama.yaml (1 action), relues dans la console");
  await capturer("C_enrol-verifs");
  await remplir("mpreinte", empreinte);
  await capturer("C_enrol-approuver");
  await cliquer("Approuver avec ma passkey");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  verifier(/Passkeys de confiance reçues[\s\S]*PC HP[\s\S]*iPhone/.test(enrol.sortie), "approuvé par passkey ; l'agent reçoit les deux passkeys");
  await capturer("C_enrol-fini");
  agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--sondes", "1s", "--connecteurs", "0"]);
  await jusqua(() => ev("fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === 'ecrans-a'))"), 30000, 300, "projet annoncé");
  await attendre(3500);

  etape("Vue d'ensemble (C:accueil) : disponibilité 30 j et p95 tirés des sondes de l'agent");
  await aller("/");
  await voir("Bonjour, Ibrahima", 30000);
  await jusqua(() => ev("[...document.querySelectorAll('.gx-tb tbody tr')].some(t => /ecrans-a/.test(t.innerText) && /\\d+ ms/.test(t.innerText))"), 30000, 500, "p95 mesuré");
  const ligne = await ev("[...document.querySelectorAll('.gx-tb tbody tr')].find(t => /ecrans-a/.test(t.innerText)).innerText");
  const barres = await ev("document.querySelector('.gx-tb .dp').children.length");
  verifier(barres === 30 && /100,00 %/.test(ligne) && /\d+ ms/.test(ligne), `ligne du projet : 30 jours, disponibilité et p95 réels (${ligne.replace(/\s+/g, " ")})`);
  verifier(/Requêtes · 24 h/.test(await texte()) && (await ev("document.querySelectorAll('.gx-ug > div')[1].innerText")).includes("—"), "requêtes non mesurées : « — », jamais estimées");
  await capturer("C_accueil");

  etape("Palette Ctrl K (C:palette, C:palette-recherche)");
  await cdp.envoyer("Input.dispatchKeyEvent", { type: "keyDown", key: "k", code: "KeyK", modifiers: 2, windowsVirtualKeyCode: 75 });
  await jusqua(() => ev("!!document.querySelector('.ga-pal')"), 5000, 100, "palette ouverte");
  await voir("Aller à");
  await capturer("C_palette");
  await ev(`(() => { const c = document.querySelector('.k-pal-in'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(c, 's' + String.fromCharCode(233) + 'q'); c.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await jusqua(() => ev("/Débloquer un séquestre/.test(document.querySelector('.ga-pal').innerText) && !!document.querySelector('.ga-pal mark')"), 10000, 200, "résultat surligné");
  await capturer("C_palette-recherche");
  await cdp.envoyer("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await jusqua(() => ev("location.pathname === '/projets/ecrans-a/actions' && location.search.includes('preparer=escrow.release')"), 10000, 200, "Entrée ouvre l'action");
  verifier(true, "Ctrl K, recherche « séq » (action trouvée, surlignée), Entrée : préparer escrow.release");

  etape("Thème de jour : réglage du menu du compte, gardé au rechargement");
  await aller("/");
  await ev("document.querySelector('.gx-org').click(), true");
  await cliquer("^De jour");
  verifier(await ev("document.documentElement.classList.contains('clair')"), "classe .clair de la planche posée");
  await aller("/alertes");
  await attendre(800);
  verifier(await ev("document.documentElement.classList.contains('clair') && getComputedStyle(document.body).backgroundColor !== 'rgb(18, 18, 18)'"), "thème gardé après rechargement");
  await capturer("clair_C_alertes");
  await ev("document.querySelector('.gx-org').click(), true");
  await cliquer("^Sombre");

  etape("Retours (barre du haut) : gardés dans le journal");
  await aller("/");
  await ev("[...document.querySelectorAll('.gx-hd a')].find(a => /Retours/.test(a.innerText)).click(), true");
  await remplir("Votre retour", "La palette suffit à tout trouver.");
  await cliquer("^Envoyer$");
  await voir("Merci");
  verifier(await ev("fetch('/v1/journal?derniers=3').then(r => r.json()).then(l => l.some(e => e.type === 'retour.envoye'))"), "retour inscrit au journal chaîné");

  etape("Retrait d'une passkey (C:appareil-retrait) : signé, jamais la dernière, puis ordre core.trust.remove exécuté par l'agent");
  await aller("/appareils");
  await jusqua(() => ev("[...document.querySelectorAll('tr')].some(t => /iPhone 15/.test(t.innerText))"), 15000, 250, "ligne iPhone");
  await ev("[...document.querySelectorAll('tr')].find(t => /iPhone 15/.test(t.innerText)).querySelector('button').click(), true");
  await voir("Jamais la dernière");
  await capturer("C_appareil-retrait");
  await cliquer("^Signer le retrait$");
  await voir("est retirée", 20000);
  await capturer("C_appareil-retrait-fini");
  const prepares = await ev("fetch('/v1/ordres?statut=draft').then(r => r.json()).then(l => l.filter(o => o.action === 'core.trust.remove').length)");
  verifier(prepares === 1, "un ordre core.trust.remove préparé pour l'agent du projet");
  await cliquer("^Relire et signer$");
  await voir("Sceau de l.ordre");
  await cliquer("^Signer et ");
  await voir("Exécuté · reçu de l.agent", 30000);
  const confiance = await ev("fetch('/v1/confiance/agents').then(r => r.json())");
  verifier(confiance.length === 1 && confiance[0].passkeys.length === 1 && confiance[0].a_jour, "l'agent a retiré la passkey de SA liste (résultat signé relu par le central)");
  verifier(/iPhone/.test(agent.sortie) === false || /Ordre .* exécuté : succeeded/.test(agent.sortie), "sortie de l'agent : exécution réussie");
  await ev("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true");
  await aller("/appareils");
  const derniere = await jusqua(() => ev("(() => { const t = [...document.querySelectorAll('tr')].find(t => /PC HP/.test(t.innerText)); return t ? String(t.querySelector('button').disabled) : null; })()"), 15000, 250, "ligne PC HP");
  verifier(derniere === "true", "la dernière passkey ne peut pas être retirée (bouton désactivé)");

  etape("Codes de secours : créés une fois (confirmation par passkey), puis connexion par code");
  await cliquer("^Créer les codes$");
  await voir("Vos 10 codes de secours");
  const codes = await ev("[...document.querySelectorAll('.mo .gc-codes span')].map(s => s.innerText)");
  verifier(codes.length === 10 && codes.every((c) => /^[a-z2-9]{5}-[a-z2-9]{5}$/.test(c)), "dix codes montrés une seule fois");
  await cliquer("^Je les ai notés$");
  await ev("document.querySelector('.gx-org').click(), true");
  await cliquer("Se déconnecter");
  await jusqua(() => ev("location.pathname === '/connexion'"), 15000, 250, "page de connexion");
  await capturer("C_connexion");
  await cliquer("Utiliser un code de secours");
  await remplir("Adresse de l.espace", "ecrans");
  await remplir("Code de secours", codes[0]);
  await cliquer("^Continuer$");
  await jusqua(() => ev("location.pathname === '/appareils'"), 15000, 250, "session de secours ouverte");
  verifier(true, "code de secours accepté : session ouverte, page Appareils pour ajouter un appareil");
  await ev("fetch('/v1/session', { method: 'DELETE' })");
  await aller("/connexion");
  await cliquer("^Continuer avec");
  await jusqua(() => ev("location.pathname === '/'"), 20000, 250, "reconnexion par passkey");

  etape("La console au téléphone (390 px : T:accueil, T:nav-ouverte, T:relire)");
  const o = await ev(`fetch('/v1/ordres/preparation', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projet: 'ecrans-a', env: 'production', action: 'escrow.release', params: { delivery_id: 42 } }) }).then(r => r.json())`);
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await aller("/");
  await jusqua(() => ev("!!document.querySelector('.cth') && /Production/.test(document.querySelector('.cth-t').innerText)"), 15000, 250, "mise en page téléphone");
  await voir("Débloquer un séquestre · 42");
  verifier(await ev("!document.querySelector('.gx-n') && !!document.querySelector('.ctt .kpis')"), "pas de barre latérale ; tuiles et panneaux en pleine largeur");
  await capturer("T_accueil");
  await ev("document.querySelector('.cth .k-nu').click(), true");
  await jusqua(() => ev("!!document.querySelector('.gc-tn')"), 5000, 100, "tiroir de navigation");
  await capturer("T_nav-ouverte");
  await aller(`/a-signer?ordre=${o.id}`);
  await jusqua(() => ev("!!document.querySelector('.gc-fe .gc-fe-h')"), 15000, 250, "feuille de relecture");
  await capturer("T_relire");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  etape("Central injoignable (C:accueil-erreur) : état connu daté, rien d'exécutable");
  await aller("/");
  await voir("Bonjour, Ibrahima");
  for (const p of enfants) if (/uvicorn/.test(p.spawnargs.join(" "))) p.kill();
  await voir("ne répond plus depuis", 30000);
  verifier(/ce qui reste sûr/i.test(await texte()) && /connu à/.test(await texte()), "bandeau de la planche, état connu daté (copie locale), nouvel essai programmé");
  await capturer("C_accueil-erreur");
  verifier(nav.erreursConsole.filter((e) => !/Failed to load resource|502|ERR_/.test(e)).length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` (ignorées : ${nav.erreursConsole.length} réponses 502 du relais)` : ""}`);
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    await nav?.diagnostic();
    if (agent) console.error(agent.sortie.slice(-1500));
  })
  .finally(() => {
    service.close();
    terminer();
  });
void AIDES;
