import { tanstackConfig } from "@tanstack/eslint-config";

export default [
    { ignores: ["dist/**", "src/routeTree.gen.ts", "*.config.js"] },
    ...tanstackConfig,
    // dprint sorts imports.
    { rules: { "import/order": "off", "sort-imports": "off" } }
];
