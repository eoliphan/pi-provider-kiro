// Feature 10b: Custom TUI login component
//
// Replaces multiple onPrompt calls with a single ctx.ui.custom() overlay
// to work around pi's stacked-input bug (mirrored cursors on sequential prompts).
// Uses a self-contained rows object (no pi-tui / DynamicBorder runtime imports)
// so the extension runs identically in both upstream pi and omp v19+.
//
// Phase 1: Select menu — pick login method (Cached / API Key / Web Login / Device Code)
// Phase 2: Input — enter IAM Identity Center start URL + region, or API Key

import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeRegion } from "./endpoints.js";

export type LoginChoice =
  | { method: "cached" }
  | { method: "personal" }
  | { method: "builder-id" }
  | { method: "google" }
  | { method: "github" }
  | { method: "idc"; startUrl: string; region?: string }
  | { method: "apikey"; apiKey: string }
  | null; // cancelled

interface SelectItem {
  value: "cached" | "apikey" | "personal" | "idc";
  label: string;
  description: string;
}

interface ThemeLike {
  fg(color: "accent" | "dim" | "muted" | "warning", text: string): string;
  bold(text: string): string;
}

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

let _ctx: ExtensionContext | undefined;

export function setExtensionContext(ctx: ExtensionContext) {
  _ctx = ctx;
}

export function hasExtensionContext(): boolean {
  return _ctx !== undefined;
}

function borderLine(theme: ThemeLike, width: number): string {
  return theme.fg("accent", "─".repeat(Math.max(1, width)));
}

function appendPrintable(target: string, text: string): string {
  let out = target;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      out += text[i];
    }
  }
  return out;
}

/**
 * Minimal single-line text input state with printable chars, Backspace, Ctrl-U,
 * bracketed paste, Enter, Esc, and Ctrl-C handling.
 */
class LineInput {
  value = "";
  private inBracketedPaste = false;

  setValue(next: string) {
    this.value = next;
    this.inBracketedPaste = false;
  }

  handleInput(
    data: string,
    callbacks: {
      onSubmit: (value: string) => void;
      onEscape: () => void;
      onCancel: () => void;
    },
  ) {
    if (!data) return;

    // Handle bracketed paste (either full chunk or split across chunks).
    if (this.inBracketedPaste || data.includes(BRACKETED_PASTE_START)) {
      let rest = data;
      while (rest.length > 0) {
        if (!this.inBracketedPaste) {
          const startIdx = rest.indexOf(BRACKETED_PASTE_START);
          if (startIdx === -1) {
            this.handleNormalInput(rest, callbacks);
            return;
          }
          if (startIdx > 0) {
            this.handleNormalInput(rest.slice(0, startIdx), callbacks);
          }
          this.inBracketedPaste = true;
          rest = rest.slice(startIdx + BRACKETED_PASTE_START.length);
        } else {
          const endIdx = rest.indexOf(BRACKETED_PASTE_END);
          if (endIdx === -1) {
            this.value = appendPrintable(this.value, rest.replace(/[\r\n]/g, ""));
            return;
          }
          const pasted = rest.slice(0, endIdx).replace(/[\r\n]/g, "");
          this.value = appendPrintable(this.value, pasted);
          this.inBracketedPaste = false;
          rest = rest.slice(endIdx + BRACKETED_PASTE_END.length);
        }
      }
      return;
    }

    this.handleNormalInput(data, callbacks);
  }

  private handleNormalInput(
    data: string,
    callbacks: {
      onSubmit: (value: string) => void;
      onEscape: () => void;
      onCancel: () => void;
    },
  ) {
    if (data === "\x03") {
      callbacks.onCancel();
      return;
    }
    if (data === "\x1b") {
      callbacks.onEscape();
      return;
    }
    if (data === "\r" || data === "\n") {
      callbacks.onSubmit(this.value);
      return;
    }
    if (data === "\x7f" || data === "\x08") {
      if (this.value.length > 0) {
        this.value = this.value.slice(0, -1);
      }
      return;
    }
    if (data === "\x15") {
      this.value = "";
      return;
    }
    // Ignore other ANSI escape sequences (arrows, Home/End, function keys, etc.)
    if (data.startsWith("\x1b")) {
      return;
    }
    this.value = appendPrintable(this.value, data);
  }

  render(theme: ThemeLike, width: number): string {
    const prefix = " > ";
    const maxChars = Math.max(1, width - prefix.length - 1);
    const visible = this.value.length > maxChars ? this.value.slice(this.value.length - maxChars) : this.value;
    return `${theme.fg("accent", prefix)}${visible}${theme.fg("accent", "█")}`;
  }
}

/**
 * Show the login method selection UI using a self-contained TUI rows component.
 * Returns the user's choice or null if cancelled.
 */
export async function showLoginUI(hasCached?: boolean): Promise<LoginChoice> {
  if (!_ctx) return null;
  const ctx = _ctx;

  // overlay: true so closing this UI hides the overlay instead of restoring the
  // editor. Restoring the editor clears the container holding pi's login dialog,
  // which then swallows onProgress/onAuth output (issue #90).
  return ctx.ui.custom<LoginChoice>(
    (tui, theme, _kb, done) => {
      const mainItems: SelectItem[] = [];
      if (hasCached) {
        mainItems.push({
          value: "cached",
          label: "Use existing credentials",
          description: "Use cached/IDE credentials",
        });
      }
      mainItems.push(
        { value: "apikey", label: "API Key", description: "Use a KIRO_API_KEY (ksk_...)" },
        { value: "personal", label: "Web Login", description: "Sign in via browser (Google, GitHub, Builder ID)" },
        { value: "idc", label: "Device Code", description: "IAM Identity Center" },
      );

      let phase: "select" | "url" | "region" | "apikey" = "select";
      let selectedIndex = 0;
      let enteredStartUrl = "";
      let validationError = "";

      const urlInput = new LineInput();
      const regionInput = new LineInput();
      const apiKeyInput = new LineInput();

      function switchToApiKeyInput() {
        phase = "apikey";
        validationError = "";
        apiKeyInput.setValue("");
        tui.requestRender();
      }

      function switchToUrlInput() {
        phase = "url";
        validationError = "";
        urlInput.setValue("");
        regionInput.setValue("");
        tui.requestRender();
      }

      function switchToRegionInput() {
        phase = "region";
        validationError = "";
        tui.requestRender();
      }

      function switchToSelect() {
        phase = "select";
        validationError = "";
        urlInput.setValue("");
        regionInput.setValue("");
        apiKeyInput.setValue("");
        tui.requestRender();
      }

      function handleSelectInput(data: string) {
        if (data === "\x1b" || data === "\x03") {
          done(null);
          return;
        }
        if (data === "\x1b[A") {
          selectedIndex = (selectedIndex - 1 + mainItems.length) % mainItems.length;
          return;
        }
        if (data === "\x1b[B") {
          selectedIndex = (selectedIndex + 1) % mainItems.length;
          return;
        }
        if (data === "\r" || data === "\n") {
          const item = mainItems[selectedIndex];
          if (!item) return;
          if (item.value === "idc") {
            switchToUrlInput();
          } else if (item.value === "apikey") {
            switchToApiKeyInput();
          } else if (item.value === "personal") {
            done({ method: "personal" });
          } else {
            done({ method: "cached" });
          }
        }
      }

      return {
        render(width: number): string[] {
          const border = borderLine(theme, width);
          if (phase === "select") {
            const lines = [border, ` ${theme.fg("accent", theme.bold("Kiro Login"))}`];
            for (let i = 0; i < mainItems.length; i++) {
              const item = mainItems[i];
              const desc = theme.fg("muted", item.description);
              if (i === selectedIndex) {
                lines.push(`${theme.fg("accent", ` > ${item.label}`)}  ${desc}`);
              } else {
                lines.push(`   ${item.label}  ${desc}`);
              }
            }
            lines.push(` ${theme.fg("dim", "↑↓ navigate • enter select • esc cancel")}`);
            lines.push(border);
            return lines;
          }

          if (phase === "url") {
            const lines = [
              border,
              ` ${theme.fg("accent", theme.bold("IAM Identity Center"))}`,
              " Start URL (e.g. https://mycompany.awsapps.com/start)",
              urlInput.render(theme, width),
            ];
            if (validationError) {
              lines.push(` ${theme.fg("warning", validationError)}`);
            }
            lines.push(` ${theme.fg("dim", "enter submit • esc back")}`);
            lines.push(border);
            return lines;
          }

          if (phase === "region") {
            return [
              border,
              ` ${theme.fg("accent", theme.bold("IAM Identity Center Region"))}`,
              " SSO Region (e.g. us-east-1, or blank to auto-detect)",
              regionInput.render(theme, width),
              ` ${theme.fg("dim", "enter submit • esc back")}`,
              border,
            ];
          }

          // phase === "apikey"
          const lines = [
            border,
            ` ${theme.fg("accent", theme.bold("API Key Authentication"))}`,
            " Enter your Kiro API key (from app.kiro.dev → API Keys)",
            ` ${theme.fg("muted", "Format: ksk_...")}`,
            apiKeyInput.render(theme, width),
          ];
          if (validationError) {
            lines.push(` ${theme.fg("warning", validationError)}`);
          }
          lines.push(` ${theme.fg("dim", "enter submit • esc back")}`);
          lines.push(border);
          return lines;
        },
        invalidate() {},
        handleInput(data: string) {
          if (phase === "select") {
            handleSelectInput(data);
          } else if (phase === "url") {
            urlInput.handleInput(data, {
              onSubmit: (value) => {
                const trimmed = value.trim();
                if (trimmed.startsWith("http")) {
                  enteredStartUrl = trimmed;
                  switchToRegionInput();
                } else {
                  validationError = "Start URL must begin with http:// or https://";
                }
              },
              onEscape: switchToSelect,
              onCancel: () => done(null),
            });
          } else if (phase === "region") {
            regionInput.handleInput(data, {
              onSubmit: (value) => {
                const region = normalizeRegion(value);
                done({ method: "idc", startUrl: enteredStartUrl, region });
              },
              onEscape: switchToUrlInput,
              onCancel: () => done(null),
            });
          } else if (phase === "apikey") {
            apiKeyInput.handleInput(data, {
              onSubmit: (value) => {
                const trimmed = value.trim();
                if (trimmed.startsWith("ksk_")) {
                  done({ method: "apikey", apiKey: trimmed });
                } else {
                  validationError = "API key must start with ksk_";
                }
              },
              onEscape: switchToSelect,
              onCancel: () => done(null),
            });
          }
          tui.requestRender();
        },
      };
    },
    { overlay: true },
  );
}

/**
 * Show a waiting UI wrapper with an Escape / 'q' / Ctrl-C abort loop.
 * The user can press Escape, 'q', or Ctrl-C to abort the current login flow immediately.
 */
export async function showWaitingUI(
  outerCallbacks: OAuthLoginCallbacks,
  _choice: Exclude<LoginChoice, null>,
  runAuth: (mergedCallbacks: OAuthLoginCallbacks) => Promise<OAuthCredentials>,
): Promise<OAuthCredentials | null> {
  if (!_ctx) {
    return runAuth(outerCallbacks);
  }
  const ctx = _ctx;

  return ctx.ui.custom<OAuthCredentials | null>(
    (tui, theme, _kb, done) => {
      let status = "Initiating login flow...";
      let url = "";
      let instructions = "";
      let isError = false;
      let settled = false;
      let errorTimer: ReturnType<typeof setTimeout> | undefined;

      const abortCtrl = new AbortController();
      let onAuthCalled = false;

      const finish = (result: OAuthCredentials | null) => {
        if (settled) return;
        settled = true;
        if (errorTimer) {
          clearTimeout(errorTimer);
          errorTimer = undefined;
        }
        done(result);
      };

      const mergedCallbacks: OAuthLoginCallbacks = {
        ...outerCallbacks,
        onProgress: (msg: string) => {
          outerCallbacks.onProgress?.(msg);
          status = msg;
          isError = false;
          tui.requestRender();
        },
        onAuth: (info: { url: string; instructions?: string }) => {
          if (!onAuthCalled) {
            onAuthCalled = true;
            outerCallbacks.onAuth?.(info);
          }
          url = `URL: ${info.url}`;
          instructions = info.instructions || "";
          tui.requestRender();
        },
        signal: abortCtrl.signal,
      };

      runAuth(mergedCallbacks).then(
        (creds) => {
          finish(creds);
        },
        (err) => {
          if (abortCtrl.signal.aborted) {
            finish(null);
          } else {
            const message = err instanceof Error ? err.message : String(err);
            status = `Error: ${message}`;
            isError = true;
            tui.requestRender();
            errorTimer = setTimeout(() => finish(null), 3000);
          }
        },
      );

      return {
        render(width: number): string[] {
          const border = borderLine(theme, width);
          const lines = [
            border,
            ` ${theme.fg("accent", theme.bold("Kiro Login - Authorization"))}`,
            ` ${isError ? theme.fg("warning", status) : status}`,
          ];
          if (url) lines.push(` ${url}`);
          if (instructions) lines.push(` ${instructions}`);
          lines.push(` ${theme.fg("dim", "esc cancel / back")}`);
          lines.push(border);
          return lines;
        },
        invalidate() {},
        handleInput(data: string) {
          // Escape key (standalone 0x1B), 'q', or Ctrl-C (0x03) to cancel
          if (data === "\x1b" || data === "q" || data === "\x03") {
            abortCtrl.abort();
            finish(null);
          }
        },
      };
    },
    { overlay: true },
  );
}
