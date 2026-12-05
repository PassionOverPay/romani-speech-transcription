import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");

  if (mode === "android") {
    let apiUrl: URL;
    try {
      apiUrl = new URL(env.VITE_API_URL);
    } catch {
      throw new Error(
        "Set VITE_API_URL to the reachable HTTPS backend URL in .env.android before building the APK.",
      );
    }

    if (apiUrl.protocol !== "https:") {
      throw new Error("Android builds require an HTTPS VITE_API_URL.");
    }
  }

  return {
    plugins: [react()],
  };
});
