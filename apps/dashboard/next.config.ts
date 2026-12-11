import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  transpilePackages: ["@cu/shared"],
  // Ensure build stamp is inlined into the client bundle.
  env: {
    NEXT_PUBLIC_APP_VERSION:
      process.env.NEXT_PUBLIC_APP_VERSION ||
      process.env.CU_APP_VERSION ||
      "dev",
    NEXT_PUBLIC_BUILD_TIME:
      process.env.NEXT_PUBLIC_BUILD_TIME || new Date().toISOString(),
  },
};

export default nextConfig;
