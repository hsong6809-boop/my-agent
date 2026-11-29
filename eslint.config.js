const js = require("@eslint/js");
const tseslint = require("typescript-eslint");
const globals = require("globals");

module.exports = [
  {
    ignores: [
      "node_modules/**",
      "src/renderer/dist/**",
      "prototypes/**/dist/**",
      "release/**",
      "release-tmp/**",
      ".worktrees/**",
      ".playwright-mcp/**",
      ".workbuddy/**",
      ".mimocode/**",
      ".agents/**",
      "designs/**",
      "scripts/_shot2.js",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/main/**/*.js", "src/preload/**/*.js", "src/shared/**/*.js", "scripts/**/*.js", "scripts/**/*.mjs", "tests/**/*.js", "*.config.js"],
    languageOptions: { globals: globals.node },
    rules: {
      "no-unused-vars": "off",
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    files: ["tests/**/*.{js,ts}"],
    languageOptions: {
      globals: {
        ...globals.node,
        describe: "readonly",
        it: "readonly",
        test: "readonly",
        expect: "readonly",
        beforeEach: "readonly",
        afterEach: "readonly",
        beforeAll: "readonly",
        afterAll: "readonly",
        vi: "readonly",
      },
    },
    rules: {
      "no-unused-vars": "off",
      "no-redeclare": "off",
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    files: ["src/renderer/**/*.{ts,tsx}", "prototypes/**/*.{js,jsx}", "vite.config.ts", "vitest.config.ts"],
    languageOptions: { globals: globals.browser },
  },
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/no-explicit-any": "off",
      "no-empty": ["warn", { allowEmptyCatch: true }],
    },
  },
];
