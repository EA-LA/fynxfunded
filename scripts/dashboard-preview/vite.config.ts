// Local preview of the signed-in FYNX Funded dashboard with example records and a simulated FYNX Trade engine:
// `npx vite --config scripts/dashboard-preview/vite.config.ts`, then open http://127.0.0.1:5198/dashboard (terminal: /trade/access)
// Never deployed: the production build only uses the root index.html. Nothing here talks to Firebase or the trading server.
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
const here = (file: string) => path.resolve(__dirname, file);
export default defineConfig({
  root: __dirname,
  server: { host: "127.0.0.1", port: 5198 },
  plugins: [react()],
  resolve: { alias: [
    { find: /^@\/contexts\/AuthContext$/, replacement: here("auth-stub.tsx") },
    { find: /^@\/lib\/firebase$/, replacement: here("firebase-stub.ts") },
    { find: /^@\/engine\/gateway$/, replacement: here("gateway-stub.ts") },
    { find: /^firebase\/firestore$/, replacement: here("firestore-stub.ts") },
    { find: /^firebase\/functions$/, replacement: here("functions-stub.ts") },
    { find: "@", replacement: path.resolve(__dirname, "../../src") },
  ] },
  css: { postcss: path.resolve(__dirname, "../..") },
});
