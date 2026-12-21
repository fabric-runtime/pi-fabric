# AGENTS.md

## Golden rule: build when done

Always finish a change with a fresh build before handing it back:

```sh
bun run build
```

Pi loads and publishes the compiled bundle in `dist/` — not `src/`. Tests run
against `src/`, so green tests alone are not enough: without a build the
change is invisible in the TUI and unpublished. Rebuild so the user can
verify immediately.

Local builds on macOS and Linux x86-64 require Prism Forge and fail fast
without it. `PI_FABRIC_RUST_BUILDER=cargo` opts out and `CI=true` makes Forge
optional; the policy lives in `scripts/rust-builder.mjs`.

## Startup: budget the transitive graph, not just the entrypoint

A warm jiti filesystem cache avoids transpilation, **not V8 compilation** in a
new Pi process. A small entrypoint can still import megabytes through barrels,
shared chunks, schema builders, or supposedly cheap catalog metadata. Native
ESM may bypass jiti's virtual host modules and compile another dependency copy.
Do not assume that marking a package external makes startup free.

Keep registration and idle lifecycle hooks cheap. Load optional engines,
parsers, serializers, and UI catalogs at actual first use, not in
`session_start`, `resources_discover`, an immediately invoked async function,
or a zero-delay "background" import. Use `import type` for type-only edges.
For genuinely synchronous render APIs, memoized first-use `createRequire`
loads of optional **third-party** dependencies preserve behavior. Do not use
this escape hatch for Pi host APIs: lazy UI must use the supplied host interfaces.
Keep package-local dynamic entry paths stable across installed generations.

Never import `@earendil-works/pi-coding-agent` by name at runtime outside the
durable worker. Pi's loader tries a native import first and maps host packages
only when that fails, and managed installs omit host peers: a bare import in a
natively loaded lazy module has nothing on disk to resolve (#241). Use
`import type`, `loadHostSdk()` from `src/core/host-sdk.ts`, or `PiCodingAgent`
from `src/core/host-sdk-runtime.ts` where a lazy module needs SDK values
synchronously. The artifact check enforces this, and
`tests/managed-install-host-sdk.test.ts` runs the real CLI against an install
without host peers.

When touching startup, run `bun run build` (the artifact check guards the whole
static closure and optional dependencies), `bun run assert:lazy-graph`, and
cold-import/idle plus first-use tests. Review shared chunks too: code splitting
can pull a lazy module back into the eager graph. Do not raise a graph budget
just to make a regression pass.

Measure in fresh processes, with the host preloaded and warm transpile caches:

```sh
bun run benchmark:startup . ../pi-fovea ../pi-contour
```

This reports import and registration separately; it is not a full-session boot
measurement. Same-process repeated imports measure the module cache, not boot.
Compare before/after on the same machine. The probe interleaves extension order
and reports CPU time as well as wall time; inspect sample spread on a busy host.
Keep CI assertions structural rather than enforcing flaky millisecond thresholds.

## Checks are incremental, never a full sweep

Never run the whole test suite. Verify the files a change touches:

```sh
bun run check:fast                           # typecheck + affected tests
bun run test:changed                         # dirty src/tests files vs HEAD
bun run test:affected                        # CI mode: $PI_TEST_BASE vs HEAD
bun run test:smoke                           # curated cross-platform floor
bun run test:related -- src/ui/settings.ts   # tests importing given files
bunx vitest run tests/agent-manager.test.ts  # one suite, by path
bun run typecheck                            # whole-program types, seconds
```

`scripts/test-affected.mjs` backs the first three. It feeds changed `src/` and
non-test `tests/` files to `vitest related`, runs changed `tests/**/*.test.ts`
directly, and drops deleted paths. That selection avoids the vitest
`--changed` pitfall where a dirty `package.json` forces the entire suite to
run. An unreadable git state fails loudly. Nothing falls back to the full
suite, and there is no `bun run check` or `bun run test` script: those
aggregates are gone on purpose.

CI selects by range: the workflow passes the pull-request base or the replaced
push tip as `PI_TEST_BASE` and compares it to `HEAD` as a three-dot diff. A
docs-only push selects nothing. The curated `test:smoke` floor then runs on
both Ubuntu and Windows, which is what keeps a platform-specific break from
riding in on a change the selection did not cover.

`bun run lint:dead` (knip dead-code audit) and `bun run assert:lazy-graph`
(host-free lazy UI graph) are on-demand audits. Run them deliberately when a
change is about dead exports or the lazy startup graph, never as a routine
gate.

Publishing runs `prepack`, which is `proof:check && typecheck && build` followed by
`scripts/bundle-pi-packages.mjs`, never the suite. That script turns each
`bundledDependencies` symlink (Bun's isolated linker) into a real copy so `bun pm
pack` does not silently drop it, and prunes Pi host packages from it. `proof:check` runs the pinned
`gdp-wired` devDependency in bounded isolated workers; normal builds verify the
checked-in artifact hashes without loading the prover. After a version bump the artifact is verified through
`dist-tags` and `time["<version>"]` in the packument.

## Verified policy kernels

The kernels are gdp-wired rules and functions in `proofs/*.ts`: one module each
for policy, compaction, resources, lifecycle, storage, provider, authority,
mesh grants, speculation and budget admission,
registered in `proofs/index.ts`. Each law restates its requirement apart from
the rule body, and specification changes require independent review; never
weaken a law, or delete a broken variant, to make an implementation pass. When
a law is refused, read the verdict first: add a missing helper law beside it, or
fix the rule.

`bun run proof:generate` proves every law (`proven && checked && !assumes`)
from every state the laws allow, requires every broken variant to be refused
with a counterexample (`stuck: 'sat'`), cross-checks the builders against the
interpreter, and compiles the shipped machines into `src/verified/generated/`
with a SHA-256 receipt. Independent kernels and mutation batches run in at most
four isolated workers; every kernel keeps its full invariant context. Use
`bun run proof:check --jobs 1` for a serial diagnostic run. No verdict cache skips
proofs. Do not hand-edit `src/verified/generated/`. After
changing a proof module, a bridge in `src/verified/`, or the gdp-wired pin, run
`bun run proof:generate`, `bun run proof:check`, and the targeted
`tests/verified-kernels.test.ts`, `tests/verified-resources.test.ts`,
`tests/verified-providers.test.ts`, `tests/verified-authority.test.ts`,
`tests/verified-lifecycle.test.ts`, `tests/verified-storage.test.ts`,
`tests/verified-grants.test.ts`, `tests/verified-speculation.test.ts`,
`tests/verified-budget.test.ts`, `tests/verified-kernel-pool.test.ts`, and
`tests/verified-artifact.test.ts` plus relevant integration tests. The prover
is a devDependency: never import `gdp-wired` from `src/`. See
`docs/verified-kernels.md` for the acceptance ledger and explicit host/adapter
assumptions. Always finish with `bun run build`.

## Package manager

This repo is bun-managed (`bun.lock`; scripts invoke `bun run` internally).
Do not use pnpm/npm — pnpm's pre-run dependency check fails against the bun
lockfile.

## Commits

Use conventional commits (commitlint): `feat(scope): ...`, `fix(scope): ...`,
`chore(release): <version>` for version bumps.
