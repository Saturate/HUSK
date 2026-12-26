import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Tauri loads the dev server on a fixed port and the build from dist/.
export default defineConfig({
	plugins: [react(), tailwindcss()],
	resolve: { alias: { "@": resolve(__dirname, "./src") } },
	clearScreen: false,
	server: { port: 1420, strictPort: true },
});
