import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Docker イメージ用に、実行に必要なファイルだけを .next/standalone にまとめる
  output: "standalone",
  // mupdf は WASM を自前で読み込むので、バンドルせず Node からそのまま require させる
  serverExternalPackages: ["mupdf"],
};

export default nextConfig;
