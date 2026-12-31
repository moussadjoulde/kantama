// Embarque lib/installer.sh (le vrai script, testable avec sh) dans lib/installer-script.ts, servi par /installer.sh.
//   node outils/installer.mjs
// Le test lib/telechargements.test.ts échoue si l'embarqué ne correspond plus au fichier : relancer cette commande.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const lib = join(dirname(fileURLToPath(import.meta.url)), "..", "lib");
const script = readFileSync(join(lib, "installer.sh"), "utf-8").replace(/\r\n/g, "\n");
writeFileSync(
  join(lib, "installer-script.ts"),
  "// GÉNÉRÉ par outils/installer.mjs depuis lib/installer.sh : ne pas modifier à la main.\n" +
    `export const SCRIPT_INSTALLATION = ${JSON.stringify(script)};\n`,
);
console.log(`installer-script.ts : ${script.length} caractères`);
