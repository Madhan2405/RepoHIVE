/**
 * Builds the viewer into one self-contained file, `dist/viewer/template.html`: every script and style is inlined, so
 * the page opens from disk and loads nothing else. The CLI fills in the data at run time.
 */
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// A development React in the template would be several times the size. Vite would otherwise keep an inherited value.
process.env.NODE_ENV = "production";

/** Vite names the page after its entry file; the CLI looks for `template.html`. */
function emitPageAs(fileName: string): Plugin {
  return {
    name: "repohive-template-name",
    enforce: "post",
    generateBundle(_options, bundle) {
      const page = bundle["index.html"];
      if (page === undefined) this.error("the viewer build produced no index.html");
      else page.fileName = fileName;
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: false,
  envDir: false,
  plugins: [react(), viteSingleFile(), emitPageAs("template.html")],
  build: {
    outDir: "../dist/viewer",
    emptyOutDir: true,
    modulePreload: { polyfill: false },
  },
});
