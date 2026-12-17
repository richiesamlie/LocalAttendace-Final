# Dependency Governance

Tujuan dokumen ini adalah menjaga dependency tetap sehat, aman, dan minim regresi.

**Last Updated:** 2026-12-17

## Policy

1. **Prioritas update:**
   - Patch: rutin (mingguan/dua mingguan)
   - Minor: terjadwal (bulanan)
   - Major: terencana, wajib validasi lebih ketat

2. **Security-first:**
   - Jika ada vulnerability high/critical pada dependency produksi, lakukan remediasi secepatnya.
   - Gunakan workflows `CI` + `Security Scan` di GitHub Actions sebagai baseline otomatis.

3. **Scope update:**
   - Hindari update massal tanpa kebutuhan.
   - Utamakan update terarah per package/domain agar rollback mudah.

## Dual Lockfile Workflow

The repo maintains **two lockfiles**:

| Lockfile | Used By | Updated By |
|----------|---------|-----------|
| `bun.lock` | Bun runtime + Bun audit CI lanes (develop) | `bun install` |
| `package-lock.json` | npm audit + Full Test Suite CI lane (main) | `npm install` |

When changing `package.json` (especially `dependencies`, `devDependencies`, `overrides`, `resolutions`), regenerate **both**:

```bash
bun install           # updates bun.lock
npm install           # updates package-lock.json
```

Commit both lockfiles in the same change. CI uses both — drift between them causes `Bun Parity Smoke` failure (`bun install --frozen-lockfile` rejects drift).

## Security Overrides

`package.json` has `overrides` and `resolutions` blocks for security-sensitive transitive deps:

```json
{
  "overrides": {
    "ws": "^8.23.1",
    "form-data": "^4.0.6",
    "tmp": "^0.2.7",
    "vite": "^8.4.4",
    "@typescript-eslint/eslint-plugin": {
      "typescript": "$typescript"
    },
    "@typescript-eslint/parser": {
      "typescript": "$typescript"
    },
    "ip-address": ">=10.7.4",
    "brace-expansion": ">=5.0.11",
    "minimatch": ">=11.0.13",
    "postcss": ">=8.5.23",
    "socket.io-parser": ">=4.2.7",
    "engine.io": ">=6.6.13",
    "qs": ">=6.16.1",
    "body-parser": ">=2.3.0",
    "zod": "^4.6.7",
    "fast-uri": ">=3.1.9 <4.0.0",
    "undici": ">=7.30.5 <8.0.0",
    "proxy-addr": ">=2.0.8",
    "unzipper": ">=0.12.5",
    "cross-spawn": ">=7.1.1 <8.0.0",
    "js-yaml": ">=4.3.2 <5.0.0",
    "nanoid": ">=3.3.18 <4.0.0",
    "serialize-javascript": ">=7.1.3 <8.0.0",
    "source-map-js": ">=1.2.2 <2.0.0",
    "terser": ">=5.51.3 <6.0.0",
    "jsonwebtoken": {
      "semver": ">=7.8.6 <8.0.0"
    },
    "@typescript-eslint/typescript-estree": {
      "semver": ">=7.8.6 <8.0.0"
    },
    "workbox-build": {
      "glob": ">=15.0.5"
    }
  },
  "resolutions": {
    "ws": "^8.23.1",
    "form-data": "^4.0.6",
    "tmp": "^0.2.7",
    "vite": "^8.4.4",
    "@typescript-eslint/eslint-plugin": {
      "typescript": "$typescript"
    },
    "@typescript-eslint/parser": {
      "typescript": "$typescript"
    },
    "ip-address": ">=10.7.4",
    "brace-expansion": ">=5.0.11",
    "minimatch": ">=11.0.13",
    "postcss": ">=8.5.23",
    "socket.io-parser": ">=4.2.7",
    "engine.io": ">=6.6.13",
    "qs": ">=6.16.1",
    "body-parser": ">=2.3.0",
    "zod": "^4.6.7",
    "fast-uri": ">=3.1.9 <4.0.0",
    "undici": ">=7.30.5 <8.0.0",
    "proxy-addr": ">=2.0.8",
    "unzipper": ">=0.12.5",
    "cross-spawn": ">=7.1.1 <8.0.0",
    "js-yaml": ">=4.3.2 <5.0.0",
    "nanoid": ">=3.3.18 <4.0.0",
    "serialize-javascript": ">=7.1.3 <8.0.0",
    "source-map-js": ">=1.2.2 <2.0.0",
    "terser": ">=5.51.3 <6.0.0",
    "jsonwebtoken": {
      "semver": ">=7.8.6 <8.0.0"
    },
    "@typescript-eslint/typescript-estree": {
      "semver": ">=7.8.6 <8.0.0"
    },
    "workbox-build": {
      "glob": ">=15.0.5"
    }
  }
}
```

| Override | Why | Bumped | Audit |
|----------|-----|--------|-------|
| `ws: ^8.23.1` | Fix CVE-2024-37890 (DoS via tiny fragments) and subsequent `ws` advisories | 2026-12 | npm + bun clean |
| `form-data: ^4.0.6` | Fix CVE-2025-7783 (CRLF injection in multipart names) | 2026-06 | npm clean; bun flagged before |
| `tmp: ^0.2.7` | Fix CVE-2025-47906 (path traversal in prefix/postfix) | 2026-06 | npm clean; bun flagged before |
| `vite: ^8.4.4` | Upgrade to Vite 8; fixes Vite/launch-editor advisories (GHSA-698v-4r3x-3vcv, GHSA-r825-w8mm-5pxw, GHSA-587h-7wmj-h5pm, GHSA-9jrq-w75r-8gcw, GHSA-rq7h-c2jc-7f22, GHSA-p4f5-76q4-ffq7) | 2026-12 | npm + bun clean |
| `ip-address: >=10.7.4` | Fix GHSA-mwp4-54f8-5fhr (SSRF via leading-zero octets) | 2026-11 | npm + bun audit clean |
| `brace-expansion: >=5.0.11` | Fix GHSA-mh99-v99m-4gvg, GHSA-rgw5-rvv9-x895, GHSA-3jxr-9vmj-r5cp (DoS, 3 CVEs) | 2026-11 | npm + bun audit clean |
| `minimatch: >=11.0.13` | Pulls patched `minimatch` (`brace-expansion` & glob compatibility) | 2026-12 | npm + bun clean |
| `postcss: >=8.5.23` | Fix GHSA-r28c-9q8g-f849 (sourceMappingURL path traversal) | 2026-08 | bun audit HIGH |
| `socket.io-parser: >=4.2.7` | Fix GHSA-2m8v-j782-fhvr (zero-attachment memory exhaustion) | 2026-08 | npm + bun audit HIGH |
| `engine.io: >=6.6.13` | Fix GHSA-r635-g3xr-vw7x (polling transport connection exhaustion) | 2026-12 | npm + bun audit clean |
| `qs: >=6.16.1` | Fix query-string prototype pollution / DoS advisories | 2026-11 | npm + bun audit clean |
| `body-parser: >=2.3.0` | Express 5 alignment; pulls patched `qs` and `bytes` transitive deps | 2026-12 | npm + bun audit clean |
| `zod: ^4.6.7` | Unify transitive schema validator version | 2026-12 | npm + bun audit clean |
| `fast-uri: >=3.1.9 <4.0.0` | Fix host confusion/SSRF advisories (GHSA-5jgf-p345-68v8, GHSA-f65p-4m7j-42xc, GHSA-fph4-wmhf-6fwf, GHSA-jqff-g426-hqxp, GHSA-qw65-cvwx-89v3, GHSA-hrr3-gc8f-f4qj, GHSA-w74x-v6f9-j3xg, GHSA-xhq7-xmqj-769h, GHSA-wjr9-j795-jxcr, GHSA-333x-w4r6-6crp) | 2026-12 | npm + bun clean |
| `undici: >=7.30.5 <8.0.0` | Fix HIGH CVEs (GHSA-4qv8-2p9j-2685, GHSA-f72v-6w45-q472, GHSA-xjj6-f33q-929c, GHSA-4w7w-5xrc-9h26, GHSA-2m5v-pch6-74hx, GHSA-qrxm-fqhp-jwvm, GHSA-9fm3-97px-rjf6, GHSA-55wc-3pg8-jfw6) | 2026-12 | npm + bun audit clean |
| `proxy-addr: >=2.0.8` | Transitive Express IP forwarding parser update | 2026-11 | npm + bun audit clean |
| `unzipper: >=0.12.5` | Fix GHSA-2756-j7rr-9464 (Zip Slip arbitrary file write in `exceljs > unzipper`) | 2026-12 | npm + bun prod audit clean |
| `cross-spawn: >=7.1.1 <8.0.0` | Fix Windows command/argument injection advisories (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f) | 2026-12 | npm dev audit clean |
| `js-yaml: >=4.3.2 <5.0.0` | Fix GHSA-2883-xcg3-v3hh (`maxTotalMergeKeys` CPU DoS) | 2026-12 | npm dev audit clean |
| `nanoid: >=3.3.18 <4.0.0` | Fix GHSA-2v37-7h3g-55p8 (infinite loop when size is zero) | 2026-12 | npm dev audit clean |
| `serialize-javascript: >=7.1.3 <8.0.0` | Fix GHSA-m5mm-p8h7-m29v (XSS via unescaped `</script`) | 2026-12 | npm dev audit clean |
| `source-map-js: >=1.2.2 <2.0.0` | Fix GHSA-68fv-2mgg-jv7q (event-loop DoS via source-map offsets) | 2026-12 | npm dev audit clean |
| `terser: >=5.51.3 <6.0.0` | Fix GHSA-6jpm-p5cq-9q44 (sourcemap `sourcesContent` leak) | 2026-12 | npm dev audit clean |
| `jsonwebtoken > semver: >=7.8.6 <8.0.0` | Fix GHSA-rfgr-cjwv-66j6 (ReDoS in range parsing) | 2026-12 | npm prod audit clean |
| `@typescript-eslint/typescript-estree > semver: >=7.8.6 <8.0.0` | Fix GHSA-rfgr-cjwv-66j6 (ReDoS in range parsing) | 2026-12 | npm dev audit clean |
| `workbox-build > glob: >=15.0.5` | Fix GHSA-3g3m-2fjr-6pw4, GHSA-c6wh-w8c3-cv3g and restore `minimatch@11` compatibility for PWA precaching | 2026-12 | npm dev audit clean |

**When adding a new override:**
1. Document the CVE / advisory in the commit message body
2. Note which CI lane was failing (npm audit, bun audit, or both)
3. Reference the audit finding ID if applicable

## CI Audit Gates

| Gate | Command | Workflow | Blocking On |
|------|---------|----------|-------------|
| npm audit (prod) | `npm audit --omit=dev --audit-level=high` | `Security Scan` (main + develop) | HIGH+ severity |
| Bun security smoke | `bun audit --audit-level=high` | `Security Scan` (develop only) | HIGH+ severity |
| CodeQL | (GitHub-native) | `Security Scan` | Code patterns |

`npm audit` and `bun audit` use **different advisory databases** — they don't always agree on vulnerability ranges. When they disagree (e.g., `form-data 4.0.5` was flagged by bun but not npm), prefer the strictest signal: fix via override.

## Update Workflow (Recommended)

1. **Cek status saat ini:**
   ```bash
   bun pm outdated
   bun audit --audit-level=high
   npm audit --omit=dev --audit-level=high
   ```

2. **Lakukan update bertahap:**
   - Patch/minor terpilih dulu
   - Commit kecil per kelompok package

3. **Validasi wajib (mimic CI gates):**
   ```bash
   npm run lint
   npm run lint:eslint -- --max-warnings=0
   npm run test:critical    # 226 tests, fast gate
   npm test                 # 505 tests, full suite (CI on main)
   bun install --frozen-lockfile && bun run lint
   bun audit --audit-level=high
   bun run build
   ```

4. **Push ke `develop`, pantau CI + Security Scan sampai hijau.**

## Rollback Strategy

Jika muncul regresi:

1. **Revert commit dependency terkait:**
   ```bash
   git revert <commit_sha>
   ```

2. **Re-run quality gates:**
   ```bash
   npm run lint
   npm run lint:eslint -- --max-warnings=0
   npm run test:critical
   bun install --frozen-lockfile
   bun run lint
   bun audit --audit-level=high
   ```

3. **Ulangi update dengan batch lebih kecil** (per package, not per group).

## Common Scenarios

### "bun install complains about override conflict with direct dep"
The override range must intersect the direct dep range. Example: override `vite: ^6.4.3` requires direct `vite: ^6.4.3` (not `^6.2.0`). Bump direct dep alongside override.

### "bun install --frozen-lockfile fails on CI"
`bun.lock` is out of sync with `package.json` or `package-lock.json`. Run `bun install` locally and commit the regenerated lockfile.

### "npm audit still flags an override version"
The override may be lower than what npm's advisory DB considers fixed. Check `npm audit fix --dry-run` for the minimum version, then update the override.

### "Bun audit flags something npm doesn't (or vice versa)"
Expected behavior — different advisory databases. Fix via override (the stricter signal wins).

## Notes

- Semua perubahan dependency harus menyertakan catatan singkat "kenapa diupdate" pada commit/PR.
- Untuk promote `develop -> main`, ringkas perubahan dependency di release notes.
- Don't update major versions without planning — breaking changes may require code updates and test re-baselining.
- Run `npm audit` AND `bun audit` locally before pushing — both gates exist for a reason.
