// Zero-dependency, Worker-safe guest wrapper helper so runtime modules never
// pull in `typescript` merely to wrap guest source text.

/** Guest programs execute inside this wrapper; user code starts on wrapped line 2. */
export const wrapFabricGuestCode = (code: string): string =>
  `async function __piFabricMain() {\n${code}\n}\n`;
