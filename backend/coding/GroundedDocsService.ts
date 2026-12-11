/**
 * MYRAA — GroundedDocsService (Phase 16.6)
 *
 * Grounded Documentation & Dependency Compatibility Intelligence:
 * - Extracts actual project dependency versions from package.json / requirements.txt / pyproject.toml
 * - Integrates DocumentationRetriever, ProjectResearchBridge, and ContentSanitizer
 * - Treats ALL external documentation as UNTRUSTED DATA:
 *   * Validates every URL with isSsrfSafeUrl (blocks loopback, metadata, private LAN, non-HTTP)
 *   * Sanitizes and fences external text via ContentSanitizer (defangs HTML/prompt injection)
 *   * Rejects poisoned/prompt-injected sources from claim extraction and recommendations
 * - Verifies documented versions against installed project dependencies
 * - Flags deprecated APIs with explicit source citations
 * - Strictly separates observedFacts, inferredConclusions, and externalResearch
 */

import fs from "node:fs";
import path from "node:path";
import {
  DocumentationRetriever,
  OFFICIAL_DOC_HUBS,
} from "../knowledge/DocumentationRetriever.ts";
import { projectResearchBridge } from "../research/ProjectResearchBridge.ts";
import { isSsrfSafeUrl } from "../security/PermissionManager.ts";
import { contentSanitizer } from "../security/ContentSanitizer.ts";
import { securityPolicyEngine } from "../security/SecurityPolicyEngine.ts";
import { emergencyStopCoordinator } from "../remote/EmergencyStopCoordinator.ts";

export interface ProjectDependencyVersion {
  name: string;
  rawVersion: string;
  normalizedVersion: string;
  majorVersion?: number;
  minorVersion?: number;
  ecosystem: "npm" | "python";
  manifestPath: string;
}

export interface ExternalDocInput {
  title: string;
  url: string;
  content: string;
  library?: string;
  targetVersion?: string;
}

export type VersionMatchStatus =
  | "EXACT_OR_COMPATIBLE"
  | "VERSION_MISMATCH"
  | "UNVERIFIED_VERSION";

export type SourceTrustLevel = "official_doc" | "third_party_unverified" | "rejected_untrusted";

export interface DocCitation {
  citationId: string;
  title: string;
  url: string;
  domain: string;
  sourceTrust: SourceTrustLevel;
  library?: string;
  documentedVersion?: string;
  installedVersion?: string;
  versionMatch: VersionMatchStatus;
  excerpt: string;
}

export interface DeprecationFinding {
  api: string;
  library: string;
  reason: string;
  replacement?: string;
  citationId?: string;
  citationUrl?: string;
}

export interface GroundedDocEntry {
  url: string;
  title: string;
  domain: string;
  sourceTrust: SourceTrustLevel;
  library?: string;
  documentedVersion?: string;
  installedVersion?: string;
  versionMatch: VersionMatchStatus;
  fencedContent: string;
  promptInjectionDetected: boolean;
  rejected: boolean;
  rejectionReason?: string;
}

export interface RejectedDocSource {
  url: string;
  title?: string;
  reason: string;
  category: "SSRF_BLOCKED" | "PROMPT_INJECTION" | "NETWORK_BLOCKED" | "INVALID_URL";
}

export interface GroundedDocsReport {
  workspaceRoot?: string;
  dependencies: ProjectDependencyVersion[];
  citations: DocCitation[];
  deprecationFindings: DeprecationFinding[];
  rejectedSources: RejectedDocSource[];
  observedFacts: string[];
  inferredConclusions: string[];
  externalResearch: GroundedDocEntry[];
  warnings: string[];
}

export interface GroundDocumentationRequest {
  workspaceRoot?: string;
  query?: string;
  libraries?: string[];
  externalDocs?: ExternalDocInput[];
  codeToInspect?: string;
  fetchLive?: boolean;
  maxLiveDocs?: number;
}

const ADDITIONAL_OFFICIAL_DOMAINS: Record<string, string[]> = {
  vitest: ["vitest.dev"],
  pydantic: ["docs.pydantic.dev", "pydantic.dev"],
  pytest: ["docs.pytest.org"],
  python: ["docs.python.org", "pypi.org"],
  typescript: ["www.typescriptlang.org", "typescriptlang.org"],
  nodejs: ["nodejs.org"],
  node: ["nodejs.org"],
  express: ["expressjs.com"],
  fastapi: ["fastapi.tiangolo.com"],
};

interface KnownDeprecatedApiRule {
  pattern: RegExp;
  api: string;
  library: string;
  reason: string;
  replacement: string;
  minMajorRemovedOrDeprecated?: number;
  officialDocUrl: string;
}

const KNOWN_DEPRECATED_APIS: KnownDeprecatedApiRule[] = [
  {
    pattern: /\bReactDOM\.render\s*\(/,
    api: "ReactDOM.render()",
    library: "react",
    reason: "Deprecated in React 18 and removed in React 19.",
    replacement: "createRoot(container).render(...)",
    minMajorRemovedOrDeprecated: 18,
    officialDocUrl: "https://react.dev/blog/2022/03/08/react-18-upgrade-guide",
  },
  {
    pattern: /\bUNSAFE_componentWillMount\b|\bcomponentWillMount\b/,
    api: "componentWillMount",
    library: "react",
    reason: "Legacy lifecycle deprecated in modern React.",
    replacement: "useEffect() hook or constructor initialization",
    minMajorRemovedOrDeprecated: 16,
    officialDocUrl: "https://react.dev/reference/react/Component",
  },
  {
    pattern: /\bnew\s+Buffer\s*\(/,
    api: "new Buffer()",
    library: "node",
    reason: "Deprecated and security-unsafe due to uninitialized memory allocation.",
    replacement: "Buffer.from() or Buffer.alloc()",
    officialDocUrl: "https://nodejs.org/api/buffer.html",
  },
  {
    pattern: /\bfs\.exists\s*\(/,
    api: "fs.exists()",
    library: "node",
    reason: "Deprecated callback signature (does not follow error-first convention).",
    replacement: "fs.stat() or fs.access()",
    officialDocUrl: "https://nodejs.org/api/fs.html",
  },
  {
    pattern: /\burl\.parse\s*\(/,
    api: "url.parse()",
    library: "node",
    reason: "Deprecated Node.js Legacy URL API with parser inconsistencies.",
    replacement: "new URL(input)",
    officialDocUrl: "https://nodejs.org/api/url.html",
  },
  {
    pattern: /\.dict\s*\(/,
    api: "BaseModel.dict()",
    library: "pydantic",
    reason: "Deprecated in Pydantic v2 in favor of model_dump().",
    replacement: "model_dump()",
    minMajorRemovedOrDeprecated: 2,
    officialDocUrl: "https://docs.pydantic.dev/latest/migration/",
  },
];

function parseSemverTuple(raw: string): { normalized: string; major?: number; minor?: number } {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^[\^~>=<=\s]+/, "")
    .split(/\s+/)[0]
    .replace(/^v/i, "");
  const match = cleaned.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) {
    return { normalized: cleaned || raw };
  }
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : undefined;
  const patch = match[3] !== undefined ? Number(match[3]) : undefined;
  const normalized = [major, minor, patch].filter((n) => n !== undefined).join(".");
  return { normalized, major, minor };
}

function isDomainMatch(hostname: string, domain: string): boolean {
  const h = hostname.toLowerCase();
  const d = domain.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

function classifySourceTrust(url: string, libraryHint?: string): {
  domain: string;
  trust: SourceTrustLevel;
} {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase();

    for (const hub of OFFICIAL_DOC_HUBS) {
      if (hub.domains.some((d) => isDomainMatch(hostname, d))) {
        return { domain: hostname, trust: "official_doc" };
      }
    }
    for (const domains of Object.values(ADDITIONAL_OFFICIAL_DOMAINS)) {
      if (domains.some((d) => isDomainMatch(hostname, d))) {
        return { domain: hostname, trust: "official_doc" };
      }
    }
    if (libraryHint) {
      const hub = DocumentationRetriever.findHub(libraryHint);
      if (hub && hub.domains.some((d) => isDomainMatch(hostname, d))) {
        return { domain: hostname, trust: "official_doc" };
      }
    }
    return { domain: hostname, trust: "third_party_unverified" };
  } catch {
    return { domain: "invalid", trust: "rejected_untrusted" };
  }
}

function extractMentionedVersion(text: string, libraryName?: string): {
  documentedVersion?: string;
  major?: number;
} {
  if (libraryName) {
    const escaped = libraryName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const libRegex = new RegExp(`\\b${escaped}[\\s@/:-]*v?(\\d+(?:\\.\\d+){0,2})`, "i");
    const match = text.match(libRegex);
    if (match) {
      return { documentedVersion: match[1], major: Number(match[1].split(".")[0]) };
    }
  }
  const genericMatch = text.match(/\bversion\s+v?(\d+(?:\.\d+){0,2})\b/i);
  if (genericMatch) {
    return { documentedVersion: genericMatch[1], major: Number(genericMatch[1].split(".")[0]) };
  }
  return {};
}

export class GroundedDocsService {
  private isWithinWorkspace(workspaceRoot: string, targetPath: string): boolean {
    const absRoot = path.resolve(workspaceRoot);
    const absTarget = path.resolve(targetPath);
    if (process.platform === "win32") {
      return (
        absTarget.toLowerCase() === absRoot.toLowerCase() ||
        absTarget.toLowerCase().startsWith(`${absRoot.toLowerCase()}${path.sep}`)
      );
    }
    return absTarget === absRoot || absTarget.startsWith(`${absRoot}${path.sep}`);
  }

  /**
   * Reads actual dependency versions from package.json and Python manifests
   * strictly within workspaceRoot.
   */
  extractProjectDependencies(workspaceRoot?: string): ProjectDependencyVersion[] {
    if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
      return [];
    }
    const root = path.resolve(workspaceRoot);
    const results: ProjectDependencyVersion[] = [];

    const npmManifestCandidates = [
      path.join(root, "package.json"),
      path.join(root, "frontend", "package.json"),
      path.join(root, "backend", "package.json"),
    ];

    for (const manifestPath of npmManifestCandidates) {
      if (!this.isWithinWorkspace(root, manifestPath) || !fs.existsSync(manifestPath)) {
        continue;
      }
      try {
        const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
        const sections = ["dependencies", "devDependencies", "peerDependencies"];
        for (const section of sections) {
          const deps = raw[section];
          if (!deps || typeof deps !== "object" || Array.isArray(deps)) continue;
          for (const [name, versionVal] of Object.entries(deps as Record<string, unknown>)) {
            if (typeof versionVal !== "string") continue;
            const parsed = parseSemverTuple(versionVal);
            results.push({
              name,
              rawVersion: versionVal,
              normalizedVersion: parsed.normalized,
              majorVersion: parsed.major,
              minorVersion: parsed.minor,
              ecosystem: "npm",
              manifestPath: path.relative(root, manifestPath).replace(/\\/g, "/"),
            });
          }
        }
      } catch {
        /* ignore malformed manifest */
      }
    }

    const pythonManifestCandidates = [
      path.join(root, "requirements.txt"),
      path.join(root, "backend", "requirements.txt"),
      path.join(root, "pyproject.toml"),
    ];

    for (const manifestPath of pythonManifestCandidates) {
      if (!this.isWithinWorkspace(root, manifestPath) || !fs.existsSync(manifestPath)) {
        continue;
      }
      try {
        const content = fs.readFileSync(manifestPath, "utf8");
        const relPath = path.relative(root, manifestPath).replace(/\\/g, "/");
        for (const line of content.split(/\r?\n/)) {
          const clean = line.trim();
          if (!clean || clean.startsWith("#") || clean.startsWith("[")) continue;
          const reqMatch = clean.match(/^([A-Za-z0-9_.-]+)\s*(==|>=|<=|~=|!=|>|<)\s*([0-9][^\s,;]*)/);
          const tomlMatch = !reqMatch
            ? clean.match(/^["']?([A-Za-z0-9_.-]+)\s*(==|>=|<=|~=|!=|>|<)\s*([0-9][^"'\s,;]*)["']?/)
            : null;
          const m = reqMatch || tomlMatch;
          if (!m) continue;
          const parsed = parseSemverTuple(m[3]);
          results.push({
            name: m[1].toLowerCase(),
            rawVersion: `${m[2]}${m[3]}`,
            normalizedVersion: parsed.normalized,
            majorVersion: parsed.major,
            minorVersion: parsed.minor,
            ecosystem: "python",
            manifestPath: relPath,
          });
        }
      } catch {
        /* ignore unreadable python manifest */
      }
    }

    return results;
  }

  private findDependencyMatch(
    dependencies: ProjectDependencyVersion[],
    library?: string,
    text = "",
  ): ProjectDependencyVersion | undefined {
    if (library) {
      const target = library.toLowerCase();
      const direct = dependencies.find(
        (d) =>
          d.name.toLowerCase() === target ||
          d.name.toLowerCase().replace(/^@[^/]+\//, "") === target,
      );
      if (direct) return direct;
    }

    for (const dep of dependencies) {
      const shortName = dep.name.replace(/^@[^/]+\//, "").toLowerCase();
      if (shortName.length >= 3 && new RegExp(`\\b${shortName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)) {
        return dep;
      }
    }
    return undefined;
  }

  async groundDocumentation(request: GroundDocumentationRequest): Promise<GroundedDocsReport> {
    const dependencies = this.extractProjectDependencies(request.workspaceRoot);
    const observedFacts: string[] = [];
    const inferredConclusions: string[] = [];
    const externalResearch: GroundedDocEntry[] = [];
    const citations: DocCitation[] = [];
    const deprecationFindings: DeprecationFinding[] = [];
    const rejectedSources: RejectedDocSource[] = [];
    const warnings: string[] = [];

    if (request.workspaceRoot) {
      observedFacts.push(
        dependencies.length > 0
          ? `Discovered ${dependencies.length} dependency version specification(s) in '${request.workspaceRoot}'.`
          : `No npm or Python dependency manifests found under '${request.workspaceRoot}'.`,
      );
    }

    // Local project source context (strictly inside workspaceRoot)
    if (request.workspaceRoot && request.query && fs.existsSync(request.workspaceRoot)) {
      try {
        const localCtx = await projectResearchBridge.buildContext(request.workspaceRoot, request.query);
        if (localCtx && localCtx.relevantFiles.length > 0) {
          observedFacts.push(
            `Local codebase inspection matched ${localCtx.relevantFiles.length} file(s): ${localCtx.relevantFiles
              .slice(0, 5)
              .map((f) => f.path)
              .join(", ")}`,
          );
        }
      } catch {
        /* ignore non-fatal local scan error */
      }
    }

    const candidateDocs: ExternalDocInput[] = [...(request.externalDocs || [])];

    // Live documentation retrieval (optional, fail-closed under Emergency Stop / Lockdown)
    if (request.fetchLive) {
      const mode = securityPolicyEngine.getMode();
      if (emergencyStopCoordinator.isActive() || mode === "LOCKDOWN") {
        rejectedSources.push({
          url: "live://documentation-retriever",
          reason: `NETWORK_BLOCKED: Live documentation retrieval blocked because system mode is '${mode}'.`,
          category: "NETWORK_BLOCKED",
        });
        warnings.push("Live external documentation retrieval blocked by Emergency Stop / Lockdown policy.");
      } else {
        const topics = (request.libraries && request.libraries.length > 0)
          ? request.libraries
          : request.query
            ? [request.query]
            : [];
        const maxLive = Math.min(Math.max(request.maxLiveDocs ?? 3, 1), 6);

        for (const lib of topics.slice(0, 3)) {
          try {
            const results = await DocumentationRetriever.retrieveDocs(
              request.query ? `${lib} ${request.query}` : lib,
              lib,
            );
            for (const item of results.slice(0, maxLive)) {
              const ssrfCheck = await isSsrfSafeUrl(item.url);
              if (!ssrfCheck.safe) {
                rejectedSources.push({
                  url: item.url,
                  title: item.title,
                  reason: `SSRF_BLOCKED: ${ssrfCheck.reason}`,
                  category: "SSRF_BLOCKED",
                });
                continue;
              }
              try {
                const fetched = await DocumentationRetriever.fetchDocUrl(item.url);
                candidateDocs.push({
                  title: fetched.title || item.title,
                  url: fetched.url,
                  content: fetched.text,
                  library: lib,
                });
              } catch {
                candidateDocs.push({
                  title: item.title,
                  url: item.url,
                  content: item.snippet || item.title,
                  library: lib,
                });
              }
            }
          } catch {
            /* graceful offline degradation */
          }
        }
      }
    }

    // Validate, sanitize, fence, and version-match every external documentation input
    let citationCounter = 0;
    for (const doc of candidateDocs) {
      const cleanUrl = String(doc.url || "").trim();
      let ssrfOk = false;
      let ssrfReason = "Invalid or empty URL";
      if (cleanUrl) {
        try {
          const check = await isSsrfSafeUrl(cleanUrl, {
            skipDnsResolution: !request.fetchLive,
          });
          ssrfOk = check.safe;
          ssrfReason = check.reason || "SSRF validation failed";
        } catch (err: any) {
          ssrfOk = false;
          ssrfReason = err?.message || "Invalid URL";
        }
      }

      if (!ssrfOk) {
        rejectedSources.push({
          url: cleanUrl || "<empty>",
          title: doc.title,
          reason: `SSRF_BLOCKED: ${ssrfReason}`,
          category: "SSRF_BLOCKED",
        });
        warnings.push(`Rejected untrusted/SSRF URL '${cleanUrl}': ${ssrfReason}`);
        continue;
      }

      const { domain, trust } = classifySourceTrust(cleanUrl, doc.library);
      const sandbox = contentSanitizer.sanitizeWebContent(doc.content || "", {
        url: cleanUrl,
        title: doc.title,
      });

      const isInjectionDetected = sandbox.injectionScan.hasInjectionAttempt;
      if (isInjectionDetected) {
        const reason = `PROMPT_INJECTION_DETECTED (score=${sandbox.injectionScan.score}): ${sandbox.injectionScan.matchedPatterns.join(", ")}`;
        rejectedSources.push({
          url: cleanUrl,
          title: doc.title,
          reason,
          category: "PROMPT_INJECTION",
        });
        warnings.push(`Rejected external doc '${doc.title}' (${domain}) due to prompt-injection patterns.`);
        externalResearch.push({
          url: cleanUrl,
          title: doc.title,
          domain,
          sourceTrust: "rejected_untrusted",
          library: doc.library,
          versionMatch: "UNVERIFIED_VERSION",
          fencedContent: sandbox.fencedText,
          promptInjectionDetected: true,
          rejected: true,
          rejectionReason: reason,
        });
        continue;
      }

      const matchedDep = this.findDependencyMatch(
        dependencies,
        doc.library,
        `${doc.title} ${sandbox.injectionScan.sanitizedText}`,
      );
      const docVerInfo = doc.targetVersion
        ? {
            documentedVersion: parseSemverTuple(doc.targetVersion).normalized,
            major: parseSemverTuple(doc.targetVersion).major,
          }
        : extractMentionedVersion(
            `${doc.title}\n${sandbox.injectionScan.sanitizedText}`,
            doc.library || matchedDep?.name,
          );

      let versionMatch: VersionMatchStatus = "UNVERIFIED_VERSION";
      if (matchedDep && docVerInfo.major !== undefined && matchedDep.majorVersion !== undefined) {
        if (docVerInfo.major === matchedDep.majorVersion) {
          versionMatch = "EXACT_OR_COMPATIBLE";
          observedFacts.push(
            `Installed dependency '${matchedDep.name}@${matchedDep.rawVersion}' matches documentation major v${docVerInfo.major} (${domain}).`,
          );
        } else {
          versionMatch = "VERSION_MISMATCH";
          const mismatchMsg = `Version mismatch for '${matchedDep.name}': project uses '${matchedDep.rawVersion}' (v${matchedDep.majorVersion}), while doc '${doc.title}' targets v${docVerInfo.documentedVersion || docVerInfo.major}.`;
          warnings.push(mismatchMsg);
          inferredConclusions.push(mismatchMsg);
        }
      } else if (matchedDep) {
        observedFacts.push(
          `Project has '${matchedDep.name}@${matchedDep.rawVersion}'; documentation (${domain}) did not pin a distinct major version.`,
        );
      }

      citationCounter += 1;
      const citationId = `DOC-${citationCounter}`;
      const citation: DocCitation = {
        citationId,
        title: doc.title,
        url: cleanUrl,
        domain,
        sourceTrust: trust,
        library: doc.library || matchedDep?.name,
        documentedVersion: docVerInfo.documentedVersion,
        installedVersion: matchedDep?.rawVersion,
        versionMatch,
        excerpt: sandbox.injectionScan.sanitizedText.slice(0, 260),
      };
      citations.push(citation);

      externalResearch.push({
        url: cleanUrl,
        title: doc.title,
        domain,
        sourceTrust: trust,
        library: doc.library || matchedDep?.name,
        documentedVersion: docVerInfo.documentedVersion,
        installedVersion: matchedDep?.rawVersion,
        versionMatch,
        fencedContent: sandbox.fencedText,
        promptInjectionDetected: false,
        rejected: false,
      });

      // Extract doc-backed deprecation notices against installed dependencies
      const docTextLower = sandbox.injectionScan.sanitizedText.toLowerCase();
      if (docTextLower.includes("deprecated") && matchedDep) {
        inferredConclusions.push(
          `[${citationId}] Documentation (${cleanUrl}) reports deprecations relevant to installed '${matchedDep.name}@${matchedDep.rawVersion}'.`,
        );
      }
    }

    // Check supplied codeToInspect for deprecated API usage grounded in citations or official hub rules
    const inspectionTarget = String(request.codeToInspect || "");
    if (inspectionTarget) {
      for (const rule of KNOWN_DEPRECATED_APIS) {
        if (!rule.pattern.test(inspectionTarget)) continue;
        const dep = dependencies.find(
          (d) =>
            d.name.toLowerCase() === rule.library.toLowerCase() ||
            d.name.toLowerCase().endsWith(`/${rule.library.toLowerCase()}`),
        );
        const matchingCitation = citations.find(
          (c) => c.library?.toLowerCase() === rule.library.toLowerCase() || c.url.includes(rule.library),
        );
        const depVersionApplies =
          rule.minMajorRemovedOrDeprecated === undefined ||
          dep?.majorVersion === undefined ||
          dep.majorVersion >= rule.minMajorRemovedOrDeprecated;

        if (depVersionApplies) {
          deprecationFindings.push({
            api: rule.api,
            library: rule.library,
            reason: dep
              ? `${rule.reason} (Installed: ${dep.name}@${dep.rawVersion})`
              : rule.reason,
            replacement: rule.replacement,
            citationId: matchingCitation?.citationId,
            citationUrl: matchingCitation?.url || rule.officialDocUrl,
          });
          inferredConclusions.push(
            `Deprecated API detected: '${rule.api}' -> prefer '${rule.replacement}' [Source: ${
              matchingCitation?.url || rule.officialDocUrl
            }].`,
          );
        }
      }
    }

    return {
      workspaceRoot: request.workspaceRoot,
      dependencies,
      citations,
      deprecationFindings,
      rejectedSources,
      observedFacts,
      inferredConclusions,
      externalResearch,
      warnings,
    };
  }
}

export const groundedDocsService = new GroundedDocsService();
