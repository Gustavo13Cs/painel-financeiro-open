import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTypescript,
  {
    files: ["src/**/domain/**/*.ts", "src/shared/money/**/*.ts", "src/shared/dates/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["next", "next/**", "react", "react/**", "pg", "drizzle-orm", "drizzle-orm/**", "server-only", "@/server/**", "**/infrastructure/**"],
          message: "O domínio deve permanecer puro e independente de framework e persistência.",
        }],
      }],
    },
  },
  {
    files: ["src/app/**/*.{ts,tsx}", "src/modules/**/ui/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["@/server/db/**", "@/modules/**/infrastructure/**"],
          message: "A interface usa casos de uso pela composição, sem acesso direto ao banco.",
        }],
      }],
    },
  },
  globalIgnores([".next/**", "node_modules/**", "coverage/**", "playwright-report/**", "test-results/**", "drizzle/meta/**", ".superpowers/**", "tmp/**"]),
]);
