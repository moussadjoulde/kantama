// Essai du lot N10 (DNS attendus), DANS UN VRAI NAVIGATEUR :
//   console + central + Chrome (passkey virtuelle) + VRAI agent dont le kantama.yaml déclare des enregistrements attendus et un
//   résolveur : un FAUX serveur DNS local (UDP, port libre 18000-18999) écrit ici, qui répond A, MX et TXT pour une zone
//   d'essai (.test). Aucune requête ne part vers un vrai DNS.
//
//   pnpm build && node outils/dns_navigateur.mjs AGENT DOSSIER_CAPTURES
//
// Parcours : espace par passkey, agent enrôlé ; page DNS : trois enregistrements conformes ; le faux DNS change (le site sort
// des plages, un MX disparaît) : « Actualiser » → deux écarts, deux alertes « dns » ; il revient : les alertes se ferment.

import { createSocket } from "node:dgram";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { AIDES, PY, SUFFIXE, attendre, demarrerServeurs, etape, jusqua, lancer, ouvrirNavigateur, suffixer, terminer, verifier } from "./commun.mjs";

const [AGENT, CAPTURES] = process.argv.slice(2).map((p) => p && resolve(p));
if (!AGENT || !CAPTURES) {
  console.error("usage : node outils/dns_navigateur.mjs AGENT DOSSIER_CAPTURES");
  process.exit(2);
}
const ESSAI = SUFFIXE || "nav";
const BASE = suffixer("kantama_dns");
const PROJET = "essai-dns";
const dossier = mkdtempSync(join(tmpdir(), "kantama-dns-nav-"));

// ── Faux serveur DNS (RFC 1035, le strict nécessaire : une question, réponses A / MX / TXT, NXDOMAIN sinon) ──
const zone = {
  "boutique.test A": ["188.114.97.2"],
  "boutique.test MX": [[10, "route1.mx.exemple.test"], [20, "route2.mx.exemple.test"]],
  "boutique.test TXT": ["v=spf1 include:_spf.exemple.test ~all"],
};
const TYPES = { 1: "A", 15: "MX", 16: "TXT", 28: "AAAA" };
const nomEnc = (n) => Buffer.concat([...n.split(".").map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
const questions = [];
function repondre(q) {
  let i = 12;
  const labels = [];
  while (q[i] !== 0) {
    labels.push(q.subarray(i + 1, i + 1 + q[i]).toString());
    i += q[i] + 1;
  }
  const finQ = i + 5;
  const nom = labels.join(".").toLowerCase();
  const type = TYPES[q.readUInt16BE(i + 1)] ?? "?";
  questions.push(`${nom} ${type}`);
  const valeurs = zone[`${nom} ${type}`];
  const rdata = (valeurs ?? []).map((v) => {
    if (type === "A") return Buffer.from(v.split(".").map(Number));
    if (type === "MX") return Buffer.concat([Buffer.from([v[0] >> 8, v[0] & 255]), nomEnc(v[1])]);
    return Buffer.concat([Buffer.from([Buffer.byteLength(v)]), Buffer.from(v)]);
  });
  const tete = Buffer.alloc(12);
  q.copy(tete, 0, 0, 2);
  tete.writeUInt16BE(valeurs ? 0x8180 : zone[`${nom} A`] || zone[`${nom} MX`] ? 0x8180 : 0x8183, 2); // NOERROR, ou NXDOMAIN
  tete.writeUInt16BE(1, 4);
  tete.writeUInt16BE(rdata.length, 6);
  const reponses = rdata.map((r) => {
    const rr = Buffer.alloc(12);
    rr.writeUInt16BE(0xc00c, 0);
    rr.writeUInt16BE(q.readUInt16BE(i + 1), 2);
    rr.writeUInt16BE(1, 4);
    rr.writeUInt32BE(0, 6);
    rr.writeUInt16BE(r.length, 10);
    return Buffer.concat([rr, r]);
  });
  return Buffer.concat([tete, q.subarray(12, finQ), ...reponses]);
}
const serveurDNS = createSocket("udp4");
serveurDNS.on("message", (m, info) => serveurDNS.send(repondre(m), info.port, info.address));

function nettoyer() {
  serveurDNS.close();
  spawnSync(PY, ["-c", `import asyncio, asyncpg
async def m():
    a = await asyncpg.connect("postgresql://kantama:kantama@127.0.0.1:5510/kantama")
    await a.execute("DROP DATABASE IF EXISTS ${BASE} WITH (FORCE)")
    await a.close()
asyncio.run(m())`]);
}

let nav;
async function main() {
  etape("Faux DNS local, central, console, navigateur");
  const port = await new Promise((ok, ko) => {
    const essayer = (p) => {
      serveurDNS.once("error", () => (p < 18999 ? essayer(p + 1) : ko(new Error("aucun port UDP libre"))));
      serveurDNS.bind(p, "127.0.0.1", () => ok(p));
    };
    essayer(18000 + Math.floor(Math.random() * 900));
  });
  verifier(true, `faux DNS sur 127.0.0.1:${port} (UDP)`);
  const manifeste = join(dossier, "kantama.yaml");
  writeFileSync(manifeste, `version: 1
project: {name: ${PROJET}, label: Essai DNS}
environments: [production]
dns:
  resolver: 127.0.0.1:${port}
  records:
    - {name: boutique.test, type: A, within: [188.114.96.0/20]}
    - {name: boutique.test, type: MX, expect: [route1.mx.exemple.test, route2.mx.exemple.test]}
    - {name: boutique.test, type: TXT, contains: "v=spf1 include:_spf.exemple.test"}
`);
  const central = await demarrerServeurs(BASE, { journal: process.env.KANTAMA_DEBUG ? "info" : "warning" });
  nav = await ouvrirNavigateur(CAPTURES);
  const { cdp, capturer, aller, voir, cliquer, remplir } = nav;
  const ev = (js) => cdp.eval(js);
  const api = (chemin) => ev(`fetch(${JSON.stringify(chemin)}).then(async (r) => ({ statut: r.status, corps: await r.json().catch(() => null) }))`);

  etape("Espace par passkey, agent enrôlé et connecté");
  await aller("/inscription");
  await remplir("Adresse", "dns");
  await remplir("Votre nom", "Ibrahima D.");
  await remplir("E-mail", "dns@exemple.com");
  await remplir("Nom de cet appareil", "PC HP");
  await cliquer("Créer ma passkey");
  await jusqua(() => ev("location.pathname === '/agents'"), 20000, 250, "arrivée sur /agents");
  await jusqua(() => ev(`(${AIDES}, /\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/.test(document.body.innerText) || window.__k.cliquerZone(${JSON.stringify("Ajouter un serveur|Générer|Nouveau code|Créer un code")}))`), 20000, 250, "parcours d'ajout de serveur ouvert");
  const code = await jusqua(() => ev("(document.body.innerText.match(/\\b[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}\\b/) || [])[0]"), 15000, 250, "code d'enrôlement");
  const etat = join(dossier, "agent");
  const enrol = lancer(AGENT, ["agent", "enroler", "--central", central, "--code", code, "--dossier", etat]);
  const empreinte = await jusqua(() => (enrol.sortie.match(/Empreinte de cet agent : ([0-9a-f ]{19})/) || [])[1], 20000, 200, "empreinte");
  await voir(empreinte.split(" ")[0]);
  await remplir("mpreinte", empreinte);
  await cliquer("Approuver");
  await jusqua(() => enrol.exitCode === 0, 30000, 250, "fin de l'enrôlement");
  lancer(AGENT, ["agent", "connecter", "--central", central, "--manifeste", manifeste, "--dossier", etat, "--mesures", "0", "--sondes", "0", "--sauvegardes", "0",
    "--connecteurs", "0", "--derive", "0", "--securite", "0", "--port-http", "0", "--port-https", "0"], { env: { ...process.env, KANTAMA_ESSAI: ESSAI } });
  const v = await jusqua(async () => (await api(`/v1/projets/${PROJET}/dns`)).corps?.releve ?? null, 60000, 1000, "relevé DNS reçu");
  verifier(v.records.length === 3 && v.records.every((e) => e.ok) && v.resolver === `127.0.0.1:${port}`, `trois enregistrements conformes, résolus par l'agent (${questions.length} questions reçues par le faux DNS)`);
  verifier(questions.every((q) => q.startsWith("boutique.test ")), "seuls les noms déclarés sont demandés au DNS");

  etape("Page DNS : conforme");
  await aller(`/projets/${PROJET}/dns`);
  await voir("tous conformes");
  await voir("dans 188.114.96.0/20");
  await capturer("dns-conforme");

  etape("Écarts : le site sort des plages, un MX disparaît → Actualiser → deux alertes « dns »");
  zone["boutique.test A"] = ["5.75.1.2"];
  zone["boutique.test MX"] = [[10, "route1.mx.exemple.test"]];
  await cliquer("^Actualiser");
  await voir("2 écarts", 30000);
  await voir("hors des plages : 5.75.1.2");
  await voir("manque route2.mx.exemple.test");
  await capturer("dns-ecarts");
  const actives = async () => ((await api("/v1/alertes")).corps?.alertes ?? []).filter((a) => a.regle === "dns" && a.etat !== "resolue");
  await jusqua(async () => (await actives()).length === 2, 30000, 1000, "deux alertes dns");
  verifier(true, "deux alertes « dns » ouvertes (A hors des plages, MX manquant)");

  etape("Retour à la normale : les alertes se ferment");
  zone["boutique.test A"] = ["188.114.96.2"];
  zone["boutique.test MX"] = [[10, "route1.mx.exemple.test"], [20, "route2.mx.exemple.test"]];
  await cliquer("^Actualiser");
  await voir("tous conformes", 30000);
  await jusqua(async () => (await actives()).length === 0, 30000, 1000, "alertes fermées");
  verifier(true, "alertes fermées à la première résolution conforme");
}

main()
  .catch(async (e) => {
    console.error(`\nÉCHEC : ${e.message}`);
    if (nav) await nav.diagnostic();
    verifier(false, e.message);
  })
  .finally(async () => {
    await attendre(300);
    nettoyer();
    terminer();
  });
