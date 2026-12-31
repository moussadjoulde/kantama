import { Suspense } from "react";
import { Cadre } from "@/components/Cadre";
import { MarqueProvider } from "@/components/MarqueEspace";
import { Plein } from "@/components/Plein";
import { SessionProvider } from "@/components/session";

export default function MiseEnPageConsole({ children }: { children: React.ReactNode }) {
  return (
    <Plein>
      <SessionProvider>
        <MarqueProvider>
          <Suspense>
            <Cadre>{children}</Cadre>
          </Suspense>
        </MarqueProvider>
      </SessionProvider>
    </Plein>
  );
}
