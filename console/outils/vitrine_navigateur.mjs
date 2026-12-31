// Essai du SITE PUBLIC dans un vrai navigateur (docs/ecrans/site, recopié par outils/site.py) :
//   console (next start) + central (base neuve) + Chrome headless (authentificateur WebAuthn virtuel).
//
//   pnpm build && node outils/vitrine_navigateur.mjs DOSSIER_CAPTURES
//
// Vérifie : chaque route du site répond ; chaque lien interne de chaque page (site, connexion, inscription)
// mène à une page qui existe, ancre comprise ; « / » montre l'accueil sans session et la vue d'ensemble
// de la console avec session (D100) ; boutons du site vers la vraie connexion et la vraie inscription ;
// état du service réel (D103), jamais « Tous les systèmes fonctionnent » ; au téléphone (390 px) aucun
// défilement horizontal et le menu s'ouvre ; le site reste sombre et le thème de jour de la console
// revient en la retrouvant ; aucune erreur dans la console du navigateur. Pas d'agent, pas de Docker.
// Site vivant : une page par entrée du menu de la documentation (menu actif, sommaire qui suit la lecture,
// recherche, sélecteur) ; aucun lien vide (href="#") ; flux RSS du journal et du statut ; des animations sur
// chaque page, et aucune avec prefers-reduced-motion ; démonstration de signature qui se joue seule et reste
// cliquable ; logos qui défilent ; chiffres qui comptent ; séquences de captures qui prouvent le mouvement.

import { attendre, CONSOLE_URL, demarrerServeurs, etape, jusqua, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";
import { resolve } from "node:path";

const [CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!CAPTURES) {
  console.error("usage : node outils/vitrine_navigateur.mjs DOSSIER_CAPTURES");
  process.exit(2);
}

// Pages de la documentation (docs/ecrans/site/documentation.py) : chemin → titre de l'entrée du menu.
const DOC = { concepts: "Concepts", glossaire: "Glossaire", "ordres-et-sceaux": "Ordres et sceaux", "passkeys-et-appareils": "Passkeys et appareils", "membres-et-roles": "Membres et rôles",
  "codes-de-secours": "Codes de secours", "lots-de-changements": "Lots de changements", "masquage-des-secrets": "Masquage des secrets",
  "mettre-a-jour-l-agent": "Mettre à jour l'agent", "kantama-yaml": "kantama.yaml", "api-publique": "API publique", "cli-kantama": "CLI kantama",
  alertes: "Alertes", "sauvegardes-testees": "Sauvegardes testées", journaux: "Journaux", "formules-et-limites": "Formules et limites",
  "export-et-resiliation": "Export et résiliation", "domaine-personnalise": "Domaine personnalisé", "authentification-unique": "Authentification unique",
  "mode-hors-ligne": "Mode hors ligne",
  // Lot H : fiabilité de l'agent, alertes par SMS, provisionnement SCIM.
  "fiabilite-de-l-agent": "Fiabilité de l'agent", "alertes-par-sms": "Alertes par SMS", "provisionnement-scim": "Provisionnement SCIM",
  // Lot I : politiques signées.
  politiques: "Politiques",
  // Lot J : procédures et ordres planifiés.
  procedures: "Procédures", "ordres-planifies": "Ordres planifiés",
  // Lot K : dérive et rapport de conformité.
  derive: "Dérive", "rapport-de-conformite": "Rapport de conformité",
  "acces-d-urgence": "Accès d'urgence", "revue-des-acces": "Revue des accès",
  // Lot M : budgets de coûts.
  budgets: "Budgets",
  // Déploiement compose.
  deploiements: "Déploiements",
  // Contrôle total (lots N1 à N7).
  "ressources-du-serveur": "Ressources du serveur", "pile-de-suivi": "Pile de suivi", interrupteurs: "Interrupteurs",
  "canaux-de-notification": "Canaux de notification", "hetzner-cloud": "Hetzner Cloud", "base-de-donnees": "Base de données",
  conteneurs: "Conteneurs",
  // Contrôle total (lots N8 à N12).
  "fichiers-de-configuration": "Fichiers de configuration", "securite-de-l-hote": "Sécurité de l'hôte",
  "dns-attendus": "DNS attendus", tableaux: "Tableaux", "procedures-proposees": "Procédures proposées" };
const PAGES_DOC = Object.keys(DOC).map((k) => `/documentation/${k}`);
const SITE = ["/", "/accueil", "/produit", "/securite", "/tarifs", "/documentation", ...PAGES_DOC, "/journal", "/statut", "/legal"];
const ENTREE = ["/connexion", "/inscription"];
const TITRES = { "/": "Kantama", "/accueil": "Kantama", "/produit": "Produit · Kantama", "/securite": "Sécurité · Kantama", "/tarifs": "Tarifs · Kantama",
  "/documentation": "Documentation · Kantama", "/journal": "Journal des versions · Kantama", "/statut": "État du service · Kantama", "/legal": "Conditions et confidentialité · Kantama",
  ...Object.fromEntries(Object.entries(DOC).map(([k, t]) => [`/documentation/${k}`, `${t} · Documentation · Kantama`])) };

let nav;
async function main() {
  await demarrerServeurs(suffixer("kantama_vitrine"));

  etape("Chaque route du site répond (sans session)");
  for (const r of [...SITE, ...ENTREE]) {
    const rep = await fetch(CONSOLE_URL + r, { redirect: "manual" });
    const html = await rep.text();
    verifier(rep.status === 200 && (ENTREE.includes(r) || /class="lp( lp-seul)?"/.test(html)), `${r} : ${rep.status}${ENTREE.includes(r) ? "" : ", page du site"}`);
  }

  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);

  etape("Pages du site : titre, état réel du service, liens relevés");
  const liens = new Map(); // chemin → ensemble des ancres (« » = sans ancre)
  for (const r of [...SITE, ...ENTREE]) {
    await aller(r);
    if (!ENTREE.includes(r)) {
      await jusqua(() => ev("!!document.querySelector('.lp .lp-nav') && !!document.querySelector('.lp-pi')"), 15000, 200, `site ${r}`);
      const t = await ev("document.title");
      verifier(t === TITRES[r], `${r} : titre « ${t} »`);
      const texte = await ev("document.body.innerText");
      verifier(!/Tous les systèmes fonctionnent/.test(texte) && /(Console et serveur central opérationnels|Serveur central injoignable)/.test(texte), `${r} : la pastille du pied dit l'état réel, pas la phrase de la maquette`);
      verifier(await ev("!document.documentElement.classList.contains('clair') && document.documentElement.scrollWidth <= innerWidth"), `${r} : sombre, sans défilement horizontal à 1440 px`);
      const vides = await ev("[...document.querySelectorAll('.lp a')].filter((a) => !a.closest('.cadre') || a.hasAttribute('href')).filter((a) => !a.hasAttribute('href') || a.getAttribute('href').trim() === '#' || a.getAttribute('href').trim() === '').map((a) => a.textContent.trim()).slice(0, 5)");
      verifier(vides.length === 0, `${r} : aucun lien vide (href="#") hors des écrans de console illustrés${vides.length ? ` — ${vides.join(", ")}` : ""}`);
      // Textes vrais : ni adresse de téléchargement, ni image, ni commande, ni clé qui n'existent pas dans le code (onglets cachés compris).
      const faux = await ev("(document.querySelector('.lp').textContent.match(/get\\.kantama\\.dev|ghcr\\.io\\/kantama|agent enrol |journaux\\.masquer|kantama agent verifier|TLS 1\\.3/g) || []).join(', ')");
      verifier(!faux, `${r} : aucune commande, adresse ni clé inventée${faux ? ` — ${faux}` : ""}`);
      if (!PAGES_DOC.includes(r)) await capturer(`site${r === "/" ? "-racine" : r.replace(/\//g, "-")}`);
    } else await voir(r === "/connexion" ? "Bon retour" : "Créer votre espace");
    const hrefs = await ev("[...document.querySelectorAll('a[href]')].map((a) => a.href)");
    for (const h of hrefs) {
      const u = new URL(h);
      if (u.origin !== new URL(CONSOLE_URL).origin) continue;
      // Connexion et inscription : « #oubli », « #secours » sont des bascules du formulaire, pas des liens.
      if (ENTREE.includes(r) && u.pathname === r) continue;
      if (!liens.has(u.pathname)) liens.set(u.pathname, new Set());
      liens.get(u.pathname).add(decodeURIComponent(u.hash.slice(1)));
    }
  }
  const nbLiens = [...liens.values()].reduce((n, s) => n + s.size, 0);
  verifier(liens.size >= 10, `${liens.size} pages et ${nbLiens} cibles (page + ancre) relevées dans les liens internes`);

  etape("Chaque lien interne mène à une page qui existe, ancre comprise");
  for (const [chemin, ancres] of liens) {
    const rep = await fetch(CONSOLE_URL + chemin, { redirect: "manual" });
    verifier(rep.status === 200, `${chemin} : ${rep.status}`);
    if (chemin.endsWith(".xml")) {
      verifier(/rss\+xml/.test(rep.headers.get("content-type") ?? "") && /<rss version="2.0"><channel>/.test(await rep.text()), `${chemin} : flux RSS 2.0`);
      continue;
    }
    await aller(chemin);
    const absentes = [];
    for (const a of ancres) if (a && !(await ev(`!!document.getElementById(${JSON.stringify(a)})`))) absentes.push(a);
    verifier(absentes.length === 0, `${chemin} : ${[...ancres].filter(Boolean).length} ancre(s) présente(s)${absentes.length ? ` — absentes : ${absentes.join(", ")}` : ""}`);
  }

  etape("Documentation : une vraie page par entrée du menu");
  {
    const r = await fetch(CONSOLE_URL + "/documentation/demarrer", { redirect: "manual" });
    verifier([307, 308].includes(r.status) && new URL(r.headers.get("location"), CONSOLE_URL).pathname === "/documentation", `/documentation/demarrer renvoie à /documentation (${r.status})`);
    verifier((await fetch(CONSOLE_URL + "/documentation/inexistante")).status === 404, "/documentation/inexistante : 404");
  }
  await aller("/documentation");
  {
    const t = await ev("document.querySelector('.dc-a').textContent");
    verifier(/sudo kantama agent enroler --central \S+ --code K7Q-4M2-XP9/.test(t) && /Empreinte de cet agent : c41e 9a07 5d2f 7be0/.test(t) && /kantama agent connecter --central \S+ --manifeste kantama\.yaml/.test(t)
      && /GOOS=linux GOARCH=amd64 go build/.test(t) && /GOOS=linux GOARCH=arm64 go build/.test(t) && /aucune image de l'agent n'est publiée/.test(t),
      "Démarrer : binaire construit depuis agent/, vraie commande d'enrôlement et sa vraie sortie, puis connecter (agent/cmd/kantama/main.go)");
    verifier(/project: \{ name: kaloum-shop \}/.test(t) && /level: double/.test(t) && !/titre: |signatures: \{|parametres:/.test(t) && /Agent 0\.0\.0-dev/.test(t),
      "Démarrer : kantama.yaml aux vraies clés du schéma, version de l'agent celle du code");
  }
  const menu = await ev("[...document.querySelectorAll('.dc-g a')].map((a) => [a.textContent.trim(), new URL(a.href).pathname + new URL(a.href).hash])");
  const sansPage = menu.filter(([, h]) => h === "/documentation#" || h.endsWith("#"));
  // Entrées du menu = pages propres + « Démarrer en 10 minutes » + les deux étapes de Démarrer.
  const nDoc = Object.keys(DOC).length;
  verifier(menu.length === nDoc + 3 && sansPage.length === 0 && menu.filter(([, h]) => h.startsWith("/documentation/")).length === nDoc,
    `menu : ${menu.length} entrées, ${nDoc} pages propres, « Installer l'agent » et « Enrôlement » vers les étapes de Démarrer, aucune sans destination`);
  for (const r of PAGES_DOC) {
    await aller(r);
    const d = await ev(`(() => { const on = [...document.querySelectorAll('.dc-g a.on')]; const toc = [...document.querySelectorAll('.dc-d > a[href^="#"]')];
      return { actif: on.map((a) => a.textContent.trim()), fil: document.querySelector('.dc-fil span')?.textContent, h1: document.querySelector('.dc-a h1')?.textContent,
        toc: toc.length, ancres: toc.every((a) => !!document.getElementById(a.getAttribute('href').slice(1))), interne: /Source :|docs\\/|spec\\/|exemples\\/|§ ?\\d|\\bD\\d{2,3}\\b|\\.go\\b|serveur\\/kantama/.test(document.body.innerText),
        sel: document.querySelector('.dc-sel select')?.selectedOptions[0]?.textContent, ps: document.querySelectorAll('.dc-ps a').length,
        mots: document.querySelector('.dc-a').textContent.split(/\\s+/).filter(Boolean).length }; })()`);
    const t = DOC[r.split("/").pop()];
    verifier(d.actif.length === 1 && d.actif[0] === t && d.fil === t && d.h1 === t && d.toc >= 3 && d.ancres && !d.interne && d.sel?.endsWith(t) && d.ps === 2 && d.mots > 250,
      `${r} : « ${t} » actif dans le menu et le sélecteur, fil d'Ariane, ${d.toc} sections au sommaire, aucune référence interne (sources, fichiers, décisions), Précédent/Suivant, ${d.mots} mots`);
  }
  await aller("/documentation/ordres-et-sceaux");
  await attendre(900);
  await capturer("doc-ordres-et-sceaux-1440");
  await ev("document.getElementById('verifications').scrollIntoView(), true");
  await jusqua(() => ev("document.querySelector('.dc-d > a.on')?.getAttribute('href') === '#verifications'"), 5000, 100, "sommaire qui suit la lecture");
  verifier(true, "« Sur cette page » suit la lecture (section « Ce que vérifie l'agent » surlignée)");
  await capturer("doc-sommaire-qui-suit");
  await ev("scrollTo(0, 0), true");
  await attendre(300);
  await ev("document.querySelector('.dc-d > a[href=\"#socle\"]').click(), true");
  await attendre(120);
  const pendant = await ev("scrollY"), cible = await ev("Math.round(document.getElementById('socle').getBoundingClientRect().top + scrollY - 90)");
  await jusqua(async () => Math.abs((await ev("scrollY")) - cible) < 4, 4000, 100, "défilement jusqu'à l'ancre");
  verifier(pendant > 0 && pendant < cible - 20 && (await ev("location.hash")) === "#socle", `défilement doux vers l'ancre (à ${pendant} px sur ${cible} après 120 ms), adresse mise à jour`);
  await ev("(() => { const i = document.querySelector('.dc-r input'); i.value = 'secours'; i.dispatchEvent(new Event('input', { bubbles: true })); })(), true");
  verifier(await ev("[...document.querySelectorAll('.dc-g a')].filter((a) => !a.hidden).map((a) => a.textContent).join('|') === 'Codes de secours'"), "recherche dans la documentation : « secours » ne laisse que « Codes de secours »");
  await ev("document.querySelector('.dc-aide a[href=\"#modifier\"]').click(), true");
  await jusqua(() => ev("getComputedStyle(document.getElementById('modifier')).display !== 'none'"), 4000, 100, "Modifier cette page");
  verifier(await ev("(t => /pas encore ouvertes au public/.test(t) && !/\\.py|docs\\//.test(t))(document.getElementById('modifier').innerText)"), "« Modifier cette page » s'ouvre et ne révèle aucun chemin interne du dépôt");

  etape("Flux RSS : journal des versions et état du service");
  {
    const j = await (await fetch(CONSOLE_URL + "/journal/rss.xml")).text(), s = await (await fetch(CONSOLE_URL + "/statut/rss.xml")).text();
    const ancres = new Set((j.match(/<link>[^<]*\/journal#[^<]+<\/link>/g) ?? []));
    verifier((j.match(/<item>/g) ?? []).length === 8 && ancres.size === 8 && /<link>http:\/\/localhost:\d+\/journal#ordres-v%C3%A9rifi%C3%A9s-par-lagent<\/link>/.test(j),
      "journal : 8 entrées, celles de la page, liens absolus vers 8 ancres distinctes");
    verifier(/<rss version="2.0"><channel><title>État du service · Kantama<\/title>/.test(s) && !/<item>/.test(s), "statut : flux valide et vide (aucun incident publié, rien d'inventé)");
  }

  etape("Site vivant : des animations sur chaque page");
  for (const r of SITE) {
    await aller(r);
    await attendre(250);
    const nb = await ev("document.getAnimations().length");
    verifier(nb > 0, `${r} : ${nb} animations actives`);
  }
  await aller("/");
  const etats = new Set();
  for (let i = 0; i < 26; i++) {
    etats.add(await ev("document.querySelector('.lp-oc').dataset.etat"));
    if (i % 2 === 0 && i <= 24) await capturer(`seq-signature-${String(i / 2).padStart(2, "0")}`);
    else await attendre(500);
  }
  verifier(["prepa", "sceau", "un", "signe", "execute"].every((e) => etats.has(e)), `la démonstration de signature se joue seule : ${[...etats].join(" → ")}`);
  await ev("document.querySelector('.lp-ocs').click(), true");
  await jusqua(() => ev("document.querySelector('.lp-oc').dataset.etat === 'execute' && /exécuté/.test(document.querySelector('.lp-oce b').textContent)"), 5000, 100, "clic sur Signer");
  await attendre(3500);
  verifier(await ev("document.querySelector('.lp-oc').dataset.etat === 'execute'"), "… et reste cliquable : « Signer » arrête la boucle sur « exécuté »");
  await ev("document.querySelector('.lp-pf').scrollIntoView({ block: 'center' }), true");
  await attendre(400);
  const x1 = await ev("getComputedStyle(document.querySelector('.lp-piste')).transform");
  await attendre(700);
  const x2 = await ev("getComputedStyle(document.querySelector('.lp-piste')).transform");
  verifier(x1 !== x2 && (await ev("document.querySelectorAll('.lp-piste > span[aria-hidden]').length > 0")), "logos des hébergeurs en défilement continu (copies cachées aux lecteurs d'écran)");
  const vus = await ev(`new Promise((ok) => { const b = document.querySelector('.lp-47'), t = new Set(); b.scrollIntoView({ block: 'center' });
    const m = setInterval(() => t.add(b.textContent), 40); setTimeout(() => { clearInterval(m); ok([...t, b.textContent]); }, 2600); })`);
  verifier(vus.some((v) => Number(v) < 47) && vus.at(-1) === "47", `les chiffres du texte comptent jusqu'à leur valeur et finissent exacts (${vus.slice(0, 6).join(", ")}… ${vus.at(-1)})`);
  verifier(await ev("document.querySelector('.lp-nav').classList.contains('colle') && getComputedStyle(document.querySelector('.lp-nav'), '::after').opacity === '1'"), "menu collant avec barre de progression de lecture");
  // a194346 : html/body en overflow-x: clip (et non hidden), sinon le menu défile avec la page au lieu de rester collé.
  for (const r of ["/", "/documentation", "/tarifs"]) {
    await aller(r);
    await jusqua(() => ev("!!document.querySelector('.lp-nav')"), 15000, 200, `site ${r}`);
    await ev("scrollTo({ top: 1500, behavior: 'instant' }), true");
    await attendre(400);
    const p = await ev("({ y: Math.round(scrollY), top: Math.round(document.querySelector('.lp-nav').getBoundingClientRect().top) })");
    verifier(p.y >= 1490 && Math.abs(p.top) <= 1, `${r} : après ${p.y} px de défilement, la barre .lp-nav reste en haut de l'écran (top = ${p.top} px)`);
  }
  // Séquence de l'entrée de l'en-tête : des images à intervalles réguliers.
  await cdp.envoyer("Page.navigate", { url: CONSOLE_URL + "/" });
  for (let i = 0; i < 8; i++) {
    await capturer(`seq-entree-${i}`);
  }
  await jusqua(() => ev("document.readyState === 'complete'"), 30000, 200, "accueil");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await aller("/");
  await attendre(1800);
  await capturer("accueil-390");
  await aller("/documentation/api-publique");
  await attendre(900);
  await capturer("doc-api-publique-390");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  etape("prefers-reduced-motion : rien ne bouge, tout reste lisible");
  await cdp.envoyer("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  for (const r of SITE) {
    await aller(r);
    await attendre(250);
    const e = await ev(`({ nb: document.getAnimations().length, anime: document.documentElement.classList.contains('lp-anime'),
      caches: [...document.querySelectorAll('.lp-rv, .lp-rv2, .lp-he h1, .lp-oc')].filter((x) => getComputedStyle(x).opacity !== '1').length })`);
    verifier(e.nb === 0 && !e.anime && e.caches === 0, `${r} : 0 animation, rien de caché (${e.nb} animation(s), ${e.caches} élément(s) transparent(s))`);
  }
  await aller("/");
  await attendre(3000);
  verifier(await ev("document.querySelector('.lp-oc').dataset.etat === 'attente' && !document.querySelector('.lp-piste')"), "accueil : démonstration immobile, logos fixes");
  await ev("document.querySelector('.lp-ocs').click(), true");
  verifier(await ev("document.querySelector('.lp-oc').dataset.etat === 'signe'"), "… et « Signer » fonctionne toujours (2 sur 2)");
  await capturer("accueil-mouvement-reduit");
  await cdp.envoyer("Emulation.setEmulatedMedia", { features: [] });

  etape("Boutons du site vers la vraie connexion et la vraie inscription");
  await aller("/");
  verifier(await ev("!!document.querySelector('.lp-he') && /Rien sans votre signature/.test(document.body.innerText)"), "« / » sans session : l'accueil du site (D100)");
  verifier(await ev("[...document.querySelectorAll('.lp-nav a.lp-ct')].some((a) => a.getAttribute('href') === '/connexion') && [...document.querySelectorAll('.lp-nav a.lp-pl, .lp-he a.lp-pl, .lp-fi a.lp-pl')].every((a) => a.getAttribute('href') === '/inscription')"),
    "« Se connecter » → /connexion ; « Créer un espace » (en-tête, accueil, appel final) → /inscription");
  await ev("document.querySelector('.lp-nav a.lp-ct').click(), true");
  await jusqua(() => ev("location.pathname === '/connexion' && /Bon retour/.test(document.body.innerText)"), 15000, 200, "connexion");
  verifier(true, "« Se connecter » ouvre la connexion de la console (passkeys)");

  etape("État du service (/statut, D103) : l'état réel, rien d'inventé");
  await aller("/statut");
  const st = await ev("document.body.innerText");
  verifier(/Console et serveur central opérationnels/.test(st), "bandeau : console et serveur central opérationnels (le central d'essai répond à /v1/sante)");
  verifier((st.match(/Pas encore mesuré/g) ?? []).length === 3 && (st.match(/pas encore de mesure/g) ?? []).length === 5, "relais, notifications et SMS « pas encore mesurés » ; aucune disponibilité sur 90 jours inventée");
  verifier(!/99,9|Conakry, Paris et Francfort|Mise à jour du serveur central/.test(st) && /Aucune maintenance annoncée/.test(st) && /Aucun incident publié/.test(st), "ni pourcentage, ni incident, ni maintenance de la maquette");
  verifier(await ev("document.querySelectorAll('.st-b i:not(.v)').length === 0"), "aucune case de disponibilité colorée sans mesure");
  await capturer("statut");

  etape("Au téléphone (390 px) : pas de défilement horizontal, menu du site");
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  for (const r of SITE) {
    await aller(r);
    await jusqua(() => ev("!!document.querySelector('.lp-burger')"), 15000, 200, `site ${r}`);
    const ok = await ev("document.documentElement.scrollWidth <= innerWidth && getComputedStyle(document.querySelector('.lp-nav nav')).display === 'none'");
    await ev("document.querySelector('.lp-burger').click(), true");
    const ouvert = await ev("getComputedStyle(document.querySelector('.lp-nav nav')).display === 'flex'");
    verifier(ok && ouvert, `${r} : 390 px sans défilement horizontal, le menu s'ouvre`);
    if (r === "/produit") await capturer("site-produit-390-menu");
  }
  for (const r of ENTREE) {
    await aller(r);
    verifier(await ev("document.documentElement.scrollWidth <= innerWidth && getComputedStyle(document.querySelector('.au-d')).display === 'none'"), `${r} : 390 px, une colonne`);
  }
  await cdp.envoyer("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  etape("Avec session : « / » montre la console, le thème de jour revient");
  await ev("localStorage.setItem('kantama.theme', 'clair'), true");
  await aller("/inscription");
  verifier(await ev("!document.documentElement.classList.contains('clair')"), "inscription sombre même réglée « de jour » (cadre du site)");
  await remplir("Adresse", "vitrine");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "vitrine@exemple.com");
  await remplir("Nom de cet appareil", "PC HP · Windows Hello");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => ev("document.documentElement.classList.contains('clair')"), 5000, 200, "thème de jour dans la console");
  verifier(true, "inscription par passkey ; la console retrouve le thème de jour");
  await aller("/");
  await jusqua(() => ev("!!document.querySelector('.gx') && !document.querySelector('.lp')"), 20000, 250, "vue d'ensemble de la console à /");
  verifier(await ev("location.pathname === '/' && document.documentElement.classList.contains('clair')"), "« / » avec session : la vue d'ensemble de la console (inchangée), de jour");
  await capturer("racine-connecte");
  await aller("/produit");
  verifier(await ev("!!document.querySelector('.lp') && !document.documentElement.classList.contains('clair')"), "connecté, /produit reste le site, sombre");
  await aller("/accueil");
  verifier(await ev("!!document.querySelector('.lp-he')"), "connecté, /accueil montre toujours l'accueil du site");
  await ev("document.querySelector('.lp-nav a.lp-ct').click(), true");
  await jusqua(() => ev("location.pathname === '/connexion'"), 15000, 200, "connexion");
  await ev("localStorage.removeItem('kantama.theme'), true");

  verifier(nav.erreursConsole.length === 0, `aucune erreur dans la console du navigateur${nav.erreursConsole.length ? ` : ${nav.erreursConsole.slice(0, 5).join(" | ")}` : ""}`);
}

main()
  .catch(async (e) => {
    verifier(false, e.message);
    await nav?.diagnostic();
  })
  .finally(() => terminer());
