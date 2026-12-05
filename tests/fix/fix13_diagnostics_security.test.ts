import { describe, it, expect, beforeEach, afterEach } from "vitest";
import http from "http";
import fs from "fs";
import path from "path";
import { createHttpApp } from "../../backend/gateway/HttpGateway.ts";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager.ts";
import { sanitizeError } from "../../backend/security/PermissionManager.ts";
import { boundedLogStore } from "../../backend/diagnostics/RuntimeObservability.ts";

describe("FIX-13 (SEC-15) — Verbose Diagnostics & Sensitive Information Exposure Suite", () => {
  let server: http.Server;
  let baseUrl: string;
  const tempLogsDir = boundedLogStore.getLogsDir();

  beforeEach(async () => {
    identityAuthManager.resetForTesting();

    const app = createHttpApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("1. sanitizeError Multi-Layered Redaction", () => {
    it("strips Windows and Unix filesystem paths from error messages", () => {
      const winError = "Failed to open configuration at C:\\Users\\Administrator\\AppData\\Local\\Myraa\\config.json: Access denied";
      const sanitizedWin = sanitizeError(winError);
      expect(sanitizedWin).not.toContain("C:\\Users\\Administrator");
      expect(sanitizedWin).toContain("[PATH_REDACTED]");

      const unixError = "Cannot access /home/operator/.config/myraa/secrets.env: File not found";
      const sanitizedUnix = sanitizeError(unixError);
      expect(sanitizedUnix).not.toContain("/home/operator/.config");
      expect(sanitizedUnix).toContain("[PATH_REDACTED]");
    });

    it("strips JavaScript V8 stack traces and node internal references", () => {
      const stackError = `Error: Connection timeout
    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1605:16)
    at TCPConnectWrap.callbackTrampoline (node:internal/async_hooks:130:17)
    at HttpGateway.handleRequest (D:\\SORA AI\\Sora AI\\backend\\gateway\\HttpGateway.ts:1120:15)`;

      const sanitized = sanitizeError(stackError);
      expect(sanitized).not.toContain("at TCPConnectWrap");
      expect(sanitized).not.toContain("HttpGateway.ts:1120:15");
      expect(sanitized).not.toContain("node:internal");
      expect(sanitized).toContain("Connection timeout");
    });

    it("redacts Myraa authentication and refresh tokens", () => {
      const tokenError = "Authentication failed for token myraa_at_9948271038571029384710293847102938471029384710293847102938471029 and refresh 123e4567-e89b-12d3-a456-426614174000.myraa_rf_abcdef1234567890abcdef1234567890";
      const sanitized = sanitizeError(tokenError);
      expect(sanitized).not.toContain("myraa_at_9948271038571029384710293847102938471029384710293847102938471029");
      expect(sanitized).not.toContain("myraa_rf_abcdef1234567890abcdef1234567890");
      expect(sanitized).toContain("[AUTH_TOKEN_REDACTED]");
    });

    it("redacts Google / Gemini API keys and Bearer tokens", () => {
      const apiKeyError = "Gemini API rejected key AIzaSyD3x918_abcdefghijklmnopqrstuvwx with status 400";
      const bearerError = "Header authorization was Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.doNotLeakThisSignature";

      const sanitizedKey = sanitizeError(apiKeyError);
      const sanitizedBearer = sanitizeError(bearerError);

      expect(sanitizedKey).not.toContain("AIzaSyD3x918_abcdefghijklmnopqrstuvwx");
      expect(sanitizedKey).toContain("AIza...[REDACTED]");

      expect(sanitizedBearer).not.toContain("doNotLeakThisSignature");
      expect(sanitizedBearer).toContain("Bearer [REDACTED]");
    });

    it("redacts passwords, passcodes, cookies, and secret parameters", () => {
      const secretJson = 'Failed processing payload {"username": "admin", "password": "super_secret_password_123", "passcode": "987654"}';
      const cookieError = "Request headers contained Cookie: session=abc12345; auth_token=secret_val";
      const queryError = "Database connect failed on mongodb://localhost:27017?password=mypassword&token=xyz789";

      const sanitizedJson = sanitizeError(secretJson);
      const sanitizedCookie = sanitizeError(cookieError);
      const sanitizedQuery = sanitizeError(queryError);

      expect(sanitizedJson).not.toContain("super_secret_password_123");
      expect(sanitizedJson).not.toContain("987654");
      expect(sanitizedCookie).not.toContain("session=abc12345");
      expect(sanitizedQuery).not.toContain("password=mypassword");
      expect(sanitizedQuery).not.toContain("token=xyz789");
    });
  });

  describe("2. Diagnostic Endpoints Authorization Enforcement", () => {
    it("rejects unauthenticated requests to /api/diagnostics/metrics with 401", async () => {
      const res = await fetch(`${baseUrl}/api/diagnostics/metrics`);
      expect(res.status).toBe(401);
      const data = await res.json();
      expect(data.error).toContain("MISSING_OPERATOR_TOKEN");
    });

    it("rejects standard (non-admin) operator sessions with 403 on /api/diagnostics/metrics", async () => {
      const { tokens } = identityAuthManager.createSession({
        deviceId: "dev_test_std",
        identityId: "user_standard",
        role: "standard",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });

      const res = await fetch(`${baseUrl}/api/diagnostics/metrics`, {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
      });
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toContain("Admin role required");
    });

    it("permits admin operator sessions to access /api/diagnostics/metrics", async () => {
      const { tokens } = identityAuthManager.createSession({
        deviceId: "dev_test_adm",
        identityId: "user_admin",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });

      const res = await fetch(`${baseUrl}/api/diagnostics/metrics`, {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.ok).toBe(true);
      expect(data.metrics).toBeDefined();
    });

    it("enforces admin authorization on /api/diagnostics/health", async () => {
      // 1. Unauthenticated -> 401
      const resUnauth = await fetch(`${baseUrl}/api/diagnostics/health`);
      expect(resUnauth.status).toBe(401);

      // 2. Standard operator -> 403
      const { tokens: stdTokens } = identityAuthManager.createSession({
        deviceId: "dev_test_std",
        identityId: "user_standard",
        role: "standard",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });
      const resStd = await fetch(`${baseUrl}/api/diagnostics/health`, {
        headers: { Authorization: `Bearer ${stdTokens.accessToken}` },
      });
      expect(resStd.status).toBe(403);

      // 3. Admin operator -> 200
      const { tokens: admTokens } = identityAuthManager.createSession({
        deviceId: "dev_test_adm",
        identityId: "user_admin",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });
      const resAdm = await fetch(`${baseUrl}/api/diagnostics/health`, {
        headers: { Authorization: `Bearer ${admTokens.accessToken}` },
      });
      expect(resAdm.status).toBe(200);
      const data = await resAdm.json();
      expect(data.ok).toBe(true);
      expect(data.health).toBeDefined();
    });

    it("enforces admin authorization on /api/diagnostics/events", async () => {
      // 1. Unauthenticated -> 401
      const resUnauth = await fetch(`${baseUrl}/api/diagnostics/events`);
      expect(resUnauth.status).toBe(401);

      // 2. Standard operator -> 403
      const { tokens: stdTokens } = identityAuthManager.createSession({
        deviceId: "dev_test_std",
        identityId: "user_standard",
        role: "standard",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });
      const resStd = await fetch(`${baseUrl}/api/diagnostics/events`, {
        headers: { Authorization: `Bearer ${stdTokens.accessToken}` },
      });
      expect(resStd.status).toBe(403);

      // 3. Admin operator -> 200
      const { tokens: admTokens } = identityAuthManager.createSession({
        deviceId: "dev_test_adm",
        identityId: "user_admin",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });
      const resAdm = await fetch(`${baseUrl}/api/diagnostics/events`, {
        headers: { Authorization: `Bearer ${admTokens.accessToken}` },
      });
      expect(resAdm.status).toBe(200);
      const data = await resAdm.json();
      expect(data.ok).toBe(true);
      expect(Array.isArray(data.events)).toBe(true);
    });
  });

  describe("3. Logs Endpoint Authorization & Content Redaction", () => {
    const testLogFile = path.join(tempLogsDir, "errors.log");

    beforeEach(() => {
      if (!fs.existsSync(tempLogsDir)) {
        fs.mkdirSync(tempLogsDir, { recursive: true });
      }
      // Write sensitive log lines containing paths and keys to errors.log
      const sampleLines = [
        "2026-11-27T10:00:00.000Z [ERROR] Failed operation at C:\\SecretPath\\System32\\driver.sys",
        "2026-11-27T10:01:00.000Z [INFO] Token myraa_at_1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef issued",
        "2026-11-27T10:02:00.000Z [WARN] API Key AIzaSyDummyKeyForTestingLogs12345678 quota exceeded",
      ].join("\n");
      fs.writeFileSync(testLogFile, sampleLines, "utf-8");
    });

    it("rejects unauthenticated and standard operator access to /api/logs/:file", async () => {
      // 1. Unauthenticated -> 401
      const resUnauth = await fetch(`${baseUrl}/api/logs/errors`);
      expect(resUnauth.status).toBe(401);

      // 2. Standard operator -> 403
      const { tokens: stdTokens } = identityAuthManager.createSession({
        deviceId: "dev_test_std",
        identityId: "user_standard",
        role: "standard",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });
      const resStd = await fetch(`${baseUrl}/api/logs/errors`, {
        headers: { Authorization: `Bearer ${stdTokens.accessToken}` },
      });
      expect(resStd.status).toBe(403);
    });

    it("rejects invalid log file requests with 400", async () => {
      const { tokens: admTokens } = identityAuthManager.createSession({
        deviceId: "dev_test_adm",
        identityId: "user_admin",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });

      const res = await fetch(`${baseUrl}/api/logs/secret_passwords`, {
        headers: { Authorization: `Bearer ${admTokens.accessToken}` },
      });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain("Invalid log file");
    });

    it("returns sanitized log lines with internal paths and tokens redacted", async () => {
      const { tokens: admTokens } = identityAuthManager.createSession({
        deviceId: "dev_test_adm",
        identityId: "user_admin",
        role: "admin",
        ipAddress: "127.0.0.1",
        userAgent: "TestAgent/1.0",
      });

      const res = await fetch(`${baseUrl}/api/logs/errors`, {
        headers: { Authorization: `Bearer ${admTokens.accessToken}` },
      });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.file).toBe("errors");
      expect(Array.isArray(data.lines)).toBe(true);

      const allOutput = data.lines.join("\n");
      // Must not contain raw Windows path
      expect(allOutput).not.toContain("C:\\SecretPath\\System32\\driver.sys");
      expect(allOutput).toContain("[PATH_REDACTED]");
      // Must not contain raw Myraa token
      expect(allOutput).not.toContain("myraa_at_1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef");
      expect(allOutput).toContain("[AUTH_TOKEN_REDACTED]");
      // Must not contain raw Gemini API key
      expect(allOutput).not.toContain("AIzaSyDummyKeyForTestingLogs12345678");
      expect(allOutput).toContain("AIza...[REDACTED]");
    });
  });
});

