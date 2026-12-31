// Image d'aperçu des liens (Open Graph, 1200 × 630) : ce qu'affichent LinkedIn, X, WhatsApp, Slack ou un moteur de
// réponse quand on partage une page de kantama.app. Le signe et les couleurs du site (docs/ecrans/v2 : SIGNE).
import { ImageResponse } from "next/og";

export const dynamic = "force-static";

export function GET() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between", padding: "72px 80px", background: "#000", color: "#EDEDED", fontFamily: "sans-serif", position: "relative" }}>
        <div style={{ position: "absolute", top: 0, right: 120, width: 520, height: 2, background: "linear-gradient(90deg, transparent, #7D93FF, transparent)", display: "flex" }} />
        <div style={{ position: "absolute", bottom: -420, right: -360, width: 1100, height: 900, background: "radial-gradient(circle at 50% 50%, rgba(46,76,224,.42) 0%, rgba(46,76,224,.12) 30%, rgba(0,0,0,0) 50%)", display: "flex" }} />
        <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
          <svg width="64" height="57" viewBox="4 4 104 92">
            <path d="M86,39 L86,36 A22,22 0 0 0 64,14 L36,14 A22,22 0 0 0 14,36 L14,64 A22,22 0 0 0 36,86 L64,86 A22,22 0 0 0 86,64 L86,61" fill="none" stroke="#ECEDEF" strokeWidth="15" />
            <ellipse cx="86" cy="50" rx="12.5" ry="19" fill="#7489FF" />
          </svg>
          <div style={{ fontSize: 44, fontWeight: 700, letterSpacing: -1 }}>kantama</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 26, color: "#7D93FF", letterSpacing: 2 }}>CONSOLE DE PRODUCTION POUR DÉVELOPPEURS</div>
          <div style={{ fontSize: 72, fontWeight: 700, lineHeight: 1.05, letterSpacing: -2 }}>Toute votre production.</div>
          <div style={{ fontSize: 72, fontWeight: 700, lineHeight: 1.05, letterSpacing: -2, color: "#A0A0A0" }}>Rien sans votre signature.</div>
        </div>
        <div style={{ display: "flex", gap: 28, fontSize: 26, color: "#A0A0A0" }}>
          <span>Passkeys</span>
          <span style={{ color: "#3A3B40" }}>·</span>
          <span>Agent sans port ouvert</span>
          <span style={{ color: "#3A3B40" }}>·</span>
          <span>Sauvegardes testées</span>
          <span style={{ color: "#3A3B40" }}>·</span>
          <span>kantama.app</span>
        </div>
      </div>
    ),
    { width: 1200, height: 630, headers: { "Cache-Control": "public, max-age=86400" } },
  );
}
