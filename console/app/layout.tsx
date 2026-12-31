import type { Metadata, Viewport } from "next";
import "./kantama.css";
import "./console.css";
import { SCRIPT_THEME } from "@/lib/theme-script";

// Le cadre plein écran des écrans de la planche (« ech plein ») est posé par les mises en page de
// l'application (console, connexion, inscription, statut d'un espace) : le site public n'en a pas.

export const metadata: Metadata = {
  title: { default: "Kantama", template: "%s · Kantama" },
  description: "Rien ne s'exécute en production sans votre signature.",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { themeColor: "#121212", colorScheme: "dark" };

export default function Racine({ children }: { children: React.ReactNode }) {
  return (
    <html lang="fr" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: SCRIPT_THEME }} />
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        {/* eslint-disable-next-line @next/next/no-page-custom-font */}
        <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Martian+Mono:wght@500;700&family=Inter:wght@400;500;600;700&family=Geist+Mono:wght@400;500;600&display=swap" />
      </head>
      <body>
        {children}
      </body>
    </html>
  );
}
