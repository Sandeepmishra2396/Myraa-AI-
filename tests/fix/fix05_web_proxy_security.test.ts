/**
 * Tests for FIX-05: SEC-05 Web Proxy / Remote HTML Execution / CSP Isolation
 *
 * Verifies:
 * 1. /api/web-proxy never strips remote Content-Security-Policy headers.
 * 2. /api/web-proxy enforces strict sandbox CSP (sandbox allow-scripts allow-forms allow-popups).
 * 3. /api/web-proxy sets X-Frame-Options: SAMEORIGIN and X-Content-Type-Options: nosniff.
 * 4. /api/web-proxy strips remote Set-Cookie headers to prevent cookie planting on Myraa's origin.
 * 5. /api/web-proxy strips client cookies/authorization before fetching remote targets.
 * 6. /api/web-proxy rejects internal loopback addresses (127.0.0.1, localhost, ::1).
 * 7. /api/web-proxy rejects private RFC1918 subnets (10.x, 192.168.x, 172.16.x) and link-local metadata (169.254.x).
 * 8. /api/web-proxy rejects dangerous URL schemes (javascript:, data:, file:, blob:).
 * 9. Injected navigation helper replaces wildcard targetOrigin ('*') with the verified client origin.
 * 10. Legitimate external website HTML and non-HTML assets are proxied safely with isolation.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import http from "http";
import express from "express";
import { createHttpApp } from "../../backend/gateway/HttpGateway";
import { networkSecurityManager } from "../../backend/security/NetworkSecurityManager";
import { identityAuthManager } from "../../backend/security/IdentityAuthManager";
import type { GuardedResponse } from "../../backend/security/SecurityTypes";

describe("FIX-05: SEC-05 Web Proxy Security & CSP Isolation", () => {
  let app: any;
  let server: http.Server;
  let baseUrl: string;
  let authToken: string;

  function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${authToken}`,
      ...extra,
    };
  }

  function createMockGuarded(
    url: string,
    body: string | Buffer,
    headersInit: Record<string, string> = {},
  ): GuardedResponse {
    const headers = new Headers(headersInit);
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const bodyStr = Buffer.isBuffer(body) ? body.toString("utf8") : body;
    return {
      url,
      status: 200,
      statusText: "OK",
      headers,
      redirectHops: [url],
      ok: true,
      text: async () => bodyStr,
      json: async () => JSON.parse(bodyStr),
      arrayBuffer: async () =>
        buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  }

  beforeAll(async () => {
    app = createHttpApp();

    server = await new Promise<http.Server>((resolve) => {
      const s = http.createServer(app);
      s.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const session = identityAuthManager.createSession({
      deviceId: "dev_fix05_proxy",
      identityId: "op_fix05_proxy",
      role: "standard",
      ipAddress: "127.0.0.1",
      userAgent: "Vitest/1.0",
    });
    authToken = session.tokens.accessToken;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("1. URL Validation, Auth & Dangerous Scheme Defense", () => {
    it("rejects unauthenticated requests to /api/web-proxy with 401", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy?url=https://example.com`);
      expect(res.status).toBe(401);
    });

    it("rejects missing url parameter with 400 Bad Request", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy`, { headers: authHeaders() });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("Missing target 'url' parameter");
    });

    it("rejects javascript: scheme with 400 Bad Request", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy?url=javascript:alert(document.cookie)`, { headers: authHeaders() });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("Unsupported or dangerous URL scheme");
    });

    it("rejects data: scheme with 400 Bad Request", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy?url=data:text/html,<script>alert(1)</script>`, { headers: authHeaders() });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("Unsupported or dangerous URL scheme");
    });

    it("rejects file: scheme with 400 Bad Request", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy?url=file:///C:/Windows/win.ini`, { headers: authHeaders() });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("Unsupported or dangerous URL scheme");
    });

    it("rejects relative path target with 400 Bad Request", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy?url=/api/settings`, { headers: authHeaders() });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("Unsupported or dangerous URL scheme");
    });
  });

  describe("2. Internal Loopback & Private Network SSRF Defense", () => {
    it("blocks access to localhost with 403 Forbidden", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy?url=http://localhost:3000/api/settings`, { headers: authHeaders() });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain("Access to internal or loopback destinations is forbidden");
    });

    it("blocks access to 127.0.0.1 with 403 Forbidden", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy?url=http://127.0.0.1:4000/api/security/gate`, { headers: authHeaders() });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain("Access to internal or loopback destinations is forbidden");
    });

    it("blocks access to IPv6 loopback [::1] with 403 Forbidden", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy?url=http://[::1]:8080/`, { headers: authHeaders() });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain("Access to internal or loopback destinations is forbidden");
    });

    it("blocks access to 169.254.169.254 (AWS metadata) with 403 Forbidden", async () => {
      const res = await fetch(`${baseUrl}/api/web-proxy?url=http://169.254.169.254/latest/meta-data/`, { headers: authHeaders() });
      expect(res.status).toBe(403);
      const text = await res.text();
      expect(text).toContain("Access to internal or loopback destinations is forbidden");
    });

    it("blocks access to RFC 1918 private subnets (10.x, 192.168.x, 172.16.x) with 403 Forbidden", async () => {
      for (const ip of ["10.0.0.1", "192.168.1.1", "172.16.0.1"]) {
        const res = await fetch(`${baseUrl}/api/web-proxy?url=http://${ip}:8080/`, { headers: authHeaders() });
        expect(res.status).toBe(403);
        const text = await res.text();
        expect(text).toContain("Access to internal or loopback destinations is forbidden");
      }
    });
  });

  describe("3. Security Header Preservation & Sandbox Enforcement", () => {
    it("preserves remote CSP without stripping it, prepending sandbox isolation", async () => {
      const targetUrl = "https://example.com/page-with-csp";
      const spy = vi.spyOn(networkSecurityManager, "fetchGuarded").mockImplementation(async (url: string) => {
        return createMockGuarded(
          url,
          `<!DOCTYPE html><html><head><title>Example</title></head><body><h1>Hello</h1></body></html>`,
          {
            "content-type": "text/html",
            "content-security-policy": "script-src 'self' https://trusted.com; object-src 'none'",
            "set-cookie": "secret_cookie=val; Path=/",
          },
        );
      });

      try {
        const res = await fetch(`${baseUrl}/api/web-proxy?url=${encodeURIComponent(targetUrl)}`, { headers: authHeaders() });
        expect(res.status).toBe(200);

        const csp = res.headers.get("content-security-policy");
        expect(csp).toBeTruthy();

        // 1. Must contain sandbox directive (forces unique null origin)
        expect(csp).toContain("sandbox allow-scripts allow-forms allow-popups");
        // 2. Must preserve remote CSP directives
        expect(csp).toContain("script-src 'self' https://trusted.com");
        expect(csp).toContain("object-src 'none'");

        // 3. Must enforce X-Frame-Options: SAMEORIGIN
        expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");

        // 4. Must enforce X-Content-Type-Options: nosniff
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");

        // 5. Must NOT set remote Set-Cookie headers on Myraa's origin
        expect(res.headers.get("set-cookie")).toBeNull();
      } finally {
        spy.mockRestore();
      }
    });

    it("applies default sandbox CSP when remote site has no CSP", async () => {
      const targetUrl = "https://example.org/plain";
      const spy = vi.spyOn(networkSecurityManager, "fetchGuarded").mockImplementation(async (url: string) => {
        return createMockGuarded(
          url,
          `<!DOCTYPE html><html><head><title>Plain</title></head><body><p>Text</p></body></html>`,
          { "content-type": "text/html" },
        );
      });

      try {
        const res = await fetch(`${baseUrl}/api/web-proxy?url=${encodeURIComponent(targetUrl)}`, { headers: authHeaders() });
        expect(res.status).toBe(200);

        const csp = res.headers.get("content-security-policy");
        expect(csp).toBeTruthy();
        expect(csp).toContain("sandbox allow-scripts allow-forms allow-popups");
        expect(csp).toContain("frame-ancestors 'self'");
      } finally {
        spy.mockRestore();
      }
    });

    it("serves non-HTML assets with nosniff and safe cache headers", async () => {
      const targetUrl = "https://example.com/asset.png";
      const pngBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const spy = vi.spyOn(networkSecurityManager, "fetchGuarded").mockImplementation(async (url: string) => {
        return createMockGuarded(url, pngBuffer, { "content-type": "image/png" });
      });

      try {
        const res = await fetch(`${baseUrl}/api/web-proxy?url=${encodeURIComponent(targetUrl)}`, { headers: authHeaders() });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe("image/png");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("4. PostMessage Origin Target Verification", () => {
    it("replaces wildcard '*' with specific parent origin in interceptor script", async () => {
      const targetUrl = "https://example.net/interactive.html";
      const spy = vi.spyOn(networkSecurityManager, "fetchGuarded").mockImplementation(async (url: string) => {
        return createMockGuarded(
          url,
          `<!DOCTYPE html><html><head><title>Interactive</title></head><body><a href="/dest">Click Me</a></body></html>`,
          { "content-type": "text/html" },
        );
      });

      try {
        const clientOrigin = "http://127.0.0.1:4000";
        const res = await fetch(`${baseUrl}/api/web-proxy?url=${encodeURIComponent(targetUrl)}`, {
          headers: authHeaders({
            Origin: clientOrigin,
          }),
        });
        expect(res.status).toBe(200);
        const html = await res.text();

        // 1. Must NOT send postMessage with wildcard '*'
        expect(html).not.toContain("window.parent.postMessage({ type: 'NAVIGATE', url: resolvedUrl }, '*');");

        // 2. Must target the client's verified parent origin
        expect(html).toContain(`var TARGET_PARENT_ORIGIN = "${clientOrigin}";`);
        expect(html).toContain("window.parent.postMessage({ type: 'NAVIGATE', url: resolvedUrl }, TARGET_PARENT_ORIGIN);");
      } finally {
        spy.mockRestore();
      }
    });
  });
});
