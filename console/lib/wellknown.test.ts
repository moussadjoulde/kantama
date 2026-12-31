// Essais des fichiers .well-known de l'app mobile (node --test).
import assert from "node:assert/strict";
import { test } from "node:test";
import { aasa, assetlinks, empreintes, origineAndroid } from "./wellknown.ts";

const SHA = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0").toUpperCase()).join(":");

test("apple-app-site-association : passkeys et liens de liaison pour <team>.<bundle>", () => {
  assert.deepEqual(aasa({ KANTAMA_APPLE_TEAM_ID: "AB12CD34EF", KANTAMA_IOS_BUNDLE_ID: "com.kantama.mobile" }), {
    webcredentials: { apps: ["AB12CD34EF.com.kantama.mobile"] },
    applinks: { details: [{ appIDs: ["AB12CD34EF.com.kantama.mobile"], components: [{ "/": "/lier", comment: "Liaison d'un téléphone (QR de la console)" }, { "/": "/lier/*" }] }] },
  });
  for (const env of [{}, { KANTAMA_APPLE_TEAM_ID: "AB12CD34EF" }, { KANTAMA_APPLE_TEAM_ID: "court", KANTAMA_IOS_BUNDLE_ID: "com.k.m" }, { KANTAMA_APPLE_TEAM_ID: "AB12CD34EF", KANTAMA_IOS_BUNDLE_ID: "sans-point" }]) {
    assert.equal(aasa(env), null, JSON.stringify(env));
  }
});

test("assetlinks.json : paquet, empreintes du certificat, deux relations", () => {
  const l = assetlinks({ KANTAMA_ANDROID_PACKAGE: "com.kantama.mobile", KANTAMA_ANDROID_SHA256: `${SHA.toLowerCase()}, ${SHA}` });
  assert.deepEqual(l, [
    {
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name: "com.kantama.mobile", sha256_cert_fingerprints: [SHA, SHA] },
    },
  ]);
  assert.equal(assetlinks({ KANTAMA_ANDROID_PACKAGE: "com.kantama.mobile" }), null);
  assert.equal(assetlinks({ KANTAMA_ANDROID_PACKAGE: "com.kantama.mobile", KANTAMA_ANDROID_SHA256: `${SHA},AB:CD` }), null, "une empreinte mal formée invalide tout");
  assert.equal(assetlinks({ KANTAMA_ANDROID_PACKAGE: "1com", KANTAMA_ANDROID_SHA256: SHA }), null);
  assert.equal(empreintes(""), null);
});

test("origine Android = android:apk-key-hash:<base64url du SHA-256>, comme le central (config.origine_android)", () => {
  assert.equal(origineAndroid(SHA), `android:apk-key-hash:${Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("base64url")}`);
  assert.throws(() => origineAndroid("AB:CD"));
});
