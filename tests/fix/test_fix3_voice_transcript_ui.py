"""FIX 3 real Chromium DOM + React Playwright verification for Voice & Chat Copy Transcript UX."""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]


def _build_harness(out_dir: Path) -> None:
    entry_code = """
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { VoiceTranscriptBar } from "./frontend/components/VoiceTranscriptBar";
import { ChatInterface, type ChatMessage } from "./frontend/components/ChatInterface";

function Harness() {
  const [userText, setUserText] = useState("Tell me the status.");
  const [assistantText, setAssistantText] = useState(
    "First line of response.\\n\\nSecond paragraph with punctuation! <tool_call>hidden()</tool_call>"
  );
  const [isStreaming, setIsStreaming] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([
    { id: "u1", role: "user", content: "Tell me the status.", timestamp: 1700000000000, status: "sent" },
    { id: "a1", role: "model", content: "Everything is operational.\\nDetails follow.", timestamp: 1700000002000, status: "sent" },
  ]);

  (window as any).__TEST_HOOKS__ = {
    setVoiceState: (u: string, a: string, streaming: boolean) => {
      setUserText(u);
      setAssistantText(a);
      setIsStreaming(streaming);
    },
    openChat: (open: boolean) => setChatOpen(open),
  };

  return (
    <div style={{ width: "100%", minHeight: "100vh", padding: 16, background: "#050914", color: "#F4F7FB" }}>
      <div id="voice-stage-container" style={{ maxWidth: 640, margin: "0 auto", position: "relative" }}>
        <VoiceTranscriptBar
          userText={userText}
          assistantText={assistantText}
          isStreaming={isStreaming}
        />
      </div>
      <ChatInterface
        isOpen={chatOpen}
        onClose={() => setChatOpen(false)}
        messages={messages}
        onClearMessages={() => setMessages([])}
        sessionState="connected"
        characterState="idle"
        onToggleVoice={() => {}}
        onSendMessage={() => {}}
      />
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(React.createElement(Harness));
"""

    bundle_js = out_dir / "bundle.js"
    build_script = (
        "const esbuild = require('esbuild');"
        "const fs = require('fs');"
        "const contents = fs.readFileSync(0, 'utf8');"
        f"esbuild.buildSync({{ stdin: {{ contents, resolveDir: {json.dumps(str(REPO_ROOT))}, loader: 'tsx' }}, "
        f"bundle: true, format: 'esm', outfile: {json.dumps(str(bundle_js))} }});"
    )
    proc = subprocess.run(
        ["node", "-e", build_script],
        input=entry_code,
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, f"esbuild failed:\n{proc.stderr}\n{proc.stdout}"

    (out_dir / "index.html").write_text(
        """<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; font-family: sans-serif; }
      .flex { display: flex; }
      .flex-wrap { flex-wrap: wrap; }
      .items-center { align-items: center; }
      .justify-between { justify-content: space-between; }
      .inline-flex { display: inline-flex; }
      .gap-1 { gap: 4px; }
      .gap-1\\.5 { gap: 6px; }
      .gap-2 { gap: 8px; }
      .shrink-0 { flex-shrink: 0; }
      .whitespace-nowrap { white-space: nowrap; }
      .whitespace-pre-wrap { white-space: pre-wrap; }
      .fixed { position: fixed; }
      .inset-0 { inset: 0; }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="./bundle.js"></script>
  </body>
</html>
""",
        encoding="utf-8",
    )


def test_voice_transcript_copy_ui_real_browser_interactions():
    with tempfile.TemporaryDirectory() as tmp:
        out_dir = Path(tmp)
        _build_harness(out_dir)

        handler = partial(SimpleHTTPRequestHandler, directory=str(out_dir))
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                context = browser.new_context(viewport={"width": 1280, "height": 800})
                page = context.new_page()

                # Install observable clipboard & execCommand telemetry
                page.add_init_script(
                    """
                    window.__CLIPBOARD_WRITES__ = [];
                    window.__CLIPBOARD_MODE__ = "allow";
                    Object.defineProperty(navigator, "clipboard", {
                      configurable: true,
                      value: {
                        writeText: async (text) => {
                          if (window.__CLIPBOARD_MODE__ === "reject") {
                            throw new Error("Mock clipboard denied");
                          }
                          window.__CLIPBOARD_WRITES__.push(text);
                        },
                      },
                    });
                    window.__EXEC_MODE__ = "allow";
                    const origExec = document.execCommand ? document.execCommand.bind(document) : null;
                    document.execCommand = (cmd) => {
                      if (cmd === "copy") {
                        if (window.__EXEC_MODE__ === "fail") return false;
                        const active = document.activeElement;
                        window.__CLIPBOARD_WRITES__.push(active && "value" in active ? active.value : "");
                        return true;
                      }
                      return origExec ? origExec(cmd) : false;
                    };
                    """
                )

                page.goto(f"http://127.0.0.1:{port}/index.html", wait_until="networkidle")
                page.wait_for_selector('[data-testid="voice-copy-transcript-btn"]')

                # 1 & 2. Copy Transcript button is visible and copies assistant multiline text without tool tags
                btn = page.locator('[data-testid="voice-copy-transcript-btn"]')
                ex_btn = page.locator('[data-testid="voice-copy-exchange-btn"]')
                assert btn.is_visible()
                assert ex_btn.is_visible()

                btn.click()
                page.wait_for_selector('[data-testid="voice-copy-notification"]')
                notice_text = page.locator('[data-testid="voice-copy-notification"]').inner_text()
                assert "Transcript copied" in notice_text
                writes = page.evaluate("window.__CLIPBOARD_WRITES__")
                assert len(writes) == 1
                assert writes[0] == "First line of response.\n\nSecond paragraph with punctuation!"

                # 3. Copy Exchange preserves user/assistant order
                ex_btn.click()
                page.wait_for_timeout(100)
                writes = page.evaluate("window.__CLIPBOARD_WRITES__")
                assert len(writes) == 2
                assert writes[1] == (
                    "You: Tell me the status.\n\n"
                    "MYRAA: First line of response.\n\nSecond paragraph with punctuation!"
                )

                # 5a. Clipboard API failure uses execCommand fallback and only reports success when fallback works
                page.evaluate("window.__CLIPBOARD_MODE__ = 'reject'; window.__EXEC_MODE__ = 'allow';")
                btn.click()
                page.wait_for_timeout(100)
                writes = page.evaluate("window.__CLIPBOARD_WRITES__")
                assert len(writes) == 3
                assert "First line of response." in writes[2]
                assert "Transcript copied" in page.locator('[data-testid="voice-copy-notification"]').inner_text()

                # 5b. Total failure (Clipboard API + execCommand fail) reports error, never fake success
                page.evaluate("window.__CLIPBOARD_MODE__ = 'reject'; window.__EXEC_MODE__ = 'fail';")
                btn.click()
                page.wait_for_timeout(100)
                err_notice = page.locator('[data-testid="voice-copy-notification"]').inner_text()
                assert "Clipboard unavailable" in err_notice or "failed" in err_notice.lower()
                assert "Copied!" not in btn.inner_text()

                # 6. Copying while streaming takes clean uncorrupted snapshot (no unclosed tags)
                page.evaluate("window.__CLIPBOARD_MODE__ = 'allow'; window.__CLIPBOARD_WRITES__ = [];")
                page.evaluate(
                    "window.__TEST_HOOKS__.setVoiceState('Check files', 'Reading folder now.<tool_call>{\"path\":', true)"
                )
                page.wait_for_selector('[data-testid="voice-transcript-streaming-badge"]')
                btn.click()
                page.wait_for_timeout(100)
                stream_writes = page.evaluate("window.__CLIPBOARD_WRITES__")
                assert stream_writes == ["Reading folder now."]

                # 8. Responsive tablet layout (768x1024) & narrow mobile (390x844): Copy Transcript & Exchange stay visible & non-overlapping
                for width, height in ((768, 1024), (390, 844)):
                    page.set_viewport_size({"width": width, "height": height})
                    page.wait_for_timeout(50)
                    b_box = btn.bounding_box()
                    e_box = ex_btn.bounding_box()
                    assert b_box is not None and b_box["width"] > 60 and b_box["height"] > 20
                    assert e_box is not None and e_box["width"] > 60 and e_box["height"] > 20
                    assert b_box["x"] + b_box["width"] <= width
                    assert e_box["x"] + e_box["width"] <= width
                    # No overlap between the two copy buttons
                    horizontal_overlap = not (
                        b_box["x"] + b_box["width"] <= e_box["x"] or e_box["x"] + e_box["width"] <= b_box["x"]
                    )
                    vertical_overlap = not (
                        b_box["y"] + b_box["height"] <= e_box["y"] or e_box["y"] + e_box["height"] <= b_box["y"]
                    )
                    assert not (horizontal_overlap and vertical_overlap)

                # 7. Existing ChatInterface copy message & full chat transcript copy still work
                page.set_viewport_size({"width": 1280, "height": 800})
                page.evaluate("window.__TEST_HOOKS__.openChat(true); window.__CLIPBOARD_WRITES__ = [];")
                page.wait_for_selector('[title="Copy message"]')
                page.locator('[title="Copy message"]').first.click()
                page.wait_for_timeout(100)
                page.locator('[data-testid="chat-copy-transcript-btn"]').click()
                page.wait_for_timeout(100)
                chat_writes = page.evaluate("window.__CLIPBOARD_WRITES__")
                assert len(chat_writes) == 2
                assert chat_writes[0] == "Everything is operational.\nDetails follow."
                assert "User: Tell me the status." in chat_writes[1]
                assert "MYRAA: Everything is operational." in chat_writes[1]

                browser.close()
        finally:
            server.shutdown()
