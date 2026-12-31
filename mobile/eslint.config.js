// ESLint (configuration plate) : règles d'Expo, plus l'interdiction de toute couleur écrite en dur hors
// des jetons (components/theme.ts), comme la planche qui n'écrit que des variables.
const { defineConfig } = require("eslint/config");
const expo = require("eslint-config-expo/flat");

module.exports = defineConfig([
  expo,
  { ignores: ["dist-ios/*", "dist-android/*", ".expo/*", "node_modules/*"] },
  // Les écrans lisent le central au montage puis à intervalle : l'état change APRÈS la réponse réseau.
  { rules: { "react-hooks/set-state-in-effect": "off" } },
  {
    files: ["app/**/*.tsx", "components/**/*.tsx"],
    ignores: ["components/theme.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        { selector: "Literal[value=/^#[0-9A-Fa-f]{3,8}$/]", message: "Couleur en dur : utilisez un jeton de components/theme.ts." },
      ],
    },
  },
]);
