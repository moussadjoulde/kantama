import type { NextConfig } from "next";

// Le navigateur ne parle qu'à la console (même origine) : /v1 est relayé au serveur central par
// app/v1/[...chemin]/route.ts (adresse lue à l'exécution dans KANTAMA_CENTRAL).

const config: NextConfig = {
  // Image Docker (console/Dockerfile) : serveur autonome minimal. Hors Docker, `next start` reste inchangé.
  ...(process.env.KANTAMA_STANDALONE ? { output: "standalone" as const } : {}),
  reactStrictMode: true,
  poweredByHeader: false,
  devIndicators: false,
  // App mobile : fichiers .well-known servis par app/well-known/[fichier]/route.ts (variables lues à l'exécution).
  async rewrites() {
    return [{ source: "/.well-known/:fichier(apple-app-site-association|assetlinks.json|security.txt)", destination: "/well-known/:fichier" }];
  },
  async headers() {
    return [
      {
        source: "/:chemin*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
    ];
  },
};

export default config;
