// Essai de bout en bout du lot 6 (connecteurs et coûts), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + vrai agent + serveur FACTICE local des plateformes.
//
//   pnpm build && node outils/connecteurs_navigateur.mjs AGENT FACTICE DOSSIER_CAPTURES
//   (AGENT : go build ./cmd/kantama ; FACTICE : go build ./cmd/kantama-factice ; KANTAMA_ESSAI doit être posé)
//
// AUCUN compte réel, aucun jeton réel, aucune vraie API : l'agent vise le serveur factice (boucle locale,
// mode essai seulement). Projet SANS SERVEUR applicatif : un manifeste qui ne déclare que des connecteurs,
// sans Docker. Parcours : espace par passkey → agent enrôlé et approuvé → vue du projet : connecteur Vercel
// « jeton à saisir » → page Variables (cible du connecteur) : jeton chiffré dans le navigateur, lot relu et
// signé → l'agent relit Vercel avec lui → état de la plateforme dans la vue du projet → geste « Redéployer »
// relu et signé → résultat signé (réponse du fournisseur) → page Coûts : coûts lus par API + coût fixe
// saisi, source de chaque chiffre, totaux par devise → le jeton n'apparaît NULLE PART côté central (base,
// journaux, flux, réponses) → une adresse d'API venue d'ailleurs est refusée par l'agent.

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AIDES, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, PY, SUFFIXE, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, FACTICE, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !FACTICE || !CAPTURES) {
  console.error("usage : node outils/connecteurs_navigateur.mjs AGENT FACTICE DOSSIER_CAPTURES");
  process.exit(2);
}
if (!SUFFIXE) {
  console.error("KANTAMA_ESSAI doit être posé : l'agent n'accepte le serveur factice qu'en mode essai.");
  process.exit(2);
}
const BASE = suffixer("kantama_console6c");
// Jeton d'ESSAI tiré au hasard (le serveur factice n'accepte que lui) : jamais un vrai jeton.
const JETON = `vcp_essai_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}_ne_doit_pas_sortir`;
const dossier = mkdtempSync(join(tmpdir(), "kantama-e2e6-cn-"));
const etatAgent = join(dossier, "agent");

let nav;
async function main() {
  etape("Serveur factice des plateformes (boucle locale), central, console, navigateur");
  const factice = lancer(FACTICE, ["--jeton", JETON]);
  const urlFactice = await jusqua(() => (factice.sortie.match(/factice (http:\/\/127\.0\.0\.1:\d+)/) || [])[1], 10000, 100, "serveur factice");
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(
    manifeste,
    `version: 1
project: {name: essai-plateformes, label: Essai des plateformes}
environments: [production, preproduction]
# Projet sans serveur applicatif : seulement des plateformes gérées, lues et pilotées par l'agent.
connectors:
  - {name: front, label: Site vitrine, provider: vercel, env: preproduction, token: VERCEL_TOKEN, project: prj_essai, team: team_essai, costs: api}
  - {name: base, provider: supabase, env: preproduction, token: SB_TOKEN, project: abcdefghijklmnopqrst}
`,
  );
  const central = await demarrerServeurs(BASE, { journal: "info" });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const texte = () => cdp.eval("document.body.innerText");
  const html = () => cdp.eval("document.documentElement.outerHTML");
  const texteTiroir = () => cdp.eval("(document.querySelector('.ti') || document.body).innerText");
  const fermer = async () => {
    await cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
    await attendre(400);
  };
  // Amène un élément à l'écran avant une capture (sections sous la ligne de flottaison, bas du tiroir).
  const defiler = (sel, bloc = "start") => cdp.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e) e.scrollIntoView({ block: ${JSON.stringify(bloc)} }); return !!e; })()`);
  const formes = (s) => [s, Buffer.from(s).toString("hex"), Buffer.from(s).toString("base64").replace(/=+$/, ""), Buffer.from(s).toString("base64url"), encodeURIComponent(s)];
  const sansJeton = (x) => !formes(JETON).some((f) => x.includes(f));

  etape("Espace par passkey, puis agent enrôlé et approuvé depuis la console");
  await aller("/inscription");
  await remplir("Adresse", "plateformes");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "plateformes@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => cdp.eval("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => cdp.eval(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => cdp.eval("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");

  etape("Une adresse d'API venue d'ailleurs est refusée par l'agent (avant toute connexion)");
  const ailleurs = spawnSync(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--essai-connecteurs", "http://10.0.0.5:80"], { encoding: "utf-8", timeout: 20000 });
  verifier(ailleurs.status !== 0 && /boucle locale/.test(ailleurs.stdout + ailleurs.stderr), "--essai-connecteurs vers une autre machine que la boucle locale : refusé");
  const horsEssai = spawnSync(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--essai-connecteurs", urlFactice], {
    encoding: "utf-8", timeout: 20000, env: { ...process.env, KANTAMA_ESSAI: "" },
  });
  verifier(horsEssai.status !== 0 && /réservé aux essais/.test(horsEssai.stdout + horsEssai.stderr), "serveur factice hors mode essai (KANTAMA_ESSAI absent) : refusé");

  const agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--sondes", "0", "--connecteurs", "5s", "--essai-connecteurs", urlFactice]);
  await jusqua(() => /ESSAI : les connecteurs visent le serveur factice/.test(agent.sortie), 15000, 200, "agent en mode essai");
  verifier(true, "agent connecté, en mode essai : ses connecteurs visent le serveur factice local");

  etape("Vue du projet : le connecteur Vercel attend son jeton");
  await attendre(1500); // anti-rejeu : un ordre doit être émis après le démarrage de l'agent
  await aller("/projets/essai-plateformes");
  await voir("Plateformes", 30000);
  await voir("Jeton à saisir");
  const t0 = await texte();
  verifier(/Site vitrine/.test(t0) && /VERCEL_TOKEN/.test(t0) && /https:\/\/api\.vercel\.com/.test(t0), "connecteur « Site vitrine » : variable VERCEL_TOKEN attendue, API fixe affichée");
  verifier(/SB_TOKEN/.test(t0), "connecteur Supabase : jeton à saisir lui aussi");
  await defiler(".pf-tete");
  await capturer("projet-jeton-a-saisir");

  etape("Page Variables, cible du connecteur : jeton chiffré DANS LE NAVIGATEUR pour l'agent, lot relu puis signé");
  await jusqua(() => cdp.eval(`(() => { const s = document.querySelector('[data-connecteur="front"]'); const a = s && [...s.querySelectorAll('a')].find((x) => /Saisir le jeton/.test(x.innerText)); if (!a) return false; a.click(); return true; })()`), 15000, 250, "lien « Saisir le jeton »");
  await jusqua(() => cdp.eval("location.pathname.endsWith('/variables')"), 15000, 250, "page Variables");
  await voir("Chiffrées pour l'agent", 30000);
  await voir("Connecteur Vercel");
  const t1 = await texte();
  verifier(/jeton attendu dans VERCEL_TOKEN, en preproduction seulement/.test(t1), "cible du connecteur choisie d'office, dans SON environnement");
  await cliquer("^Ajouter une variable$");
  const prerempli = await jusqua(() => cdp.eval("document.getElementById('vr-nom') && document.getElementById('vr-nom').value"), 10000, 200, "nom prérempli");
  verifier(prerempli === "VERCEL_TOKEN", `nom de la variable prérempli d'après le manifeste (${prerempli})`);
  await remplir("^Valeur$", JETON);
  await cliquer("Ajouter au lot");
  await voir("1 changement en attente");
  verifier(/l'agent relira Vercel avec ce jeton/.test(await texte()), "barre du lot : l'agent relira Vercel avec ce jeton");
  await capturer("jeton-dans-le-lot");
  await cliquer("Relire et signer le lot");
  await voir("Différences");
  await voir("Chiffré pour");
  verifier(/VERCEL_TOKEN · ajout/.test(await texteTiroir()), "relecture : le NOM et l'opération, jamais la valeur");
  verifier(sansJeton(await html()), "plus aucune trace du jeton dans la page une fois le lot chiffré");
  await cliquer("^Signer et ");
  await voir("Exécuté · reçu de l.agent", 90000);
  const t2 = await texteTiroir();
  verifier(/jeton en place : l'agent a relu la plateforme avec lui/.test(t2), "résultat signé : jeton en place, plateforme relue");
  await capturer("jeton-applique");
  await fermer();

  etape("Vue du projet : état de Vercel lu par l'agent (déploiements, domaines), sans le jeton");
  await aller("/projets/essai-plateformes");
  await voir("production : READY", 30000);
  await voir("Déploiements");
  const t3 = await texte();
  verifier(/Domaines/.test(t3) && /lus sur 25|25/.test(t3), "sections lues : déploiements (25, sur 3 pages) et domaines");
  verifier(/Redéployer/.test(t3) && /Promouvoir/.test(t3), "gestes proposés par l'agent : Redéployer, Promouvoir");
  verifier(sansJeton(await html()), "vue du projet : aucune trace du jeton");
  await defiler(".pf-tete");
  await capturer("projet-vercel-lu");

  etape("Geste signé : redéployer un déploiement en échec");
  await jusqua(
    () => cdp.eval(`(() => { const s = document.querySelector('[data-connecteur="front"] [data-section="deployments"]'); const b = s && [...s.querySelectorAll('button')].find((x) => x.innerText.trim() === 'Redéployer' && !x.disabled); if (!b) return false; b.click(); return true; })()`),
    15000,
    250,
    "bouton Redéployer",
  );
  await voir("Sceau de l.ordre");
  const t4 = await texteTiroir();
  verifier(/core\.vercel\.redeploy/.test(t4) && /dpl_essai/.test(t4) && /front/.test(t4), "tiroir : action, connecteur et déploiement lus dans les octets signés");
  await capturer("geste-a-signer");
  await cliquer("^Signer et ");
  await voir("Exécuté · reçu de l.agent", 60000);
  const t5 = await texteTiroir();
  verifier(/Vercel a accepté · HTTP 200 · dpl_nouveau/.test(t5), "résultat signé : Vercel a accepté (HTTP 200), nouveau déploiement");
  verifier(/Référence rendue/.test(t5) && /Signature de l.agent/.test(t5), "résultat signé : référence rendue, signature de l'agent");
  await defiler(".ti .ga-rc", "end");
  await capturer("geste-execute");
  await fermer();
  const appels = await (await fetch(`${urlFactice}/factice/appels`)).json();
  const redeploy = appels.filter((a) => a.methode === "POST" && a.chemin === "/vercel/v13/deployments");
  verifier(redeploy.length === 1 && redeploy[0].jeton_ok && redeploy[0].statut === 200, "serveur factice : UN redéploiement reçu, avec le bon jeton");
  verifier(appels.every((a) => a.chemin.startsWith("/vercel/") || a.chemin.startsWith("/supabase/")), "serveur factice : seules les API déclarées ont été appelées");
  verifier(!appels.some((a) => a.chemin.startsWith("/supabase/")), "Supabase sans jeton : aucun appel n'est parti");

  etape("Page Coûts du projet : coûts lus par API, coût fixe saisi, source de chaque chiffre");
  await aller("/projets/essai-plateformes/couts");
  await voir("Par plateforme et par mois", 20000);
  await voir("API · lu");
  const t6 = await texte();
  verifier(/1,20 USD/.test(t6) && /7,75 USD/.test(t6), "coûts lus par l'API de facturation (FOCUS) : montants et devise tels que fournis");
  verifier(/pas d'API de coûts prise en charge/.test(t6), "Supabase : pas d'API de coûts, la page le dit au lieu d'inventer un chiffre");
  await cliquer("Saisir un coût mensuel");
  await remplir("^Plateforme$", "supabase");
  await remplir("^Libellé$", "Supabase Pro");
  await remplir("^Montant mensuel$", "25");
  await remplir("^Devise$", "U$");
  await cliquer("^Enregistrer$");
  await voir("devise attendue");
  verifier(true, "devise invalide : refus explicite du central, champ signalé");
  await remplir("^Devise$", "USD");
  await cliquer("^Enregistrer$");
  await voir("Coûts saisis");
  await voir("saisi · Ibrahima D.");
  const t7 = await texte();
  verifier(/Total USD/.test(t7) && /26,20 USD/.test(t7), "total du mois en cours : 1,20 (API) + 25,00 (saisi) = 26,20 USD, une seule devise");
  await capturer("couts-projet");
  await aller("/couts");
  await voir("Tous les projets");
  await voir("Supabase Pro");
  const t8 = await texte();
  verifier(/essai-plateformes/.test(t8) && /API · lu/.test(t8) && /saisi · Ibrahima D\./.test(t8), "page Coûts de l'espace : projet, plateforme, mois et source");
  await capturer("couts-espace");

  etape("Le jeton n'apparaît NULLE PART côté central : réponses, flux SSE, base entière, journaux");
  const api = await cdp.eval(
    `Promise.all(['/v1/projets/essai-plateformes', '/v1/projets/essai-plateformes/variables', '/v1/ordres', '/v1/journal?derniers=500', '/v1/couts'].map((u) => fetch(u).then((r) => r.text()))).then((x) => x.join('\\n'))`,
  );
  verifier(api.length > 2000 && sansJeton(api), "réponses du central : aucune trace du jeton");
  const flux = await cdp.eval(`(async () => { const c = new AbortController(); const r = await fetch('/v1/flux?apres=0', { signal: c.signal }); const l = r.body.getReader(); const d = new TextDecoder(); let t = ''; const fin = Date.now() + 3000; while (Date.now() < fin) { const x = await Promise.race([l.read(), new Promise((ok) => setTimeout(() => ok({ value: null }), 500))]); if (x.value) t += d.decode(x.value); } c.abort(); return t; })()`);
  verifier(/ordre\.execute/.test(flux) && /variables\.lot_prepare/.test(flux) && /cout\.saisi/.test(flux) && sansJeton(flux), `flux SSE relu depuis le début (${flux.length} caractères) : aucune trace du jeton`);
  const dump = spawnSync(PY, ["-c", `import asyncio, asyncpg, sys
async def m():
    c = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/${BASE}")
    t = [r["table_name"] for r in await c.fetch("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")]
    out = []
    for x in t:
        out += [r["l"] for r in await c.fetch(f'SELECT t::text AS l FROM "{x}" t')]
    await c.close()
    sys.stdout.buffer.write("\\n".join(out).encode())
asyncio.run(m())`], { encoding: "utf-8", maxBuffer: 64 << 20 });
  verifier(dump.status === 0 && dump.stdout.length > 1000 && /dpl_nouveau/.test(dump.stdout), `base du central lue (${dump.stdout.length} caractères, l'état de Vercel y est)`);
  verifier(sansJeton(dump.stdout), "base du central : aucune trace du jeton (clair, hexadécimal, base64)");
  const uvicorn = enfants.find((p) => /uvicorn/.test(p.spawnargs.join(" ")));
  verifier(uvicorn.sortie.length > 500 && /GET \/v1\/projets\/essai-plateformes/.test(uvicorn.sortie) && sansJeton(uvicorn.sortie), `journaux du central (niveau info, ${uvicorn.sortie.length} caractères) : aucune trace du jeton`);
  verifier(sansJeton(agent.sortie), "sortie de l'agent : aucune trace du jeton");
  await aller("/activite");
  await voir("Chaîne intacte");
  const t9 = await texte();
  verifier(/Exécuté · core\.vercel\.redeploy/.test(t9) && /Coût saisi · Supabase Pro/.test(t9), "Activité : geste exécuté et coût saisi au journal chaîné, chaîne intacte");
  await capturer("activite");
  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 3).join(" | ")}` : ""}`);
  agent.kill();
  factice.kill();
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    if (nav) await nav.diagnostic();
    for (const p of enfants) if (/agent|factice/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-2500)}`);
  })
  .finally(() => terminer());
