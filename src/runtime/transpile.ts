import ts from "typescript";
import { wrapFabricGuestCode } from "./wrap-guest-code.js";

// Guest transpilation without the type checker's compiler host: no node:path or
// file system, so the QuickJS kernel loads in a Cloudflare Worker too.

export { wrapFabricGuestCode };

export interface FabricTranspileResult {
  code: string;
  sourceMap?: string;
}

export const transpileFabricCodeWithSourceMap = (code: string): FabricTranspileResult => {
  const result = ts.transpileModule(wrapFabricGuestCode(code), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      sourceMap: true,
    },
  });
  return {
    code: result.outputText,
    ...(result.sourceMapText ? { sourceMap: result.sourceMapText } : {}),
  };
};
