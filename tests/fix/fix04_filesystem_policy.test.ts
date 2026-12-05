/**
 * Tests for FIX-04: SEC-03 Filesystem Access Scope & Safe Roots Policy.
 *
 * Verifies backend PermissionManager.isPathWithinSafeRoots and SecurityPolicyEngine argument validation:
 * 1. Safe roots include workspace directory and user Desktop/Documents/Downloads.
 * 2. Raw drive roots (C:\, D:\) are rejected.
 * 3. UNC and network paths (\\server\share, //host/path) are rejected.
 * 4. Directory traversal sequences (..) are rejected.
 * 5. Windows system directories (C:\Windows, System32, Program Files) are rejected.
 * 6. Credential and secret files (.ssh, id_rsa, .env, secrets.json) are rejected.
 * 7. Dynamic safe root registration/unregistration functions as expected.
 * 8. SecurityPolicyEngine blocks filesystem tools attempting to access unapproved paths.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "path";
import os from "os";
import fs from "fs";
import {
  isPathWithinSafeRoots,
  registerSafeRoot,
  unregisterSafeRoot,
  clearDynamicSafeRoots,
  getSafeRoots,
} from "../../backend/security/PermissionManager";
import { securityPolicyEngine } from "../../backend/security/SecurityPolicyEngine";

describe("FIX-04: SEC-03 Filesystem Access Scope & Safe Roots Policy", () => {
  const homeDir = os.homedir();
  const cwd = process.cwd();
  let tempWorkspaceDir: string;

  beforeEach(() => {
    tempWorkspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "myraa-ts-fs-test-"));
    registerSafeRoot(tempWorkspaceDir);
  });

  afterEach(() => {
    unregisterSafeRoot(tempWorkspaceDir);
    clearDynamicSafeRoots();
    try {
      if (fs.existsSync(tempWorkspaceDir)) {
        fs.rmSync(tempWorkspaceDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup error
    }
  });

  describe("PermissionManager.isPathWithinSafeRoots", () => {
    it("approves paths within registered safe roots and workspace", () => {
      const validFilePath = path.join(tempWorkspaceDir, "app.ts");
      expect(isPathWithinSafeRoots(validFilePath, tempWorkspaceDir)).toBe(true);

      const desktopFile = path.join(homeDir, "Desktop", "notes.txt");
      expect(isPathWithinSafeRoots(desktopFile)).toBe(true);

      const docsFile = path.join(homeDir, "Documents", "report.pdf");
      expect(isPathWithinSafeRoots(docsFile)).toBe(true);

      const cwdFile = path.join(cwd, "package.json");
      expect(isPathWithinSafeRoots(cwdFile)).toBe(true);
    });

    it("rejects raw Windows drive roots", () => {
      expect(isPathWithinSafeRoots("C:\\")).toBe(false);
      expect(isPathWithinSafeRoots("C:/")).toBe(false);
      expect(isPathWithinSafeRoots("D:\\")).toBe(false);
      expect(isPathWithinSafeRoots("D:/")).toBe(false);
      expect(isPathWithinSafeRoots("c:")).toBe(false);
      expect(isPathWithinSafeRoots("d:")).toBe(false);
    });

    it("rejects UNC and network paths", () => {
      expect(isPathWithinSafeRoots("\\\\attacker\\share\\malware.exe")).toBe(false);
      expect(isPathWithinSafeRoots("//evil.com/payload")).toBe(false);
      expect(isPathWithinSafeRoots("\\\\127.0.0.1\\c$\\Windows")).toBe(false);
    });

    it("rejects directory traversal sequences attempting to escape roots", () => {
      const traversalPath1 = path.join(tempWorkspaceDir, "..", "escaped.txt");
      expect(isPathWithinSafeRoots(traversalPath1, tempWorkspaceDir)).toBe(false);

      const traversalPath2 = path.join(homeDir, "Desktop", "..", "..", "Windows", "System32");
      expect(isPathWithinSafeRoots(traversalPath2)).toBe(false);

      expect(isPathWithinSafeRoots("../../etc/passwd")).toBe(false);
    });

    it("rejects protected Windows system folders", () => {
      expect(isPathWithinSafeRoots("C:\\Windows\\System32\\cmd.exe")).toBe(false);
      expect(isPathWithinSafeRoots("C:\\Windows\\notepad.exe")).toBe(false);
      expect(isPathWithinSafeRoots("C:\\Program Files\\app\\config.ini")).toBe(false);
      expect(isPathWithinSafeRoots("C:\\Program Files (x86)\\test")).toBe(false);
    });

    it("rejects protected secrets, private keys, and environment files", () => {
      const testCases = [
        path.join(tempWorkspaceDir, ".env"),
        path.join(tempWorkspaceDir, ".env.production"),
        path.join(tempWorkspaceDir, "secrets.json"),
        path.join(tempWorkspaceDir, "credentials.json"),
        path.join(tempWorkspaceDir, "id_rsa"),
        path.join(tempWorkspaceDir, "id_ed25519"),
        path.join(tempWorkspaceDir, ".ssh", "known_hosts"),
        path.join(tempWorkspaceDir, ".aws", "credentials"),
      ];

      for (const tc of testCases) {
        expect(isPathWithinSafeRoots(tc, tempWorkspaceDir)).toBe(false);
      }
    });

    it("manages dynamic safe roots accurately", () => {
      const customRoot = path.join(os.tmpdir(), "custom-safe-root");
      expect(getSafeRoots()).not.toContain(path.resolve(customRoot));

      registerSafeRoot(customRoot);
      expect(getSafeRoots()).toContain(path.resolve(customRoot));

      unregisterSafeRoot(customRoot);
      expect(getSafeRoots()).not.toContain(path.resolve(customRoot));
    });
  });

  describe("SecurityPolicyEngine Argument Validation for Filesystem Tools", () => {
    it("permits filesystem tool execution within safe root", async () => {
      const validPath = path.join(tempWorkspaceDir, "test.txt");
      const validation = await securityPolicyEngine.validateArguments("readFile", {
        path: validPath,
      });
      expect(validation.valid).toBe(true);
    });

    it("blocks filesystem tool execution targeting raw drive root", async () => {
      const validation = await securityPolicyEngine.validateArguments("readFile", {
        path: "C:\\",
      });
      expect(validation.valid).toBe(false);
      expect(validation.reason).toContain("outside the authorized workspace boundary");
    });

    it("blocks filesystem tool execution targeting Windows system folder", async () => {
      const validation = await securityPolicyEngine.validateArguments("createFile", {
        path: "C:\\Windows\\malicious.dll",
        content: "test",
      });
      expect(validation.valid).toBe(false);
      expect(validation.reason).toContain("outside the authorized workspace boundary");
    });

    it("blocks filesystem tool execution targeting UNC path", async () => {
      const validation = await securityPolicyEngine.validateArguments("openFolder", {
        folderPath: "\\\\attacker\\exfiltrate",
      });
      expect(validation.valid).toBe(false);
    });

    it("blocks filesystem tool execution targeting secret credentials", async () => {
      const secretFile = path.join(tempWorkspaceDir, ".env");
      const validation = await securityPolicyEngine.validateArguments("modifyFile", {
        path: secretFile,
        content: "KEY=VAL",
      });
      expect(validation.valid).toBe(false);
      expect(validation.reason).toContain("outside the authorized workspace boundary");
    });
  });
});
