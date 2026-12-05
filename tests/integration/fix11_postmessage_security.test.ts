import { describe, it, expect, vi } from "vitest";
import {
  safePostMessage,
  parseAndValidateNavigationMessage,
  parseAndValidateYouTubeErrorMessage,
  isTrustedMessageOrigin,
  validateMessageSource,
  TRUSTED_YOUTUBE_ORIGINS,
} from "../../frontend/lib/messageSecurity";

describe("FIX-11 (SEC-13) - PostMessage and Message Validation Security", () => {
  describe("safePostMessage", () => {
    it("strictly rejects wildcard '*' target origin", () => {
      const mockWindow = { postMessage: vi.fn() } as unknown as Window;
      expect(() => {
        safePostMessage(mockWindow, { test: "data" }, "*");
      }).toThrow(/Wildcard '\*' targetOrigin is prohibited/);
      expect(mockWindow.postMessage).not.toHaveBeenCalled();
    });

    it("strictly rejects empty or whitespace target origin", () => {
      const mockWindow = { postMessage: vi.fn() } as unknown as Window;
      expect(() => {
        safePostMessage(mockWindow, { test: "data" }, "");
      }).toThrow(/Wildcard '\*' targetOrigin is prohibited/);
      expect(() => {
        safePostMessage(mockWindow, { test: "data" }, "   ");
      }).toThrow(/Wildcard '\*' targetOrigin is prohibited/);
      expect(mockWindow.postMessage).not.toHaveBeenCalled();
    });

    it("strictly throws if target window is null or undefined", () => {
      expect(() => {
        safePostMessage(null, { test: "data" }, "https://trusted.example.com");
      }).toThrow(/Target window is null or undefined/);
    });

    it("successfully calls postMessage with explicit target origin", () => {
      const mockWindow = { postMessage: vi.fn() } as unknown as Window;
      const payload = { event: "command", func: "pauseVideo", args: "" };
      const origin = "https://www.youtube-nocookie.com";

      const dispatched = safePostMessage(mockWindow, payload, origin);

      expect(dispatched).toBe(true);
      expect(mockWindow.postMessage).toHaveBeenCalledTimes(1);
      expect(mockWindow.postMessage).toHaveBeenCalledWith(payload, origin);
    });
  });

  describe("isTrustedMessageOrigin & validateMessageSource", () => {
    it("correctly identifies trusted YouTube origins", () => {
      expect(isTrustedMessageOrigin("https://www.youtube.com", TRUSTED_YOUTUBE_ORIGINS)).toBe(true);
      expect(isTrustedMessageOrigin("https://www.youtube-nocookie.com", TRUSTED_YOUTUBE_ORIGINS)).toBe(true);
      expect(isTrustedMessageOrigin("https://evil-youtube.com", TRUSTED_YOUTUBE_ORIGINS)).toBe(false);
      expect(isTrustedMessageOrigin("http://www.youtube.com", TRUSTED_YOUTUBE_ORIGINS)).toBe(false);
      expect(isTrustedMessageOrigin(null, TRUSTED_YOUTUBE_ORIGINS)).toBe(false);
    });

    it("fails closed on message source validation if expected window is null or mismatched", () => {
      const win1 = {} as Window;
      const win2 = {} as Window;
      const validEvent = { source: win1 } as MessageEvent;

      expect(validateMessageSource(null, win1)).toBe(false);
      expect(validateMessageSource(validEvent, null)).toBe(false);
      expect(validateMessageSource(validEvent, win2)).toBe(false);
      expect(validateMessageSource(validEvent, win1)).toBe(true);
    });
  });

  describe("parseAndValidateNavigationMessage", () => {
    const trustedOrigin = "http://localhost:3000";
    const childWindow = {} as Window;

    it("successfully validates a legitimate NAVIGATE message", () => {
      const event = {
        origin: trustedOrigin,
        source: childWindow,
        data: {
          type: "NAVIGATE",
          url: "https://en.wikipedia.org/wiki/Main_Page",
        },
      } as MessageEvent;

      const result = parseAndValidateNavigationMessage(event, childWindow, trustedOrigin);
      expect(result).not.toBeNull();
      expect(result?.url).toBe("https://en.wikipedia.org/wiki/Main_Page");
    });

    it("successfully parses JSON stringified payload", () => {
      const event = {
        origin: trustedOrigin,
        source: childWindow,
        data: JSON.stringify({
          type: "NAVIGATE",
          url: "https://developer.mozilla.org/en-US/",
        }),
      } as MessageEvent;

      const result = parseAndValidateNavigationMessage(event, childWindow, trustedOrigin);
      expect(result).not.toBeNull();
      expect(result?.url).toBe("https://developer.mozilla.org/en-US/");
    });

    it("rejects message with mismatched origin", () => {
      const event = {
        origin: "https://attacker.com",
        source: childWindow,
        data: {
          type: "NAVIGATE",
          url: "https://en.wikipedia.org",
        },
      } as MessageEvent;

      const result = parseAndValidateNavigationMessage(event, childWindow, trustedOrigin);
      expect(result).toBeNull();
    });

    it("rejects message with mismatched source window", () => {
      const otherWindow = {} as Window;
      const event = {
        origin: trustedOrigin,
        source: otherWindow,
        data: {
          type: "NAVIGATE",
          url: "https://en.wikipedia.org",
        },
      } as MessageEvent;

      const result = parseAndValidateNavigationMessage(event, childWindow, trustedOrigin);
      expect(result).toBeNull();
    });

    it("rejects message when expected window is null", () => {
      const event = {
        origin: trustedOrigin,
        source: childWindow,
        data: {
          type: "NAVIGATE",
          url: "https://en.wikipedia.org",
        },
      } as MessageEvent;

      const result = parseAndValidateNavigationMessage(event, null, trustedOrigin);
      expect(result).toBeNull();
    });

    it("rejects malformed or unexpected payload types", () => {
      const badDataList = [
        null,
        undefined,
        123,
        "raw string not json",
        { type: "OTHER", url: "https://example.com" },
        { type: "NAVIGATE" }, // missing url
        { type: "NAVIGATE", url: 12345 }, // non-string url
        { type: "NAVIGATE", url: "" }, // empty url
      ];

      for (const badData of badDataList) {
        const event = {
          origin: trustedOrigin,
          source: childWindow,
          data: badData,
        } as MessageEvent;

        expect(parseAndValidateNavigationMessage(event, childWindow, trustedOrigin)).toBeNull();
      }
    });

    it("rejects dangerous URL protocols (javascript, data, file, blob)", () => {
      const dangerousUrls = [
        "javascript:alert(document.cookie)",
        "data:text/html,<script>alert(1)</script>",
        "file:///C:/Windows/System32/calc.exe",
        "blob:http://localhost:3000/some-guid",
        "vbscript:msgbox(1)",
        "ftp://example.com",
      ];

      for (const url of dangerousUrls) {
        const event = {
          origin: trustedOrigin,
          source: childWindow,
          data: { type: "NAVIGATE", url },
        } as MessageEvent;

        expect(parseAndValidateNavigationMessage(event, childWindow, trustedOrigin)).toBeNull();
      }
    });

    it("rejects private, loopback, and internal network navigation targets", () => {
      const internalUrls = [
        "http://localhost:8080/admin",
        "http://127.0.0.1:4000/api",
        "http://127.0.0.2:8000/",
        "http://[::1]:8080/config",
        "http://10.0.0.1/router",
        "http://172.16.0.1/login",
        "http://192.168.1.1/setup",
        "http://169.254.169.254/latest/meta-data/",
      ];

      for (const url of internalUrls) {
        const event = {
          origin: trustedOrigin,
          source: childWindow,
          data: { type: "NAVIGATE", url },
        } as MessageEvent;

        expect(parseAndValidateNavigationMessage(event, childWindow, trustedOrigin)).toBeNull();
      }
    });
  });

  describe("parseAndValidateYouTubeErrorMessage", () => {
    const ytWindow = {} as Window;
    const trustedOrigin = "https://www.youtube-nocookie.com";

    it("validates legitimate YouTube player error event (e.g. 150)", () => {
      const event = {
        origin: trustedOrigin,
        source: ytWindow,
        data: JSON.stringify({
          event: "onError",
          info: 150,
        }),
      } as MessageEvent;

      const result = parseAndValidateYouTubeErrorMessage(event, ytWindow);
      expect(result).not.toBeNull();
      expect(result?.errorCode).toBe(150);
      expect(result?.code).toBe(150);
    });

    it("validates parsed object format payload with known error code (e.g. 101)", () => {
      const event = {
        origin: "https://www.youtube.com",
        source: ytWindow,
        data: {
          event: "onError",
          info: 101,
        },
      } as MessageEvent;

      const result = parseAndValidateYouTubeErrorMessage(event, ytWindow);
      expect(result).not.toBeNull();
      expect(result?.errorCode).toBe(101);
      expect(result?.code).toBe(101);
    });

    it("rejects YouTube error message from untrusted origins", () => {
      const event = {
        origin: "https://attacker-youtube-proxy.com",
        source: ytWindow,
        data: JSON.stringify({
          event: "onError",
          info: 150,
        }),
      } as MessageEvent;

      expect(parseAndValidateYouTubeErrorMessage(event, ytWindow)).toBeNull();
    });

    it("rejects YouTube error message from mismatched source window", () => {
      const differentWindow = {} as Window;
      const event = {
        origin: trustedOrigin,
        source: differentWindow,
        data: JSON.stringify({
          event: "onError",
          info: 150,
        }),
      } as MessageEvent;

      expect(parseAndValidateYouTubeErrorMessage(event, ytWindow)).toBeNull();
    });

    it("rejects YouTube error message when expected window is null", () => {
      const event = {
        origin: trustedOrigin,
        source: ytWindow,
        data: JSON.stringify({
          event: "onError",
          info: 150,
        }),
      } as MessageEvent;

      expect(parseAndValidateYouTubeErrorMessage(event, null)).toBeNull();
    });

    it("rejects non-onError events or unknown error codes", () => {
      const nonErrors = [
        { origin: trustedOrigin, source: ytWindow, data: JSON.stringify({ event: "onReady" }) },
        { origin: trustedOrigin, source: ytWindow, data: JSON.stringify({ event: "onStateChange", info: 1 }) },
        { origin: trustedOrigin, source: ytWindow, data: JSON.stringify({ event: "onError", info: 999 }) }, // unknown code
        { origin: trustedOrigin, source: ytWindow, data: "random string" },
      ];

      for (const ev of nonErrors) {
        expect(parseAndValidateYouTubeErrorMessage(ev as MessageEvent, ytWindow)).toBeNull();
      }
    });
  });
});
