import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 画面（SPA の殻）だけを束ねる。サーバは `tsc -b` が dist/server へ出す。
// 束ねた HTML は、サーバが `{{NAME}}` を置き換えてから返す（src/server/page.ts）。
//
// `base: "./"` は Issue #994 のため。束ねた HTML が静的ファイルを相対の経路（`./assets/…`）で読み、
// 同じ束が、直接 `127.0.0.1:<port>` で開いたときも CommandMate の外部アプリの口
// （`/proxy/<名前>/`）の下で開いたときも動くようにする。
export default defineConfig({
  base: "./",
  plugins: [viteReact()],
  build: {
    outDir: "dist/client",
    emptyOutDir: true,
  },
});
