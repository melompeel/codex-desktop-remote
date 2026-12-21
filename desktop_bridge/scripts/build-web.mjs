import { copyFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";

await mkdir("dist/web", { recursive: true });
await build({
  entryPoints: ["web/app.js", "web/app.css"],
  bundle: true,
  minify: true,
  target: "safari16.4",
  outdir: "dist/web",
  legalComments: "eof",
});
for (const name of ["index.html", "manifest.webmanifest", "sw.js"]) {
  await copyFile("web/" + name, "dist/web/" + name);
}
await copyFile("../android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png", "dist/web/icon.png");
