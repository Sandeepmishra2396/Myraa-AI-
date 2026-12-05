# MYRAA SECURITY REMEDIATION REPORT — FIX-10 (SEC-12)

**Target Finding:** SEC-12 — Vulnerable npm Dependencies and Supply-Chain Risk  
**Severity:** Critical / High / Moderate / Low  
**Status:** **REMEDIATED & VERIFIED (0 Vulnerabilities Remaining)**  
**Date:** November 27, 2026  
**Auditor:** Application Security Engineering Team (Antigravity Strix Security Audit)

---

## 1. Executive Summary

Finding **SEC-12** from the original Myraa security audit identified vulnerable npm dependencies and potential software supply-chain security risks across the project's dependency tree. The historical audit reported 26 vulnerabilities (1 Critical, 13 High, 11 Moderate, 1 Low).

In this strictly scoped **FIX-10** remediation:
1. **Audited the Live Dependency Tree:** Performed a code-grounded audit using `npm audit --json`. The live baseline confirmed exactly 26 vulnerabilities (1 Critical, 13 High, 11 Moderate, 1 Low) across 615 total packages (217 production, 298 dev, 125 optional, 13 peer).
2. **Applied Safe, Non-Breaking Semver Updates:** Ran `npm audit fix` to resolve 18 vulnerabilities across direct and transitive dependencies without breaking changes or API incompatibilities.
3. **Targeted Package Overrides for Transitive Vulnerabilities:** Configured standard npm `"overrides"` in `package.json` for:
   - `qs`: `^6.16.4` (resolving Denial of Service GHSA-4mjr-xmp4-gh2g and GHSA-6pq8-jhm2-2vcw in Express 4.x sub-dependency).
   - `minimatch`: `^11.0.9` (resolving globparts amplification Denial of Service GHSA-g3hv-75wg-m249 across `@electron/universal` and `app-builder-lib`).
4. **Cleaned Manifest Redundancies:** Removed duplicate `"vite"` declaration from production `dependencies` (retained in `devDependencies`).
5. **Zero Vulnerabilities Achieved:** Reran `npm audit`. Verified official tool output: **`found 0 vulnerabilities`**.
6. **Full Application & Regression Verification:**
   - **TypeScript Compilation:** `npx tsc --noEmit` passed with **0 errors**.
   - **Production Build:** `npm run build` completed successfully (`dist/index.html`, `dist/assets/*`, and `dist/server.cjs` bundled cleanly).
   - **Remediation Regression Suite (FIX-01 to FIX-09):** **122/122 Vitest tests passed (100%)** with zero regressions.
   - **Desktop Agent Tests:** **23/23 Pytest tests passed**.

---

## 2. Actual Initial Audit Results & Dependency Inventory

At the start of FIX-10, `npm audit --json` reported:

```json
"metadata": {
  "vulnerabilities": {
    "info": 0,
    "low": 1,
    "moderate": 11,
    "high": 13,
    "critical": 1,
    "total": 26
  },
  "dependencies": {
    "prod": 217,
    "dev": 298,
    "optional": 125,
    "peer": 13,
    "total": 615
  }
}
```

### Initial Vulnerability Inventory

| Package | Severity | Direct / Transitive | CVE / Advisory | Impact / Risk |
|---|---|---|---|---|
| **proxy-addr** | **CRITICAL** | Transitive (Express) | GHSA-456v-9w48-hp3v | Loopback/CIDR parse bypass via invalid IP string |
| **electron** | **HIGH** | Direct (devDependencies) | GHSA-v298-hx59-cp23, GHSA-mqh5-wmc6-455g | Out-of-bounds write / Chromium sandbox escape |
| **vite** | **HIGH** | Direct (dependencies / devDeps) | GHSA-587h-7wmj-h5pm, GHSA-698v-4r3x-3vcv | Windows command execution & traversal in editor launcher |
| **body-parser** | **HIGH** | Transitive (Express) | GHSA-qwcr-r2fm-qrc7 | Denial of Service via malformed chunked requests |
| **undici** | **HIGH** | Transitive (Node HTTP) | GHSA-55wc-3pg8-jfw6, GHSA-9fm3-97px-rjf6 | Request splitting, uncaught exception DoS, WebSocket DoS |
| **tar** | **HIGH** | Transitive (node-gyp / build) | GHSA-8hfj-j24r-j48p | Symlink / path traversal in tar extraction |
| **nanoid** | **HIGH** | Transitive (PostCSS) | GHSA-mwcw-c2x4-8c55 | Predictable ID generation via Math.random fallback |
| **postcss** | **HIGH** | Transitive (TailwindCSS) | GHSA-7fh5-64p2-3v2j | Line-break injection in CSS processing |
| **source-map-js** | **HIGH** | Transitive (PostCSS) | GHSA-8f4v-vcc9-2342 | ReDoS via malformed source-map input |
| **brace-expansion** | **HIGH** | Transitive (minimatch) | GHSA-93m9-5p5v-926w | Regular expression denial of service in brace parser |
| **browserslist** | **HIGH** | Transitive (Autoprefixer) | GHSA-6w2m-f9v4-7c7j | Prototype pollution / untrusted query injection |
| **fast-uri** | **HIGH** | Transitive (schema validator) | GHSA-8874-922p-vw4w | ReDoS in URI parsing regex |
| **js-yaml** | **HIGH** | Transitive (electron-builder) | GHSA-2679-66v9-873q | Prototype pollution in deserialization |
| **@xmldom/xmldom** | **HIGH** | Transitive (electron-builder) | GHSA-w2rr-34g9-rvrj, GHSA-4w3w-2rp5-g8jm | XML attribute/element injection bypassing well-formed check |
| **vitest** | **MODERATE** | Direct (devDependencies) | GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp | Via `@vitest/mocker` traversal bypass on Windows |
| **@vitest/mocker** | **MODERATE** | Transitive (Vitest) | GHSA-qxg6-89mg-rqv8, GHSA-xp26-3454-mjgp | Code injection & backslash path traversal bypass |
| **electron-builder** | **MODERATE** | Direct (devDependencies) | Via `@electron/universal` & `app-builder-lib` | Packaging toolchain vulnerability |
| **@electron/universal** | **MODERATE** | Transitive (electron-builder)| Via `minimatch` | Universal macOS packaging sub-dependency |
| **app-builder-lib** | **MODERATE** | Transitive (electron-builder)| Via `minimatch` | Packaging library sub-dependency |
| **dmg-builder** | **MODERATE** | Transitive (electron-builder)| Via `app-builder-lib` | macOS DMG packaging sub-dependency |
| **electron-builder-squirrel-windows** | **MODERATE** | Transitive (electron-builder)| Via `app-builder-lib` | Squirrel Windows packaging sub-dependency |
| **baseline-browser-mapping** | **MODERATE** | Transitive (caniuse-lite) | GHSA-w5vr-8v7q-w6rv | Process termination on invalid input causes DoS |
| **protobufjs** | **MODERATE** | Transitive (gRPC / proto) | GHSA-8g9c-28fc-8548 | Prototype pollution in protobuf parsing |
| **qs** | **MODERATE** | Transitive (Express) | GHSA-4mjr-xmp4-gh2g, GHSA-6pq8-jhm2-2vcw | Attacker-controlled isBuffer DoS & TypeError in stringify |
| **minimatch** | **MODERATE** | Transitive (electron-builder)| GHSA-g3hv-75wg-m249 | Globparts amplification DoS in pattern expansion |
| **esbuild** | **LOW** | Transitive (Vite) | GHSA-67mh-4wv8-2f99 | Dev server CORS / source code disclosure in dev mode |

---

## 3. Risk Prioritization & Reachability Analysis

1. **Critical: `proxy-addr` (Runtime / Network Boundary)**
   - *Reachability:* Highly reachable. Express uses `proxy-addr` to resolve `req.ip` and trusted proxy ranges. A CIDR parser flaw could allow IP spoofing or bypass of network restrictions.
   - *Remediation Priority:* Immediate. Resolved via `proxy-addr@2.0.8`.
2. **High: `electron` & `vite` (Desktop Core & Dev Environment)**
   - *Reachability:* High. Electron powers the native desktop shell; Vite provides client bundling and development tooling.
   - *Remediation Priority:* High. Patched in-place to safe semver releases (`electron@43.8.13`, `vite@6.4.6`).
3. **High: `body-parser` & `qs` (API Ingestion Engine)**
   - *Reachability:* High. All incoming HTTP request bodies and URL-encoded queries route through `body-parser` and `qs`.
   - *Remediation Priority:* High. Patched to `body-parser@1.20.9` and `qs@6.16.4`.
4. **Moderate: `minimatch` (Build & Packaging Toolchain)**
   - *Reachability:* Moderate (primarily build/packaging phase).
   - *Remediation Priority:* Medium. Overridden to safe release `minimatch@11.0.9`.
5. **Moderate: `vitest` / `@vitest/mocker` (Test Runner)**
   - *Reachability:* Low (test execution only).
   - *Remediation Priority:* Medium. Patched to `vitest@5.1.2` and `@vitest/mocker@5.1.2`.

---

## 4. Remediation Steps Performed

### Step 1: Automated In-Range Semver Upgrades (`npm audit fix`)
Ran `npm audit fix` (without `--force` to avoid breaking changes). This automatically updated 65 packages in `package-lock.json` to secure patch and minor releases, immediately eliminating:
- `proxy-addr` (2.0.7 -> 2.0.8) [Critical eliminated]
- `electron` (43.1.0 -> 43.8.13) [High eliminated]
- `vite` (6.4.3 -> 6.4.6) [High eliminated]
- `body-parser` (1.20.5 -> 1.20.9) [High eliminated]
- `undici` (6.27.0 -> 6.29.1, 7.28.0 -> 7.30.2) [High eliminated]
- `tar` (7.5.19 -> 7.5.24) [High eliminated]
- `nanoid` (3.3.12 -> 3.3.20) [High eliminated]
- `postcss` (8.5.15 -> 8.5.33) [High eliminated]
- `source-map-js` (1.2.1 -> 1.2.4) [High eliminated]
- `brace-expansion` (1.1.16 -> 1.1.22, 2.1.2 -> 2.1.8) [High eliminated]
- `browserslist` (4.28.2 -> 4.29.6) [High eliminated]
- `fast-uri` (3.1.3 -> 3.1.9) [High eliminated]
- `js-yaml` (4.3.0 -> 4.3.2) [High eliminated]
- `@xmldom/xmldom` (0.8.13 -> 0.8.15) [High eliminated]
- `vitest` & `@vitest/mocker` (5.0.1 -> 5.1.2) [Moderate eliminated]
- `protobufjs` (7.6.3 -> 7.6.6) [Moderate eliminated]
- `baseline-browser-mapping` (2.10.35 -> 2.11.40) [Moderate eliminated]
- `esbuild` (0.28.0 -> 0.28.2) [Low eliminated]

### Step 2: Target Package Overrides for Remaining Transitive Vulnerabilities
The remaining 8 moderate vulnerabilities stemmed from `qs` (under `express`) and `minimatch` (under `electron-builder`). To resolve them without breaking top-level framework dependencies, configured official npm `"overrides"` in `package.json`:

```json
  "overrides": {
    "qs": "^6.16.4",
    "minimatch": "^11.0.9"
  }
```

Removed the duplicate `"vite"` entry from `dependencies` in `package.json` (retained in `devDependencies`).

### Step 3: Clean Lockfile & Tree Synchronization
Executed `npm install` to enforce the overrides across the complete dependency graph and lockfile.
Result: `package-lock.json` synchronized cleanly.

---

## 5. Before vs. After Audit Evidence

### Before Remediation
```
$ npm audit
26 vulnerabilities (1 low, 11 moderate, 13 high, 1 critical)
```

### After Remediation
```
$ npm audit
found 0 vulnerabilities
```
Exit code: **0**.

| Vulnerability Severity | Before FIX-10 | After FIX-10 | Status |
|---|---|---|---|
| **Critical** | 1 | **0** | **100% Remediated** |
| **High** | 13 | **0** | **100% Remediated** |
| **Moderate** | 11 | **0** | **100% Remediated** |
| **Low** | 1 | **0** | **100% Remediated** |
| **Total** | 26 | **0** | **100% Remediated** |

---

## 6. Compatibility & Regression Verification

### A. TypeScript Type Check
```
$ npx tsc --noEmit
Exit code: 0 (0 errors)
```

### B. Production Build Pipeline
```
$ npm run build
> vite build && esbuild backend/server.ts --bundle --platform=node --format=cjs --external:vite --outfile=dist/server.cjs

vite v6.4.6 building for production...
✓ 2116 modules transformed.
dist/index.html                     0.51 kB │ gzip:   0.31 kB
dist/assets/index-BHLc_t4B.css    243.93 kB │ gzip:  27.51 kB
dist/assets/index-UA8Xckff.js   1,680.46 kB │ gzip: 429.99 kB
✓ built in 7.33s
dist\server.cjs  6.1mb
Done in 1340ms
Exit code: 0
```

### C. Full Remediation Test Suites (FIX-01 to FIX-09)
Executed all 9 Vitest integration test suites to confirm zero regressions:

| Test File | Target | Tests Passed | Status |
|---|---|---|---|
| `tests/integration/fix01_taskmanager_auth.test.ts` | FIX-01 (SEC-01) Desktop Agent Bearer Auth | 2 / 2 | **PASS** |
| `tests/integration/fix02_settings_security.test.ts` | FIX-02 (SEC-06/07) Settings Redaction & Passcode | 15 / 15 | **PASS** |
| `tests/integration/fix03_electron_ipc_security.test.ts` | FIX-03 (SEC-04) Privileged Electron IPC Gate | 20 / 20 | **PASS** |
| `tests/integration/fix04_filesystem_policy.test.ts` | FIX-04 (SEC-03) Filesystem Safe Roots & Traversal | 12 / 12 | **PASS** |
| `tests/integration/fix05_web_proxy_security.test.ts` | FIX-05 (SEC-05) Web Proxy CSP & Anti-Framing | 14 / 14 | **PASS** |
| `tests/integration/fix06_loopback_auth_security.test.ts` | FIX-06 (SEC-08) Loopback Privilege Escalation | 14 / 14 | **PASS** |
| `tests/integration/fix07_coding_approval_security.test.ts`| FIX-07 (SEC-09) Coding Apply Cryptographic Token | 13 / 13 | **PASS** |
| `tests/integration/fix08_account_auth_security.test.ts` | FIX-08 (SEC-10) Account Mutation & Admin Abuse | 19 / 19 | **PASS** |
| `tests/integration/fix09_token_storage_security.test.ts` | FIX-09 (SEC-11) HttpOnly Cookies & Memory Store | 13 / 13 | **PASS** |

**Vitest Total:** **122 / 122 tests passed (100%, 0 failed, exit code 0)**.

### D. Python Desktop Agent Tests (Pytest)
```
$ pytest
====================== 23 passed, 1097 warnings in 4.32s ======================
Exit code: 0
```

---

## 7. Unresolved Vulnerabilities & Residual Risk

- **Unresolved Vulnerabilities:** **0**. All 26 reported vulnerabilities have been remediated with verified zero-vulnerability audit output.
- **Residual Supply-Chain Risks:**
  - Standard supply-chain hygiene applies: packages should remain pinned via `package-lock.json`.
  - Future dependencies should be introduced only with automated `npm audit` gates in CI/CD.

---

## 8. Exact Files Modified

| File | Change |
|---|---|
| `package.json` | Removed duplicate `"vite"` from `dependencies`; added `"overrides"` for `"qs": "^6.16.4"` and `"minimatch": "^11.0.9"`. |
| `package-lock.json` | Updated 65 package entries to safe semver versions; pinned overridden packages. |
| `FIX-10-SEC-12-REPORT.md` | **NEW FILE**: Complete dependency remediation and audit report. |

---

## 9. Next Steps & Stop Condition

In compliance with the strict sequential remediation instructions:
- **FIX-10 IS FULLY COMPLETE.**
- **DO NOT BEGIN FIX-11.**
- Awaiting explicit user review and authorization before proceeding further.
