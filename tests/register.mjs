import { registerHooks } from "node:module";
import { extname } from "node:path";

// Node runs the TypeScript source directly; production imports remain bundler-compatible.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith(".ts") && specifier.startsWith(".") && !extname(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});
