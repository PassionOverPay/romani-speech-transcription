import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "org.romani.speechtotext",
  appName: "Romani Speech-to-Text",
  webDir: "dist",
  server: {
    androidScheme: "https",
  },
};

export default config;
