// Racine de l'app : polices de la planche (Inter, Geist Mono), session, notifications, pile d'écrans.
// Import par graisse : seules les 7 polices utilisées entrent dans l'app (pas les 36 variantes des paquets).
import { GeistMono_400Regular } from "@expo-google-fonts/geist-mono/400Regular";
import { GeistMono_500Medium } from "@expo-google-fonts/geist-mono/500Medium";
import { GeistMono_600SemiBold } from "@expo-google-fonts/geist-mono/600SemiBold";
import { Inter_400Regular } from "@expo-google-fonts/inter/400Regular";
import { Inter_500Medium } from "@expo-google-fonts/inter/500Medium";
import { Inter_600SemiBold } from "@expo-google-fonts/inter/600SemiBold";
import { Inter_700Bold } from "@expo-google-fonts/inter/700Bold";
import { useFonts } from "expo-font";
import { Stack } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { useEffect } from "react";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { useJetons } from "@/components/theme";
import { ecouter, preparer } from "@/etat/notifications";
import { SessionProvider } from "@/etat/session";

SplashScreen.preventAutoHideAsync().catch(() => undefined);

export default function Racine() {
  const j = useJetons();
  const [polices] = useFonts({ Inter_400Regular, Inter_500Medium, Inter_600SemiBold, Inter_700Bold, GeistMono_400Regular, GeistMono_500Medium, GeistMono_600SemiBold });
  useEffect(() => {
    if (polices) SplashScreen.hideAsync().catch(() => undefined);
  }, [polices]);
  useEffect(() => {
    preparer();
    return ecouter();
  }, []);
  if (!polices) return null;
  return (
    <SafeAreaProvider>
      <SessionProvider>
        <StatusBar style={j.clair ? "dark" : "light"} />
        <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: j.n0 } }}>
          <Stack.Screen name="(onglets)" />
          <Stack.Screen name="ordre/[id]" options={{ presentation: "fullScreenModal", gestureEnabled: false }} />
          <Stack.Screen name="signaler/[id]" />
          <Stack.Screen name="alerte/[id]" />
          <Stack.Screen name="lier" />
        </Stack>
      </SessionProvider>
    </SafeAreaProvider>
  );
}
