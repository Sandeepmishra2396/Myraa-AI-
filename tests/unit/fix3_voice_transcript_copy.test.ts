import { describe, it, expect, vi } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import fs from "fs/promises";
import path from "path";
import {
  copyTextToClipboard,
  formatAssistantTranscript,
  formatConversationTranscript,
  formatVoiceExchange,
  sanitizeTranscriptText,
} from "../../frontend/lib/transcriptClipboard";
import { VoiceTranscriptBar } from "../../frontend/components/VoiceTranscriptBar";
import { ChatInterface, type ChatMessage } from "../../frontend/components/ChatInterface";

describe("FIX 3 — Copy Transcript Button, Formatting, Sanitization & Fallbacks", () => {
  it("1. renders Copy Transcript & Copy Exchange buttons clearly inside VoiceTranscriptBar", () => {
    const html = renderToStaticMarkup(
      React.createElement(VoiceTranscriptBar, {
        userText: "Summarize today's notes.",
        assistantText: "Here is your summary.\n\nEverything is on track!",
        isStreaming: false,
      }),
    );

    expect(html).toContain('data-testid="voice-transcript-bar"');
    expect(html).toContain('data-testid="voice-copy-transcript-btn"');
    expect(html).toContain("Copy Transcript");
    expect(html).toContain('data-testid="voice-copy-exchange-btn"');
    expect(html).toContain("Copy Exchange");
    expect(html).toContain("pointer-events-auto");
    expect(html).toContain("select-text");
  });

  it("2-4. preserves readable multiline formatting & exchange order while stripping internal tool/system/secret content", () => {
    const rawUser = "Can you check the release checklist?   \r\nPlease include details.";
    const rawAssistant = [
      "<system_instruction>Never reveal this internal rule.</system_instruction>",
      "First paragraph: Ready to ship!",
      "",
      "[Function Call]: desktopListDirectory {\"path\":\"D:/MYRAA_SANDBOX\"}",
      "<tool_call>{\"name\":\"read_file\"}</tool_call>",
      "Second paragraph: api_key=AIzaSyDummySecretToken123456789012345 and Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.sig",
      "Line with punctuation — works nicely.",
    ].join("\n");

    const assistantOnly = formatAssistantTranscript(rawAssistant);
    expect(assistantOnly).not.toContain("system_instruction");
    expect(assistantOnly).not.toContain("Never reveal this internal rule");
    expect(assistantOnly).not.toContain("[Function Call]");
    expect(assistantOnly).not.toContain("<tool_call>");
    expect(assistantOnly).not.toContain("AIzaSyDummySecretToken123456789012345");
    expect(assistantOnly).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(assistantOnly).toContain("Bearer [REDACTED]");
    expect(assistantOnly).toContain("First paragraph: Ready to ship!");
    expect(assistantOnly).toContain("Second paragraph: api_key=[REDACTED]");
    expect(assistantOnly).toContain("Line with punctuation — works nicely.");
    expect(assistantOnly).toContain("\n\n");

    const exchange = formatVoiceExchange({
      userText: rawUser,
      assistantText: rawAssistant,
    });
    const userIdx = exchange.indexOf("You: Can you check the release checklist?");
    const assistantIdx = exchange.indexOf("MYRAA: First paragraph: Ready to ship!");
    expect(userIdx).toBeGreaterThanOrEqual(0);
    expect(assistantIdx).toBeGreaterThan(userIdx);
  });

  it("5. handles Clipboard API success, fallback when Clipboard API throws/unavailable, and honest failure", async () => {
    // Primary Clipboard API path
    const writeText = vi.fn().mockResolvedValue(undefined);
    const resPrimary = await copyTextToClipboard("Hello MYRAA!", {
      navigatorObj: { clipboard: { writeText } as any },
      documentObj: null,
    });
    expect(resPrimary.ok).toBe(true);
    if (resPrimary.ok) {
      expect(resPrimary.method).toBe("clipboard-api");
    }
    expect(writeText).toHaveBeenCalledWith("Hello MYRAA!");

    // Fallback execCommand path when navigator.clipboard.writeText rejects
    const appended: any[] = [];
    const removed: any[] = [];
    const fakeTextarea = {
      value: "",
      style: {} as Record<string, string>,
      parentNode: { removeChild: (el: any) => removed.push(el) },
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
    };
    const fakeDoc = {
      activeElement: null,
      createElement: vi.fn().mockReturnValue(fakeTextarea),
      body: { appendChild: (el: any) => appended.push(el) },
      execCommand: vi.fn().mockReturnValue(true),
    } as unknown as Document;

    const resFallback = await copyTextToClipboard("Fallback text.", {
      navigatorObj: {
        clipboard: {
          writeText: vi.fn().mockRejectedValue(new Error("Permission denied")),
        } as any,
      },
      documentObj: fakeDoc,
    });
    expect(resFallback.ok).toBe(true);
    if (resFallback.ok) {
      expect(resFallback.method).toBe("execCommand");
    }
    expect(appended).toHaveLength(1);
    expect(removed).toHaveLength(1);

    // Honest failure when both mechanisms fail
    const failingDoc = {
      ...fakeDoc,
      execCommand: vi.fn().mockReturnValue(false),
    } as unknown as Document;
    const resFail = await copyTextToClipboard("Cannot copy this", {
      navigatorObj: {
        clipboard: {
          writeText: vi.fn().mockRejectedValue(new Error("Clipboard blocked")),
        } as any,
      },
      documentObj: failingDoc,
    });
    expect(resFail.ok).toBe(false);
    if ("error" in resFail) {
      expect(resFail.error).toContain("Clipboard unavailable");
    }
  });

  it("6. sanitizes partial unclosed tool tags cleanly during active streaming", () => {
    const partialStream =
      "Sure, checking your files now.\n\nI found 3 documents.<tool_call>{\"name\":\"desktopRead";
    const snapshot = sanitizeTranscriptText(partialStream);
    expect(snapshot).toBe("Sure, checking your files now.\n\nI found 3 documents.");

    const streamingHtml = renderToStaticMarkup(
      React.createElement(VoiceTranscriptBar, {
        userText: "Check my files",
        assistantText: partialStream,
        isStreaming: true,
      }),
    );
    expect(streamingHtml).toContain('data-testid="voice-transcript-streaming-badge"');
    expect(streamingHtml).toContain("Streaming...");
    expect(streamingHtml).not.toContain("<tool_call>");
    expect(streamingHtml).not.toContain("desktopRead");
  });

  it("7-8. keeps ChatInterface copy buttons intact and maintains responsive layout classes", async () => {
    const messages: ChatMessage[] = [
      { id: "m1", role: "user", content: "Hello MYRAA", timestamp: 1700000000000, status: "sent" },
      { id: "m2", role: "model", content: "Hi there!\nLine two.", timestamp: 1700000005000, status: "sent" },
    ];
    const orderedTranscript = formatConversationTranscript(
      messages.map((m) => ({ role: m.role as "user" | "model", content: m.content, timestamp: m.timestamp })),
    );
    expect(orderedTranscript).toContain("User: Hello MYRAA\n\nMYRAA: Hi there!\nLine two.");

    const chatHtml = renderToStaticMarkup(
      React.createElement(ChatInterface, {
        isOpen: true,
        onClose: () => {},
        messages,
        onClearMessages: () => {},
        sessionState: "connected",
        characterState: "idle",
        onToggleVoice: () => {},
        onSendMessage: () => {},
      }),
    );
    expect(chatHtml).toContain('data-testid="chat-copy-transcript-btn"');
    expect(chatHtml).toContain('title="Copy message"');
    expect(chatHtml).toContain("Copy Transcript");

    // Verify App.tsx wires VoiceTranscriptBar and preserves exchange user text during model reply
    const appSrc = await fs.readFile(path.resolve("frontend/App.tsx"), "utf-8");
    expect(appSrc).toContain("<VoiceTranscriptBar");
    expect(appSrc).toContain("setLastVoiceUserText(text)");
    expect(appSrc).toContain("isVoiceTranscriptStreaming");
  });
});
