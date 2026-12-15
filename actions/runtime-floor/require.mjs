// Deno runs no CommonJS entry point: load the compiled .cjs scenario through require.
import { createRequire } from "node:module";
import process from "node:process";
createRequire(import.meta.url)(process.argv[2]);
