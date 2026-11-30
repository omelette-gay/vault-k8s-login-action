import { build } from "esbuild";

await build({
  entryPoints: ["index.ts", "post.ts"],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outdir: "dist",
  // Some bundled CommonJS dependencies call require(), which doesn't exist in an ESM bundle.
  banner: {
    js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
  legalComments: "eof",
  logLevel: "info",
});
