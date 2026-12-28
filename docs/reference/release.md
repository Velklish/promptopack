# Release checks

Install with `npm ci --ignore-scripts`. For local hooks, set `git config --local core.hooksPath .githooks`. Use the owner's GitHub noreply identity locally. Start with a full checkout; history checks reject shallow clones.

Run `npx --no-install backslop gates` to check documentation, formatting, build, types, import boundaries, clean distribution, production lock, tests, mutations, tracked text, packed bytes and history. `npm run lock` regenerates the runtime-only lock from exact leaf dependency pins. Check the lock diff before committing it.

After building, run `node scripts/pack-release.mts --pack-destination DIR --json` to reproduce the release archive. The [packer](../../scripts/pack-release.mts) copies the declared package files, README and license into a fresh temporary directory. It writes a [release manifest](../adr/adr-004-sanitized-release-manifest-and-native-mts-suite.md) there without `devDependencies` or `scripts`. The source manifest stays intact. The packer preserves the tar stream from `npm pack --ignore-scripts`, compresses it with the pinned pako at level 9 and sets the gzip OS byte to 255. The reported size and SHA-512 integrity cover the final archive. Both `npm run audit:pack` and the release workflow use this packer.

| Surface | Command | Scope |
|---|---|---|
| Source | `node scripts/audit-public.mts --staged` or no option | Git index blobs or tracked working files |
| Package | `node scripts/audit-public.mts --tarball FILE` | Each archive path and every UTF-8 text file, including nested packages |
| History | `node scripts/audit-public.mts --commits RANGE` or `--history` | Local identity, author, committer, message and each intermediate tree |

All three surfaces check binary file names. NUL-containing blobs and invalid UTF-8 are opaque. English test fixtures can delimit foreign input with a reason; the exception never permits private vocabulary. The package check rejects development metadata in every manifest and tracker references throughout the archive. A version-matched upstream transliteration literal is allowed at a known protocol path. `PROMPTOBUS_VERSION` can pin the expected vendor version explicitly.

The [release workflow](../../.github/workflows/release.yml) accepts a version-matching `vX.Y.Z` reachable from `origin/main`, or `vX.Y.Z-rc.N` reachable from `origin/main` or `origin/rc/*`. Stable packages reject candidate runtime versions, dependency specifications and resolved URLs. Development-only tools and script examples do not select a release channel. The workflow audits the exact archive, compares the embedded lock, verifies installation, and uploads the archive, lock and `SHA256SUMS` to GitHub Releases. Candidates are prereleases and never replace the latest stable version.

Node.js 26 runs the scripts and the unit, contract, integration and end-to-end tests directly as `.mts`. Run `npm run build` first so tests can import the compiled public package. `npm run typecheck` checks the sources, scripts, tests and [public API contract](../../test/contract.mts). The [suite checks](../../test/contract/validation/test-hygiene.test.mts) enforce the directory layout, test names and body length.

See the [archive test](../../test/e2e/release/pack.test.mts), [audit fixtures](../../test/integration/validation/audit-public.test.mts) and [release policy](../../test/contract/release/release.test.mts).
