// Chasse aux coupures, DANS UN VRAI NAVIGATEUR : console + central + Chrome (passkey virtuelle) + VRAI agent + vrai
// Docker. Projet riche d'après le manifeste d'exemple (exemples/kaloum-shop.kantama.yaml, projet suffixé, sondes
// réécrites vers un service busybox local : aucune vraie adresse n'est jamais appelée), complété de ce que la vraie
// console montre chez KALOUM-SHOP : neuf services compose (dont une vraie base PostgreSQL), trois connecteurs sans
// jeton (cloudflare, github, eas), une sauvegarde avec un essai de restauration RÉUSSI et signé, des tâches
// planifiées avec URL de signal, une dérive ouverte (redémarrage à la main), les images en service, une erreur
// signalée par le vrai SDK Sentry.
//
//   pnpm build && node outils/coupures_navigateur.mjs AGENT DOSSIER_CAPTURES [options]
//
//   --reference INVENTAIRE.json   inventaire d'un passage précédent (avant correction) : chaque coupure qu'il
//                                 recense est recapturée au même endroit, et une planche avant / après est faite
//   --pages RE                    ne visiter que les pages dont le chemin correspond (itérations)
//   --combos RE                   ne garder que les combinaisons dont le nom correspond (ex. « 1440-nuit »)
//   --sans-squelettes             sauter le passage sur les squelettes
//   --captures-squelettes         une capture de l'écran à chaque palier du chargement (squelettes/), et une fois chargé
//
// Parcours : TOUTES les pages de la console (espace, projet, page de statut publique), à 1440×900, 1280×720 et
// 390×844, en thème nuit et jour, menu déplié puis réduit (ordinateur). Sur chaque page, une fois stable :
//   - « coupé » : un texte, un bouton, un champ, une image dépasse d'un ancêtre en overflow hidden/clip (hauteur
//     fixe, carte qui rétrécit) sans moyen de défiler pour le voir ; une troncature par « … » voulue
//     (text-overflow: ellipsis) est comptée à part ;
//   - « défilement involontaire » : un ancêtre qui défile alors qu'aucune règle ne le demande sur cet axe (la
//     carte tassée devient une petite zone défilante : son bas paraît coupé) ;
//   - « hors fenêtre » : hors de l'écran, alors que la page elle-même ne défile pas (body en overflow hidden) ;
//   - « déborde » : un contenu qui sort visiblement de sa carte (bord ou fond), par-dessus la suite ;
//   - « sans nom » : une entrée du menu réduit sans libellé accessible (ni texte visible, ni title, ni aria-label).
// Puis pendant le chargement : chaque réponse du central (/v1/…) est RETENUE par interception CDP (Fetch) ; à
// chaque palier, les squelettes affichés sont passés au même crible, puis les réponses sont relâchées et le saut
// de mise en page (Layout Instability API, CLS) est mesuré à l'arrivée des données.
//
// Sorties dans DOSSIER_CAPTURES : inventaire.json, une capture par coupure (rouge : l'élément qui coupe ; ambre :
// un contenu coupé), et avec --reference : apres/*.png et planches/*.png (avant à gauche, après à droite).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { AIDES, CONSOLE, CONSOLE_URL, PY, SERVEUR, SUFFIXE, attendre, demarrerServeurs, enfants, etape, jusqua, lancer, ouvrirNavigateur, portAuHasard, suffixer, terminer, verifier } from "./commun.mjs";

const args = process.argv.slice(2);
const option = (nom) => {
  const i = args.indexOf(nom);
  if (i < 0) return null;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const drapeau = (nom) => {
  const i = args.indexOf(nom);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const REFERENCE = option("--reference");
const FILTRE_PAGES = option("--pages");
const FILTRE_COMBOS = option("--combos");
const SANS_SQUELETTES = drapeau("--sans-squelettes");
const CAPTURES_SQUELETTES = drapeau("--captures-squelettes");
const [AGENT, CAPTURES] = args.map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/coupures_navigateur.mjs AGENT DOSSIER_CAPTURES [--reference INVENTAIRE.json] [--pages RE] [--combos RE] [--sans-squelettes]");
  process.exit(2);
}

const ESSAI = SUFFIXE || "nav";
const PROJET_COMPOSE = `kantama-essai-${ESSAI}-coup`;
const PROJET = `kaloum-shop-${ESSAI}`;
const ESPACE = "coupures";
const BASE = suffixer("kantama_coupures");
const docker = (...a) => spawnSync("docker", a, { encoding: "utf-8" });
const dossier = mkdtempSync(join(tmpdir(), "kantama-coupures-"));
const compose = [join(dossier, "infra", "docker-compose.yml"), join(dossier, "infra", "docker-compose.prod.yml")];
const composeArgs = compose.flatMap((f) => ["-f", f]);
let etiquette = "label=kantama.restauration=aucun";

const P = `/projets/${PROJET}`;
const PAGES = [
  "/", "/a-signer", "/planifies", "/activite", "/alertes", "/alertes/notifications", "/alertes/reglages", "/agents", "/appareils", "/membres",
  "/revue-acces", "/politiques", "/conformite", "/sauvegardes", "/couts", "/assistants", "/formule", "/domaine", "/authentification-unique",
  "/provisionnement", `/statut/${ESPACE}`,
  P, `${P}/activite`, `${P}/couts`, `${P}/architecture`, `${P}/observer`, `${P}/erreurs`, `${P}/journaux`, `${P}/actions`, `${P}/procedures`,
  `${P}/deploiements`, `${P}/variables`, `${P}/derive`, `${P}/sauvegardes`, `${P}/taches`, `${P}/reglages`,
  // Contrôle total (N8 à N12) : fichiers de configuration, sécurité de l'hôte (page Serveur), DNS attendus, tableaux.
  `${P}/fichiers`, `${P}/serveur`, `${P}/dns`, `${P}/tableaux`,
].filter((p) => !FILTRE_PAGES || new RegExp(FILTRE_PAGES).test(p));

// Combinaisons : largeur × hauteur, thème, menu (le menu réduit n'existe qu'à l'ordinateur).
const COMBOS = [
  ...[[1440, 900], [1280, 720]].flatMap(([l, h]) =>
    ["nuit", "jour"].flatMap((t) => ["deplie", "reduit"].map((m) => ({ nom: `${l}-${t}-${m}`, l, h, theme: t, menu: m, mobile: false })))),
  ...["nuit", "jour"].map((t) => ({ nom: `390-${t}`, l: 390, h: 844, theme: t, menu: "deplie", mobile: true })),
].filter((c) => !FILTRE_COMBOS || new RegExp(FILTRE_COMBOS).test(c.nom));
// Passage des squelettes : moins de combinaisons (le crible est le même, seules les tailles changent).
const COMBOS_SQUELETTES = COMBOS.filter((c) => ["1440-nuit-deplie", "1440-nuit-reduit", "1280-jour-deplie", "390-nuit"].includes(c.nom));

// ─── Crible exécuté DANS LA PAGE ───────────────────────────────────────────────────────────────────────────────
// Écrit comme une vraie fonction (injectée par toString) : aucune barre oblique à doubler.
function cribler() {
  const FENETRE = { fenetre: true };
  const cache = new Map();
  const st = (e) => {
    let s = cache.get(e);
    if (!s) cache.set(e, (s = getComputedStyle(e)));
    return s;
  };
  // Règles qui demandent EXPRESSÉMENT un défilement, par axe (une zone qui défile sans qu'on l'ait demandé sur cet
  // axe est une carte tassée, pas une zone de défilement).
  const regles = [];
  const parcourir = (rs) => {
    for (const r of rs) {
      if (r.selectorText && r.style) {
        const x = /auto|scroll/.test(r.style.overflowX || "");
        const y = /auto|scroll/.test(r.style.overflowY || "");
        if (x || y) regles.push({ sel: r.selectorText, x, y });
      } else if (r.cssRules) {
        if (r.media && r.media.mediaText && !matchMedia(r.media.mediaText).matches) continue;
        parcourir(r.cssRules);
      }
    }
  };
  for (const f of document.styleSheets) {
    try {
      parcourir(f.cssRules);
    } catch {
      /* feuille d'une autre origine */
    }
  }
  const voulu = (e, axe) => {
    const enLigne = axe === "y" ? e.style.overflowY : e.style.overflowX;
    if (/auto|scroll/.test(enLigne || "")) return true;
    return regles.some((r) => {
      if (!r[axe]) return false;
      try {
        return e.matches(r.sel);
      } catch {
        return false;
      }
    });
  };
  const html = document.documentElement;
  const pageFigee = (axe) => [html, document.body].some((e) => /hidden|clip/.test(axe === "y" ? st(e).overflowY : st(e).overflowX));
  // Chaîne des boîtes qui peuvent rogner un élément : son bloc conteneur, pas son parent quand il est positionné.
  const suivant = (e) => {
    const s = st(e);
    if (s.position === "fixed") return FENETRE;
    if (s.position === "absolute") {
      let p = e.parentElement;
      while (p && p !== html) {
        const q = st(p);
        if (q.position !== "static" || q.transform !== "none" || q.filter !== "none" || /paint|layout|strict|content/.test(q.contain)) break;
        p = p.parentElement;
      }
      return p || FENETRE;
    }
    return e.parentElement || FENETRE;
  };
  const RACINES = ".gx-ct, .ctt, .gx-n, .gx-h, .gc-tn, .ti, .mo, body";
  const chemin = (el) => {
    if (el === FENETRE) return "fenêtre";
    const parts = [];
    let e = el;
    while (e && e.nodeType === 1 && parts.length < 7) {
      if (e !== el && e.matches(RACINES)) {
        parts.unshift(e === document.body ? "body" : e.tagName.toLowerCase() + "." + [...e.classList].filter((c) => /^[a-zA-Z][\w-]*$/.test(c)).slice(0, 2).join("."));
        break;
      }
      let p = e.tagName.toLowerCase();
      const cls = [...e.classList].filter((c) => /^[a-zA-Z][\w-]*$/.test(c) && !["on", "k-sel", "k-pouls"].includes(c));
      if (cls.length) p += "." + cls.join(".");
      const data = [...e.attributes].map((a) => a.name).filter((n) => n.startsWith("data-") && !n.startsWith("data-k"));
      if (data.length) p += data.map((d) => `[${d}]`).join("");
      else if (e.parentElement) {
        const memes = [...e.parentElement.children].filter((c) => c.tagName === e.tagName);
        if (memes.length > 1) p += `:nth-of-type(${memes.indexOf(e) + 1})`;
      }
      parts.unshift(p);
      if (data.length && document.querySelectorAll(parts.join(" > ")).length === 1) break;
      e = e.parentElement;
    }
    return parts.join(" > ");
  };
  const boite = (e) => {
    const b = e.getBoundingClientRect();
    return { left: b.left + e.clientLeft, top: b.top + e.clientTop, right: b.left + e.clientLeft + e.clientWidth, bottom: b.top + e.clientTop + e.clientHeight };
  };
  const visible = (e) => (e.checkVisibility ? e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : e.getClientRects().length > 0);
  const nomDe = (e) => (e.getAttribute("aria-label") || e.getAttribute("title") || e.innerText || e.value || e.getAttribute("alt") || e.tagName).trim().replace(/\s+/g, " ").slice(0, 70);

  // Feuilles : chaque texte (ligne par ligne), chaque élément interactif, image, icône, barre de squelette.
  const feuilles = [];
  const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = tw.nextNode(); n; n = tw.nextNode()) {
    if (!n.data.trim()) continue;
    const p = n.parentElement;
    if (!p || p.closest("script, style, noscript, svg, template, title") || !visible(p)) continue;
    const r = document.createRange();
    r.selectNodeContents(n);
    const rects = [...r.getClientRects()].filter((x) => x.width >= 2 && x.height >= 2);
    if (rects.length) feuilles.push({ el: p, depart: p, rects, texte: n.data.trim().replace(/\s+/g, " ").slice(0, 70), texteBrut: true });
  }
  for (const el of document.querySelectorAll("button, a, input, select, textarea, img, svg, [role=button], .sq i, .k-pouls, i.d")) {
    if (el.parentElement && el.parentElement.closest("svg")) continue;
    if (!visible(el) || el.classList.contains("k-cache")) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    feuilles.push({ el, depart: suivant(el), rects: [r], texte: nomDe(el) });
  }

  const trouves = new Map();
  const noter = (cat, axe, a, f, rect, exces) => {
    const sel = chemin(a);
    const cle = `${cat}|${axe}|${sel}`;
    let t = trouves.get(cle);
    if (!t) {
      const s = a === FENETRE ? null : st(a);
      const parent = a === FENETRE || !a.parentElement ? null : st(a.parentElement);
      t = {
        cle, cat, axe, selecteur: sel, nb: 0, exemples: [], exces: 0,
        boite: a === FENETRE ? { left: 0, top: 0, right: innerWidth, bottom: innerHeight } : (() => { const b = a.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom }; })(),
        feuille: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
        styles: s ? { overflow: `${s.overflowX} ${s.overflowY}`, height: s.height, maxHeight: s.maxHeight, minHeight: s.minHeight, flex: s.flex, display: s.display,
          parent: parent ? `${parent.display} ${parent.flexDirection}` : null, hauteurContenu: a.scrollHeight, hauteurVisible: a.clientHeight, largeurContenu: a.scrollWidth, largeurVisible: a.clientWidth } : null,
      };
      trouves.set(cle, t);
    }
    t.nb++;
    t.exces = Math.max(t.exces, Math.round(exces));
    if (t.exemples.length < 3 && !t.exemples.includes(f.texte)) t.exemples.push(f.texte);
  };

  for (const f of feuilles) {
    for (const axe of ["x", "y"]) {
      for (const r0 of f.rects) {
        let rect = { left: r0.left, top: r0.top, right: r0.right, bottom: r0.bottom };
        let a = f.depart;
        let traverseFlottant = false;
        let fait = false;
        for (let garde = 0; a && garde < 80 && !fait; garde++) {
          if (a === FENETRE) {
            if (pageFigee(axe)) {
              const ex = axe === "y" ? Math.max(rect.bottom - innerHeight, -rect.top) : Math.max(rect.right - innerWidth, -rect.left);
              if (ex > 1) noter("hors fenêtre", axe, FENETRE, f, rect, ex), (fait = true);
            }
            break;
          }
          const s = st(a);
          if (a !== f.el && a !== f.depart && /absolute|fixed/.test(s.position)) traverseFlottant = true;
          if (/absolute|fixed/.test(st(f.el).position)) traverseFlottant = true;
          const ov = axe === "y" ? s.overflowY : s.overflowX;
          const b = boite(a);
          const ex = axe === "y" ? Math.max(rect.bottom - b.bottom, b.top - rect.top) : Math.max(rect.right - b.right, b.left - rect.left);
          if (ov === "visible") {
            // Contenu qui sort visiblement d'une carte (bord ou fond) : il passe par-dessus la suite.
            if (!traverseFlottant && ex > 1 && a !== html && a !== document.body && !a.matches(".gx, .gx-m, .app, .ech, tr, tbody, thead, table")) {
              const bord = parseFloat(s.borderTopWidth) + parseFloat(s.borderBottomWidth) + parseFloat(s.borderLeftWidth) + parseFloat(s.borderRightWidth) > 0;
              const fond = s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent";
              if ((bord || fond) && b.right - b.left > 40 && b.bottom - b.top > 20) noter("déborde", axe, a, f, rect, ex), (fait = true);
            }
          } else if (ex > 1) {
            if (/hidden|clip/.test(ov)) {
              const ellipse = axe === "x" && s.textOverflow === "ellipsis" && f.texteBrut && (a === f.el || a.contains(f.el));
              noter(ellipse ? "troncature voulue" : "coupé", axe, a, f, rect, ex);
              fait = true;
            } else if (!voulu(a, axe)) {
              noter("défilement involontaire", axe, a, f, rect, ex);
              fait = true;
            } else {
              // Zone de défilement voulue : le contenu s'y atteint ; reste à savoir si la zone elle-même est visible.
              rect = { left: Math.max(rect.left, b.left), top: Math.max(rect.top, b.top), right: Math.min(rect.right, b.right), bottom: Math.min(rect.bottom, b.bottom) };
              if (rect.right - rect.left < 1 || rect.bottom - rect.top < 1) rect = b;
            }
          }
          a = suivant(a);
        }
        if (fait) break;
      }
    }
  }

  // Menu réduit : chaque entrée garde un nom accessible (title, aria-label ou texte visible).
  if (document.querySelector(".gx.k-reduit")) {
    for (const e of document.querySelectorAll(".gx-n a, .gx-n button")) {
      if (!visible(e)) continue;
      const nom = (e.getAttribute("aria-label") || e.getAttribute("title") || e.innerText || "").trim();
      if (!nom) noter("sans nom", "-", e, { texte: e.getAttribute("href") || e.outerHTML.slice(0, 60) }, e.getBoundingClientRect(), 0);
    }
    // Icônes alignées : même centre horizontal pour toutes les entrées du menu réduit.
    const centres = [...document.querySelectorAll(".gx-n > a, .gx-n .gx-nb a")].filter(visible).map((a) => {
      const i = a.querySelector("svg, i, img") || a;
      const r = i.getBoundingClientRect();
      return { a, c: r.left + r.width / 2 };
    });
    if (centres.length) {
      const ref = centres.map((x) => x.c).sort((p, q) => p - q)[Math.floor(centres.length / 2)];
      for (const x of centres) if (Math.abs(x.c - ref) > 1.5) noter("icône décalée", "x", x.a, { texte: nomDe(x.a) }, x.a.getBoundingClientRect(), Math.abs(x.c - ref));
    }
  }
  const squelettes = [...document.querySelectorAll(".k-pouls, .sq")].filter(visible).length;
  return { trouves: [...trouves.values()], squelettes, feuilles: feuilles.length };
}

// ─── Données de l'essai ───────────────────────────────────────────────────────────────────────────────────────
const SERVICES_EN_PLUS = ["base", "celery_worker", "celery_beat", "web_front", "admin_front", "nginx", "redis"];

function preparerProjet(portSonde) {
  mkdirSync(join(dossier, "infra"));
  writeFileSync(join(dossier, "api.sh"), "mkdir -p /www && echo ok > /www/health && httpd -f -p 8080 -h /www\n");
  const dormeur = (n) => `  ${n}:\n    image: busybox:1.37.0\n    command: [sleep, "86400"]\n`;
  writeFileSync(
    compose[0],
    `name: ${PROJET_COMPOSE}
services:
  api_core:
    image: busybox:1.37.0
    command: [sh, /app.sh]
    ports: ["127.0.0.1:${portSonde}:8080"]
    volumes: ["../api.sh:/app.sh:ro"]
  base:
    image: postgres:16.14-alpine
    environment: {POSTGRES_USER: app, POSTGRES_PASSWORD: essai-coupures, POSTGRES_DB: app}
${["api_payment", ...SERVICES_EN_PLUS.filter((s) => s !== "base")].map(dormeur).join("")}`,
  );
  writeFileSync(compose[1], "services:\n  api_payment:\n    restart: unless-stopped\n");
  const exemple = readFileSync(join(CONSOLE, "..", "exemples", "kaloum-shop.kantama.yaml"), "utf-8");
  let m = exemple.replace(/https:\/\/api\.kaloumshop\.com\/(payment\/)?health/g, `http://127.0.0.1:${portSonde}/health`).replace(/^  name: kaloum-shop$/m, `  name: ${PROJET}`);
  const enPlus = SERVICES_EN_PLUS.map((s) => `  - name: ${s}\n    kind: compose\n    compose: [infra/docker-compose.yml, infra/docker-compose.prod.yml]\n`).join("");
  m = m.replace(/\nactions:\n/, `\n${enPlus}\nactions:\n`);
  m += `
backups:
  - {name: base, kind: postgres, service: base, database: app, user: app, every: 24h, keep: 5, check: "select count(*) from commandes"}
jobs:
  - {name: export, label: Export comptable, every: 1h, grace: 10m}
  - {name: relances, label: Relances des paniers abandonnés, cron: "0 7 * * *", grace: 30m}
  - {name: purge, label: Purge des sessions expirées, every: 15m, grace: 5m}
# Lots N8 et N10 : un fichier de configuration (lecture seule, dans le dossier de l'essai) et un enregistrement DNS attendu dont
# le résolveur déclaré ne répond pas (port local fermé) : la page DNS montre un écart, rien ne part vers un vrai DNS.
config_files:
  - {id: securite, label: En-têtes de sécurité, path: ${JSON.stringify(join(dossier, "securite.conf").replace(/\\/g, "/"))}}
dns:
  resolver: 127.0.0.1:18997
  records:
    - {name: exemple.test, type: MX, expect: [mx.exemple.test]}
connectors:
  - {name: dns, provider: cloudflare, token: CF_TOKEN, zones: [exemple.com]}
  - {name: depot, provider: github, token: GH_TOKEN, repo: vous/projet, workflows: [deploy.yml]}
  - {name: mobile, provider: eas, token: EXPO_TOKEN, app: 1f0c2d3e-4a5b-6c7d-8e9f-0a1b2c3d4e5f}
`;
  writeFileSync(join(dossier, "securite.conf"), "add_header X-Frame-Options DENY always;\n");
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, m);
  if (!m.includes(`name: ${PROJET}`) || /kaloumshop/.test(m)) throw new Error("manifeste d'essai mal réécrit (nom suffixé ou adresse réelle)");
  return manifeste;
}

/** Signe l'ordre `id` DANS LA PAGE, avec l'authentificateur branché. */
async function signerDansPage(id) {
  const b = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const v = (x) => btoa(String.fromCharCode(...new Uint8Array(x))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const o = await (await fetch(`/v1/ordres/${encodeURIComponent(id)}`)).json();
  const c = await navigator.credentials.get({ publicKey: { challenge: b(o.defi), rpId: location.hostname, userVerification: "required" } });
  const r = c.response;
  const credential = {
    id: c.id, rawId: v(c.rawId), type: c.type, clientExtensionResults: {},
    response: { clientDataJSON: v(r.clientDataJSON), authenticatorData: v(r.authenticatorData), signature: v(r.signature), userHandle: r.userHandle ? v(r.userHandle) : null },
  };
  const rep = await fetch(`/v1/ordres/${encodeURIComponent(id)}/approbations`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ credential }) });
  return { statut: rep.status, corps: await rep.json() };
}

// Compteur des requêtes en vol et relevé des sauts de mise en page, posés avant tout script de la page.
const SONDE_PAGE = `(() => {
  window.__kf = 0;
  const f = window.fetch;
  window.fetch = function (...a) { window.__kf++; return f.apply(this, a).finally(() => { window.__kf--; }); };
  window.__ks = [];
  const nom = (n) => { if (!n || n.nodeType !== 1) return n && n.nodeName || '?'; return n.tagName.toLowerCase() + (n.classList.length ? '.' + [...n.classList].slice(0, 3).join('.') : ''); };
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__ks.push({ v: e.value, t: e.startTime, s: (e.sources || []).map((s) => nom(s.node) + ' ' + Math.round(s.previousRect.height) + '→' + Math.round(s.currentRect.height) + ' px, y ' + Math.round(s.previousRect.y) + '→' + Math.round(s.currentRect.y)) }); }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
})()`;

let nav;
let agent;
const inventaire = { essai: new Date().toISOString(), projet: PROJET, combos: COMBOS.map((c) => c.nom), pages: PAGES, entrees: [], squelettes: [], sauts: [], instables: [], erreurs: [] };
const reference = REFERENCE ? JSON.parse(readFileSync(resolve(REFERENCE), "utf-8")) : null;

async function main() {
  if ((docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim()) {
    throw new Error(`le projet compose « ${PROJET_COMPOSE} » existe déjà : essai annulé pour ne pas y toucher`);
  }
  etape(`Projet compose d'essai « ${PROJET_COMPOSE} » (9 services, dont une vraie base PostgreSQL), manifeste d'exemple complété`);
  const portSonde = await portAuHasard();
  const manifeste = preparerProjet(portSonde);
  const up = docker("compose", ...composeArgs, "up", "-d", "--quiet-pull");
  if (up.status !== 0) throw new Error(up.stderr);
  await jusqua(() => docker("compose", ...composeArgs, "exec", "-T", "base", "pg_isready", "-h", "127.0.0.1", "-U", "app", "-q").status === 0, 90000, 500, "base prête");
  const sql = docker("compose", ...composeArgs, "exec", "-T", "base", "psql", "-U", "app", "-d", "app", "-v", "ON_ERROR_STOP=1", "-q", "-c",
    "create table commandes (id serial primary key, client text); insert into commandes (client) select 'client-' || g from generate_series(1, 400) g; create table produits (id serial primary key, nom text); insert into produits (nom) select 'produit ' || g from generate_series(1, 60) g;");
  if (sql.status !== 0) throw new Error(sql.stderr);

  const central = await demarrerServeurs(BASE, { envCentral: { KANTAMA_SURVEILLANCE_S: "2" } });
  nav = await ouvrirNavigateur(join(CAPTURES, "parcours"));
  const { cdp, aller, voir, cliquer, remplir } = nav;
  // Aucun appel au navigateur ne peut bloquer l'essai : chacun a un délai, et une boîte de dialogue (confirm,
  // alert) est refermée aussitôt.
  const delai = (p, ms, quoi) => Promise.race([p, new Promise((_, ko) => setTimeout(() => ko(new Error(`délai dépassé : ${quoi}`)), ms))]);
  const ev = (js, ms = 20000) => delai(cdp.eval(js), ms, "évaluation dans la page");
  const envoyer = (m, params = {}, ms = 30000) => delai(cdp.envoyer(m, params), ms, m);
  cdp.ecouteurs.push((m) => {
    if (m.method === "Page.javascriptDialogOpening") cdp.envoyer("Page.handleJavaScriptDialog", { accept: false }).catch(() => undefined);
  });
  const api = (chemin, methode = "GET", corps) =>
    ev(`fetch(${JSON.stringify(chemin)}, { method: ${JSON.stringify(methode)}, headers: { 'Content-Type': 'application/json' }${corps ? `, body: ${JSON.stringify(JSON.stringify(corps))}` : ""} }).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);

  etape("Espace par passkey, agent enrôlé, approuvé et connecté, formule Entreprise");
  await aller("/inscription");
  await remplir("Adresse", ESPACE);
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "coupures@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => ev(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "ajout de serveur");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etatAgent = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etatAgent]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  etiquette = `label=kantama.restauration=${empreinte.replace(/ /g, "")}`;
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  const f = spawnSync(PY, [join(SERVEUR, "outils", "formule.py"), "changer", ESPACE, "entreprise", "--raison", "essai des coupures"], {
    cwd: SERVEUR, encoding: "utf-8", env: { ...process.env, KANTAMA_BASE_URL: `postgresql+asyncpg://kantama:kantama@127.0.0.1:5510/${BASE}`, PYTHONIOENCODING: "utf-8" },
  });
  if (f.status !== 0) throw new Error(f.stderr);
  const portProxy = await portAuHasard();
  // Aucun connecteur n'est lu (pas de jeton, et jamais de vraie plateforme dans un essai) ; proxy et réseau
  // propres à l'essai : le vrai kantama-proxy de la machine n'est jamais touché.
  agent = lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etatAgent, "--sondes", "5s", "--mesures", "5s",
    "--sauvegardes", "2s", "--derive", "3s", "--derive-confirmation", "1s", "--connecteurs", "0", "--proxy-nom", `kantama-proxy-${ESSAI}`, "--reseau", `kantama-${ESSAI}`,
    "--port-http", String(portProxy), "--port-https", "0"], { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  await jusqua(async () => {
    if (agent.exitCode !== null) throw new Error(`agent arrêté : ${agent.sortie.slice(-800)}`);
    return ev(`fetch('/v1/projets').then(r => r.json()).then(l => l.some(p => p.nom === ${JSON.stringify(PROJET)}))`);
  }, 40000, 500, "projet annoncé par l'agent");
  verifier(true, `agent connecté, projet « ${PROJET} » annoncé`);

  etape("Sauvegarde planifiée, puis essai de restauration signé et réussi");
  const sv = () => api(`/v1/projets/${PROJET}/sauvegardes`).then((r) => r.corps);
  await jusqua(async () => (await sv())?.historique?.some((l) => l.sorte !== "essai"), 90000, 1000, "première sauvegarde planifiée");
  const prep = await api("/v1/ordres/preparation", "POST", { projet: PROJET, env: "production", action: "core.backup.test", params: { backup: "base" } });
  if (prep.statut !== 201) throw new Error(`préparation de l'essai : ${prep.statut} ${JSON.stringify(prep.corps)}`);
  const sig = await ev(`(${signerDansPage.toString()})(${JSON.stringify(prep.corps.id)})`);
  if (sig.statut !== 200) throw new Error(`signature de l'essai : ${sig.statut} ${JSON.stringify(sig.corps)}`);
  const essai = await jusqua(async () => {
    const o = (await api(`/v1/ordres/${prep.corps.id}`)).corps;
    return ["succeeded", "failed", "refused"].includes(o?.statut) ? o : null;
  }, 180000, 1000, "essai de restauration exécuté");
  verifier(essai.statut === "succeeded", `essai de restauration réussi (${essai.statut})`);

  etape("Tâches planifiées : deux URL de signal, signaux de début et de fin");
  const taches = (await api(`/v1/projets/${PROJET}/taches`)).corps.taches;
  for (const t of taches.slice(0, 2)) {
    const u = (await api(`/v1/taches/${encodeURIComponent(t.id)}/url`, "POST")).corps.url;
    await fetch(`${u}/start`);
    await fetch(u, { method: "POST", body: "ok" });
  }
  verifier(taches.length === 3, "trois tâches déclarées, deux avec une URL de signal");

  etape("Dérive : référence prise, puis un redémarrage à la main ouvre un écart signé");
  const derive = () => api(`/v1/projets/${PROJET}/derive`).then((r) => r.corps);
  await jusqua(async () => (await derive())?.derniere_verification, 60000, 1000, "dérive surveillée");
  docker("restart", "-t", "0", `${PROJET_COMPOSE}-celery_worker-1`);
  const d = await jusqua(async () => { const x = await derive(); return x?.ouvertes?.length ? x : null; }, 60000, 1000, "dérive ouverte");
  verifier(d.ouvertes.length > 0 && d.images.length >= 6, `dérive ouverte, ${d.images.length} images en service`);

  etape("Erreurs : DSN créé, le SDK Sentry Python envoie une exception");
  const dsn = (await api(`/v1/projets/${PROJET}/erreurs/dsn`, "POST")).corps.dsn;
  const sdk = spawnSync(PY, ["-c", `import sentry_sdk
sentry_sdk.init(dsn=${JSON.stringify(dsn)}, environment="production", release="essai@1.0.0", default_integrations=False)
def rapprocher(reference):
    raise RuntimeError(f"paiement {reference} introuvable apres trois relances du prestataire de paiement mobile")
try:
    rapprocher("PAY-1042")
except Exception as e:
    sentry_sdk.capture_exception(e)
sentry_sdk.flush(10)`], { encoding: "utf-8", timeout: 30000 });
  verifier(sdk.status === 0, `le SDK Sentry a envoyé l'événement${sdk.status ? ` : ${sdk.stderr}` : ""}`);

  // ─── Parcours ───────────────────────────────────────────────────────────────────────────────────────────────
  await envoyer("Page.addScriptToEvaluateOnNewDocument", { source: SONDE_PAGE });
  mkdirSync(join(CAPTURES, "coupures"), { recursive: true });
  if (reference) mkdirSync(join(CAPTURES, "apres"), { recursive: true });

  const regler = async (c) => {
    await envoyer("Emulation.setDeviceMetricsOverride", { width: c.l, height: c.h, deviceScaleFactor: 1, mobile: c.mobile });
    await ev(`localStorage.setItem('kantama.theme', '${c.theme === "jour" ? "clair" : "sombre"}'); localStorage.setItem('kantama.menu', '${c.menu}')`);
  };
  const signature = () => ev(`(() => { const p = document.querySelector('.gx-pn, .ctt'); return JSON.stringify([document.readyState, window.__kf, [...document.querySelectorAll('.k-pouls')].filter((e) => e.getClientRects().length).length, document.body.innerText.length, p ? p.scrollHeight : document.body.scrollHeight]); })()`);
  const stabiliser = async (chemin) => {
    try {
      await jusqua(async () => {
        const a = await signature();
        await attendre(300);
        const b = await signature();
        const [etat, vol, pouls] = JSON.parse(a);
        return a === b && etat === "complete" && vol === 0 && pouls === 0;
      }, 12000, 50, `page stable ${chemin}`);
      return true;
    } catch {
      return false;
    }
  };
  const ouvrir = async (c, chemin) => {
    await envoyer("Page.navigate", { url: CONSOLE_URL + chemin });
    await jusqua(() => ev("document.readyState === 'complete'"), 30000, 150, `chargement ${chemin}`);
    // Thème et menu appliqués (le thème vient de localStorage au premier rendu).
    await jusqua(() => ev(`document.documentElement.classList.contains('clair') === ${c.theme === "jour"} && (${c.mobile || chemin.startsWith("/statut")} || !!document.querySelector('.gx') && !!document.querySelector('.gx.k-reduit') === ${c.menu === "reduit"})`), 15000, 150, `thème ${c.theme}, menu ${c.menu} sur ${chemin}`).catch(() => null);
  };

  // Capture d'un rectangle de la page, avec cadres de repère (rouge : qui coupe ; ambre : ce qui est coupé).
  const capturerZone = async (fichier, boite, feuille) => {
    await ev(`(() => {
      const mk = (b, c) => { const d = document.createElement('div'); d.className = '__kz'; Object.assign(d.style, { position: 'fixed', left: b.left + 'px', top: b.top + 'px', width: (b.right - b.left) + 'px', height: (b.bottom - b.top) + 'px', outline: '2px solid ' + c, outlineOffset: '1px', zIndex: 2147483647, pointerEvents: 'none' }); document.body.appendChild(d); };
      ${boite ? `mk(${JSON.stringify(boite)}, '#ff2d55');` : ""}
      ${feuille ? `mk(${JSON.stringify(feuille)}, '#ffb020');` : ""}
    })()`);
    const vp = await ev("({ w: innerWidth, h: innerHeight })");
    let clip = null;
    if (boite) {
      const m = 28;
      const x = Math.max(0, Math.min(boite.left, feuille?.left ?? boite.left) - m);
      const y = Math.max(0, Math.min(boite.top, feuille?.top ?? boite.top) - m);
      const r = Math.min(vp.w, Math.max(boite.right, feuille?.right ?? 0) + m);
      const b = Math.min(vp.h, Math.max(boite.bottom, feuille?.bottom ?? 0) + m);
      clip = { x, y, width: Math.max(240, r - x), height: Math.max(140, b - y), scale: 1 };
      clip.width = Math.min(clip.width, vp.w - clip.x);
      clip.height = Math.min(clip.height, vp.h - clip.y);
      // Zone hors de l'écran (un squelette sous le pli, au téléphone) : un clip de hauteur nulle ou négative ne
      // rend jamais la main (Page.captureScreenshot dépasse son délai, et les captures suivantes sortent vides).
      // On capture alors l'écran entier.
      if (!(clip.width >= 1 && clip.height >= 1)) clip = null;
    }
    const { data } = await envoyer("Page.captureScreenshot", { format: "png", ...(clip ? { clip } : {}) });
    writeFileSync(fichier, Buffer.from(data, "base64"));
    await ev("document.querySelectorAll('.__kz').forEach((d) => d.remove())");
  };
  // Ramène l'élément à l'écran (dans sa zone de défilement) et renvoie sa boîte.
  const amener = (selecteur) => ev(`(() => { try { const e = document.querySelector(${JSON.stringify(selecteur)}); if (!e) return null; e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const b = e.getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom }; } catch { return null; } })()`);

  let n = 0;
  const vus = new Map();
  const enregistrer = async (c, chemin, t, phase) => {
    if (t.cat === "troncature voulue") return;
    const cle = `${phase}|${chemin.replace(PROJET, "<projet>")}|${t.cle}`;
    const deja = vus.get(cle);
    if (deja) return void deja.combos.push(c.nom);
    const id = `${String(++n).padStart(3, "0")}`;
    const e = { id, phase, page: chemin.replace(PROJET, "<projet>"), combo: c.nom, combos: [c.nom], ...t };
    vus.set(cle, e);
    inventaire.entrees.push(e);
    const nomFichier = `${id}-${phase}-${c.nom}-${(chemin.replace(/^\/projets\/[^/]+/, "projet").replace(/\//g, "_") || "accueil").slice(0, 40)}.png`;
    let boite = t.boite;
    if (t.selecteur !== "fenêtre" && phase === "page") boite = (await amener(t.selecteur)) ?? boite;
    await capturerZone(join(CAPTURES, "coupures", nomFichier), t.selecteur === "fenêtre" ? null : boite, t.feuille);
    e.capture = `coupures/${nomFichier}`;
  };
  const resume = (t) => `${t.cat} (${t.axe}) ${t.selecteur} : ${t.nb} élément(s), ${t.exces} px${t.exemples.length ? ` « ${t.exemples.join(" » « ")} »` : ""}`;

  for (const c of COMBOS) {
    etape(`Pages, ${c.nom} (${c.l}×${c.h}, thème ${c.theme}${c.mobile ? "" : `, menu ${c.menu === "reduit" ? "réduit" : "déplié"}`})`);
    await regler(c);
    for (const chemin of PAGES) {
      try {
      await ouvrir(c, chemin);
      if (!(await stabiliser(chemin))) inventaire.instables.push(`${c.nom} ${chemin}`);
      const r = await ev(`(${cribler.toString()})()`);
      const fautes = r.trouves.filter((t) => t.cat !== "troncature voulue");
      for (const t of fautes) await enregistrer(c, chemin, t, "page");
      console.log(`    ${chemin.padEnd(40)} ${fautes.length ? `${fautes.length} coupure(s)` : "aucune coupure"}${fautes.length ? `\n      - ${fautes.map(resume).join("\n      - ")}` : ""}`);
      // Après correction : chaque coupure de l'inventaire de référence est recapturée au même endroit.
      if (reference) {
        for (const e of reference.entrees.filter((x) => x.phase === "page" && x.combo === c.nom && x.page === chemin.replace(PROJET, "<projet>"))) {
          const b = e.selecteur === "fenêtre" ? null : await amener(e.selecteur);
          const encore = fautes.find((t) => t.cle === `${e.cat}|${e.axe}|${e.selecteur}`);
          await capturerZone(join(CAPTURES, "apres", `${e.id}.png`), b ?? null, encore?.feuille ?? null);
        }
      }
      } catch (e) {
        inventaire.erreurs.push(`${c.nom} ${chemin} : ${e.message}`);
        console.log(`    ${chemin.padEnd(40)} ERREUR ${e.message}`);
      }
    }
    writeFileSync(join(CAPTURES, "inventaire.json"), JSON.stringify(inventaire, null, 2));
  }

  if (!SANS_SQUELETTES) {
    // ─── Squelettes : réponses du central retenues, palier par palier ────────────────────────────────────────
    const retenues = [];
    let retenir = false;
    let derniere = 0;
    cdp.ecouteurs.push((m) => {
      if (m.method !== "Fetch.requestPaused") return;
      if (retenir) retenues.push(m.params.requestId), (derniere = Date.now());
      else cdp.envoyer("Fetch.continueRequest", { requestId: m.params.requestId }).catch(() => undefined);
    });
    const relacher = async () => {
      for (const id of retenues.splice(0)) await envoyer("Fetch.continueRequest", { requestId: id }).catch(() => undefined);
    };
    if (CAPTURES_SQUELETTES) mkdirSync(join(CAPTURES, "squelettes"), { recursive: true });
    await envoyer("Fetch.enable", { patterns: [{ urlPattern: `${CONSOLE_URL}/v1/*`, requestStage: "Request" }] });
    for (const c of COMBOS_SQUELETTES) {
      etape(`Squelettes, ${c.nom} : réponses du central retenues, crible à chaque palier, saut mesuré à l'arrivée`);
      await regler(c);
      for (const chemin of PAGES) {
        try {
        retenir = true;
        await envoyer("Page.navigate", { url: CONSOLE_URL + chemin });
        let paliers = 0;
        let debut = null;
        let coupures = 0;
        for (; paliers < 5; paliers++) {
          // Palier : des réponses retenues, et plus aucune nouvelle demande depuis 400 ms.
          const ok = await jusqua(() => retenues.length > 0 && Date.now() - derniere > 400, paliers ? 2500 : 15000, 50, "palier").catch(() => false);
          if (!ok) break;
          await jusqua(() => ev("document.readyState !== 'loading'"), 10000, 100, "document").catch(() => null);
          const r = await ev(`(${cribler.toString()})()`).catch(() => ({ trouves: [], squelettes: 0 }));
          const fautes = r.trouves.filter((t) => t.cat !== "troncature voulue");
          coupures += fautes.length;
          for (const t of fautes) await enregistrer(c, chemin, t, "squelette");
          if (r.squelettes) inventaire.squelettes.push({ combo: c.nom, page: chemin.replace(PROJET, "<projet>"), palier: paliers, squelettes: r.squelettes, coupures: fautes.length });
          if (CAPTURES_SQUELETTES) await capturerZone(join(CAPTURES, "squelettes", `${c.nom}-${(chemin.replace(/^\/projets\/[^/]+/, "projet").replace(/\//g, "_") || "accueil").slice(0, 40)}-${paliers}.png`), null, null);
          if (debut === null) debut = await ev("performance.now()");
          await relacher();
        }
        retenir = false;
        await relacher();
        await stabiliser(chemin);
        if (CAPTURES_SQUELETTES) await capturerZone(join(CAPTURES, "squelettes", `${c.nom}-${(chemin.replace(/^\/projets\/[^/]+/, "projet").replace(/\//g, "_") || "accueil").slice(0, 40)}-fin.png`), null, null);
        const sauts = debut === null ? [] : await ev(`(window.__ks || []).filter((e) => e.t >= ${debut})`);
        const cls = sauts.reduce((s, e) => s + e.v, 0);
        if (cls > 0.01) inventaire.sauts.push({ combo: c.nom, page: chemin.replace(PROJET, "<projet>"), cls: Math.round(cls * 1000) / 1000, sources: sauts.flatMap((e) => e.s).slice(0, 6) });
        console.log(`    ${chemin.padEnd(40)} paliers=${paliers} coupures=${coupures} saut=${cls.toFixed(3)}`);
        } catch (e) {
          retenir = false;
          await relacher();
          inventaire.erreurs.push(`squelettes ${c.nom} ${chemin} : ${e.message}`);
          console.log(`    ${chemin.padEnd(40)} ERREUR ${e.message}`);
        }
      }
      writeFileSync(join(CAPTURES, "inventaire.json"), JSON.stringify(inventaire, null, 2));
    }
    await envoyer("Fetch.disable");
  }

  // ─── Bilan ──────────────────────────────────────────────────────────────────────────────────────────────────
  const pages = inventaire.entrees.filter((e) => e.phase === "page");
  const sq = inventaire.entrees.filter((e) => e.phase === "squelette");
  inventaire.total = { coupures: inventaire.entrees.length, occurrences: inventaire.entrees.reduce((s, e) => s + e.combos.length, 0), pages: pages.length, squelettes: sq.length, sauts: inventaire.sauts.length };
  writeFileSync(join(CAPTURES, "inventaire.json"), JSON.stringify(inventaire, null, 2));
  etape("Inventaire");
  for (const e of inventaire.entrees) console.log(`  ${e.id} [${e.phase}] ${e.page} · ${e.combos.length} combinaison(s) dont ${e.combo} · ${resume(e)}`);
  for (const s of inventaire.sauts) console.log(`  saut ${s.cls} · ${s.combo} ${s.page} · ${s.sources.join(" ; ")}`);
  verifier(inventaire.erreurs.length === 0, `chaque page visitée sans erreur${inventaire.erreurs.length ? ` (${inventaire.erreurs.join(" ; ")})` : ""}`);
  if (inventaire.instables.length) console.log(`  pages jamais stabilisées : ${inventaire.instables.join(", ")}`);
  verifier(pages.length === 0, `aucune coupure sur les pages (${pages.length} trouvée(s), ${pages.reduce((s, e) => s + e.combos.length, 0)} occurrence(s))`);
  if (!SANS_SQUELETTES) {
    verifier(sq.length === 0, `aucune coupure sur les squelettes (${sq.length} trouvée(s))`);
    verifier(inventaire.sauts.length === 0, `aucun saut de mise en page à l'arrivée des données (${inventaire.sauts.length} page(s) au-dessus de 0,01)`);
  }

  if (reference) {
    etape("Planches avant / après");
    mkdirSync(join(CAPTURES, "planches"), { recursive: true });
    const dossierAvant = resolve(REFERENCE, "..");
    await envoyer("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const e of reference.entrees.filter((x) => x.capture)) {
      const avant = join(dossierAvant, e.capture);
      const apres = join(CAPTURES, "apres", `${e.id}.png`);
      if (!existsSync(avant)) continue;
      const html = join(CAPTURES, "planches", `${e.id}.html`);
      const echapper = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
      writeFileSync(html, `<!doctype html><meta charset="utf-8"><body style="margin:0;padding:24px;background:#111;color:#eee;font:14px system-ui">
<p style="margin:0 0 6px;font-weight:600">${echapper(e.id)} · ${echapper(e.page)} · ${echapper(e.combo)} · ${echapper(e.cat)} (${echapper(e.axe)})</p>
<p style="margin:0 0 14px;color:#aaa;font:12px ui-monospace,monospace">${echapper(e.selecteur)}</p>
<div style="display:flex;gap:24px;align-items:flex-start">
<figure style="margin:0"><figcaption style="margin-bottom:6px;color:#ff6b81">Avant</figcaption><img src="${pathToFileURL(avant).href}" style="max-width:740px;border:1px solid #333"></figure>
<figure style="margin:0"><figcaption style="margin-bottom:6px;color:#7ee2a8">Après</figcaption>${existsSync(apres) ? `<img src="${pathToFileURL(apres).href}" style="max-width:740px;border:1px solid #333">` : "<p>page non revisitée</p>"}</figure>
</div></body>`);
      await envoyer("Page.navigate", { url: pathToFileURL(html).href });
      await jusqua(() => ev("document.readyState === 'complete' && [...document.images].every((i) => i.complete)"), 10000, 100, "planche");
      const { data } = await envoyer("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      writeFileSync(join(CAPTURES, "planches", `${e.id}.png`), Buffer.from(data, "base64"));
      rmSync(html);
    }
    console.log(`  planches : ${join(CAPTURES, "planches")}`);
  }
  if (nav.erreursConsole.length) console.log(`  console du navigateur : ${nav.erreursConsole.slice(-5).join(" | ").slice(0, 1500)}`);
}

try {
  await main();
} catch (e) {
  verifier(false, e.message);
  if (nav) await nav.diagnostic();
  for (const p of enfants) if (/agent/.test(p.spawnargs.join(" "))) console.error(`--- ${p.spawnargs.slice(1, 3).join(" ")}\n${p.sortie.slice(-2000)}`);
} finally {
  agent?.kill();
  await attendre(300);
  docker("compose", ...composeArgs, "down", "-v", "-t", "0", "--remove-orphans");
  for (const id of (docker("ps", "-aq", "--filter", etiquette).stdout || "").split(/\s+/).filter(Boolean)) docker("rm", "-f", id);
  for (const id of (docker("ps", "-aq", "--filter", `label=kantama.projet=${PROJET}`).stdout || "").split(/\s+/).filter(Boolean)) docker("rm", "-f", id);
  docker("rm", "-f", `kantama-proxy-${ESSAI}`);
  docker("network", "rm", `kantama-${ESSAI}`);
  docker("volume", "rm", `kantama-proxy-${ESSAI}-config`);
  const restes = (docker("ps", "-aq", "--filter", `label=com.docker.compose.project=${PROJET_COMPOSE}`).stdout || "").trim();
  verifier(restes === "", "projet compose d'essai retiré");
  terminer();
}
