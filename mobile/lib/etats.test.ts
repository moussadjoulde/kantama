// Essais (node --test) : appui maintenu, phases d'un ordre, QR de liaison, couche client du téléphone
// (contre un central simulé en mémoire ; le vrai central est essayé par console/outils/mobile_navigateur.mjs).

import assert from "node:assert/strict";
import { test } from "node:test";
import { PasskeyLogicielle } from "../outils/passkey-logicielle.ts";
import { Client, ErreurApi, lierTelephone, relire, signerOrdre } from "./client.ts";
import { appuyer, atteint, DUREE_MAINTIEN_MS, nouveauMaintien, progression, relacher } from "./maintien.ts";
import { centralAccepte, lireLien, normaliserTicket } from "./lien.ts";
import { deB64, joindre, sha256, utf8, versB64 } from "./octets.ts";
import { nombreDemande, phase, sensible, verificationsEnAttente } from "./phase.ts";
import type { OrdreVue } from "./types.ts";

test("maintenir pour signer : 1,5 s pleines, relâcher avant annule tout", () => {
  assert.equal(DUREE_MAINTIEN_MS, 1500);
  let e = appuyer(nouveauMaintien(), 1000);
  assert.equal(progression(e, 1750), 0.5);
  const tot = relacher(e, 2400);
  assert.equal(tot.signer, false);
  assert.equal(progression(tot.etat, 2400), 0, "relâché trop tôt : la barre repart de zéro");
  e = appuyer(nouveauMaintien(), 5000);
  assert.equal(atteint(e, 6499).fait, false);
  e = atteint(e, 6500);
  assert.equal(e.fait, true);
  assert.equal(progression(e, 6500), 1);
  assert.equal(relacher(e, 7000).signer, true);
  assert.equal(progression(nouveauMaintien(), 9999), 0);
});

function ordre(o: Partial<OrdreVue>): OrdreVue {
  return {
    id: "ord_0123456789abcdef0123",
    projet: "kaloum-shop",
    env: "production",
    action: "escrow.release",
    statut: "draft",
    niveau: "double",
    requises: 2,
    signees: 0,
    signee_par_moi: false,
    signataires: [],
    octets: "",
    defi: null,
    cree_le: 1000,
    expire_le: 1300,
    transmis_le: null,
    recu: null,
    resultat: null,
    agent_id: "agt_x",
    assistant: null,
    refus: null,
    ...o,
  };
}

test("phases : relecture, attente du second appareil, exécution, exécuté, échec, expiré, refusé", () => {
  assert.equal(phase(ordre({}), 1100), "relecture");
  assert.equal(phase(ordre({}), 1300), "expire", "un brouillon échu ne se signe plus, même si le central ne l'a pas encore marqué");
  assert.equal(phase(ordre({ signee_par_moi: true, signees: 1 }), 1100), "attente");
  for (const s of ["waiting", "sent", "accepted"] as const) assert.equal(phase(ordre({ statut: s })), "execution");
  assert.equal(phase(ordre({ statut: "succeeded" })), "execute");
  assert.equal(phase(ordre({ statut: "failed" })), "echec");
  assert.equal(phase(ordre({ statut: "refused" })), "echec");
  assert.equal(phase(ordre({ statut: "expired" })), "expire");
  assert.equal(phase(ordre({ statut: "abandoned", refus: { par: "Pixel", passkey: "x", at: 1, signale: false } })), "refuse");
  assert.equal(phase(ordre({ statut: "abandoned" })), "abandonne");
});

test("sensible (maintien), nombre demandé, vérification du montant", () => {
  assert.equal(sensible(ordre({ niveau: "single" })), false);
  assert.equal(sensible(ordre({ niveau: "double" })), true);
  assert.equal(sensible(ordre({ niveau: "single", declaration: { id: "x", label: "x", level: "single", environments: [], params: [], irreversible: true } })), true);
  assert.equal(nombreDemande(ordre({ env: "production" })), true, "toujours le nombre en production");
  assert.equal(nombreDemande(ordre({ env: "staging" })), false);
  assert.equal(nombreDemande(ordre({ env: "staging", signataires: [{ passkey: "p", libelle: "PC HP", at: 1, moi: false }] })), true);
  const g = { param: "amount", libelle: "Montant", valeur: 1250000, unite: "GNF", raison: "seuil" };
  assert.deepEqual(verificationsEnAttente(ordre({ gardes: [g] })), ["amount"]);
  assert.deepEqual(verificationsEnAttente(ordre({ gardes: [{ ...g, verifie_le: 5 }] })), []);
});

test("QR de liaison : domaine de l'app, HTTPS, ticket ; saisie à la main", () => {
  const qr = `kantama://lier?c=${encodeURIComponent("https://kantama.kaloumshop.example")}&t=K7Q4-M2XP-9ABC`;
  assert.deepEqual(lireLien(qr, "kantama.kaloumshop.example"), { central: "https://kantama.kaloumshop.example", ticket: "K7Q4-M2XP-9ABC" });
  assert.deepEqual(lireLien(qr.replace("kantama://", "https://kantama.kaloumshop.example/"), "kantama.kaloumshop.example")?.ticket, "K7Q4-M2XP-9ABC");
  assert.equal(lireLien(qr, "autre.exemple.com"), null, "un QR vers un autre domaine est refusé");
  assert.equal(lireLien(qr.replace("https", "http"), "kantama.kaloumshop.example"), null, "http refusé hors essais");
  assert.equal(lireLien(qr.replace("t=K7Q4", "t=K0Q4"), "kantama.kaloumshop.example"), null, "alphabet du ticket");
  assert.equal(lireLien("https://pirate.exemple/lier?c=x&t=y", ""), null);
  assert.equal(centralAccepte("http://127.0.0.1:8190", "", true), "http://127.0.0.1:8190");
  assert.equal(centralAccepte("https://api.kantama.kaloumshop.example/", "kantama.kaloumshop.example"), "https://api.kantama.kaloumshop.example");
  assert.equal(centralAccepte("https://kantama.kaloumshop.example.pirate.io", "kantama.kaloumshop.example"), null);
  assert.equal(normaliserTicket(" k7q4 m2xp-9abc "), "K7Q4-M2XP-9ABC");
  assert.equal(normaliserTicket("K7Q4-M2XP"), null);
});

// ── Couche client contre un central simulé en mémoire ─────────────────────
type Rep = { status: number; corps: unknown };
function faux(routes: (methode: string, chemin: string, corps: Record<string, unknown> | undefined, entetes: Record<string, string>) => Rep) {
  const appels: { methode: string; chemin: string; corps: unknown; entetes: Record<string, string> }[] = [];
  const f = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    const chemin = url.replace("https://central.essai", "");
    const corps = init?.body ? JSON.parse(init.body) : undefined;
    appels.push({ methode: init?.method ?? "GET", chemin, corps, entetes: init?.headers ?? {} });
    const r = routes(init?.method ?? "GET", chemin, corps, init?.headers ?? {});
    return { status: r.status, ok: r.status < 300, text: async () => (r.corps === undefined ? "" : JSON.stringify(r.corps)) };
  };
  return { f, appels };
}

test("liaison : scan, attente de l'approbation, passkey créée APRÈS l'approbation, session gardée", async () => {
  let etat = 0;
  const pk = new PasskeyLogicielle("android:apk-key-hash:S2FudGFtYS1lc3NhaS1jZXJ0aWZpY2F0LWFuZHJvaWQ");
  const { f, appels } = faux((m, chemin) => {
    if (chemin === "/v1/liaisons/scan") return { status: 200, corps: { liaison: "lia_1", secret: "s3cr3t", code: "382914", expire_le: 9e9, espace: "ibrahima", nom: "Ibrahima D." } };
    if (chemin === "/v1/liaisons/telephone/etat") {
      etat++;
      if (etat < 3) return { status: 200, corps: { etat: "scannee", code: "382914", expire_le: 9e9, approuvee_par: null } };
      return {
        status: 200,
        corps: {
          etat: "approuvee",
          code: "382914",
          expire_le: 9e9,
          approuvee_par: "PC HP",
          inscription: {
            defi_id: "d1",
            options: { challenge: versB64(new Uint8Array(32).fill(7)), rp: { id: "kantama.kaloumshop.example", name: "Kantama" }, user: { id: "dQ", name: "m@x", displayName: "M" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }] },
          },
        },
      };
    }
    if (chemin === "/v1/liaisons/telephone/verifier") return { status: 201, corps: { jeton: "jt", passkey: { id: pk.identifiant, libelle: "Pixel 9" }, utilisateur: { id: "u", nom: "M", espace: { id: "e", slug: "ibrahima", nom: "ibrahima" } }, rp_id: "kantama.kaloumshop.example" } };
    if (chemin === "/v1/moi") return { status: 200, corps: { id: "u" } };
    return { status: 404, corps: { detail: "?" } };
  });
  const c = new Client({ central: "https://central.essai/", fetch: f });
  let code = "";
  const fin = await lierTelephone(c, pk, { ticket: "K7Q4-M2XP-9ABC", libelle: "Pixel 9", plateforme: "android" }, { surCode: (s) => (code = s.code), attendre: async () => undefined });
  assert.equal(code, "382914");
  assert.equal(fin.jeton, "jt");
  assert.equal(c.jeton, "jt");
  const creation = appels.find((a) => a.chemin === "/v1/liaisons/telephone/verifier");
  assert.ok(creation, "passkey créée seulement une fois approuvée");
  assert.equal(appels.filter((a) => a.chemin === "/v1/liaisons/telephone/etat").length, 3);
  const cd = JSON.parse(new TextDecoder().decode(deB64(((creation.corps as { credential: { response: { clientDataJSON: string } } }).credential.response.clientDataJSON))));
  assert.equal(cd.origin, pk.origine);
  assert.ok(!appels.slice(0, -1).some((a) => a.entetes.Authorization), "aucune session pendant la liaison");
  await c.moi();
  assert.equal(appels.at(-1)?.entetes.Authorization, "Bearer jt");
});

test("liaison refusée dans la console : erreur, aucune passkey créée", async () => {
  const { f } = faux((m, chemin) =>
    chemin === "/v1/liaisons/scan" ? { status: 200, corps: { liaison: "l", secret: "s", code: "1", expire_le: 9 } } : { status: 200, corps: { etat: "refusee", code: "1", expire_le: 9, approuvee_par: null } },
  );
  let crees = 0;
  const auth = { creer: async () => (crees++, Promise.reject(new Error("jamais"))), signer: async () => Promise.reject(new Error("jamais")) };
  await assert.rejects(lierTelephone(new Client({ central: "https://central.essai", fetch: f }), auth, { ticket: "t", libelle: "x", plateforme: "ios" }), (e: unknown) => e instanceof ErreurApi && e.statut === 409);
  assert.equal(crees, 0);
});

test("signature : défi recalculé ici ; défi du central faux ou octets d'un autre ordre → rien n'est signé", async () => {
  const contenu = { v: 1, id: "ord_0123456789abcdef0123", agent: "a", project: "p", env: "production", action: "core.service.restart", params: { service: "api" }, issued_at: 1, expires_at: 301, nonce: "n" };
  const octets = versB64(utf8(JSON.stringify(contenu)));
  const defi = sha256(joindre(utf8("kantama/ordre/v1"), new Uint8Array([0]), deB64(octets)));
  const o = ordre({ octets, defi: versB64(defi), expire_le: 9e9 });
  const pk = new PasskeyLogicielle("https://kantama.kaloumshop.example");
  let recu: { credential: { response: { clientDataJSON: string } } } | null = null;
  const { f } = faux((m, chemin, corps) => {
    recu = corps as typeof recu;
    return { status: 200, corps: { ...o, statut: "waiting", signees: 1 } };
  });
  const c = new Client({ central: "https://central.essai", jeton: "jt", fetch: f });
  const r = relire(o);
  assert.equal(r.erreur, null);
  assert.equal((await signerOrdre(c, pk, r, "kantama.kaloumshop.example")).statut, "waiting");
  const cd = JSON.parse(new TextDecoder().decode(deB64(recu!.credential.response.clientDataJSON)));
  assert.equal(cd.challenge, versB64(defi));
  assert.equal(cd.type, "webauthn.get");

  const faussé = relire({ ...o, defi: versB64(new Uint8Array(32)) });
  assert.match(faussé.erreur ?? "", /ne correspond pas/);
  await assert.rejects(signerOrdre(c, pk, faussé, "kantama.kaloumshop.example"));
  assert.match(relire({ ...o, id: "ord_un_autre_ordre_000000" }).erreur ?? "", /pas ceux de cet ordre/);
  assert.match(relire({ ...o, octets: "e30" }).erreur ?? "", /illisible/);
});
