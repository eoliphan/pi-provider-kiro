import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setExtensionContext, showLoginUI, showWaitingUI } from "../src/login-ui.js";

interface RowsComponent {
  render(width: number): string[];
  invalidate(): void;
  handleInput(data: string): void;
}

const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

function makeTheme() {
  return {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
}

function makeMockCustom<T>(driver: (ui: RowsComponent, tui: { requestRender: ReturnType<typeof vi.fn> }) => void) {
  return vi.fn(
    (factory: unknown, _options?: unknown) =>
      new Promise<T>((resolve) => {
        const tui = { requestRender: vi.fn() };
        const ui = (factory as (...args: unknown[]) => RowsComponent)(tui, makeTheme(), {}, resolve);
        driver(ui, tui);
      }),
  );
}

function makeCallbacks(overrides: Partial<OAuthLoginCallbacks> = {}): OAuthLoginCallbacks {
  return {
    onAuth: vi.fn(),
    onPrompt: vi.fn(),
    onDeviceCode: vi.fn(),
    onSelect: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("showLoginUI", () => {
  it("requests overlay mode so pi does not restore the editor over the login dialog", async () => {
    // Issue #90: non-overlay custom() calls restoreEditor() on close, which clears
    // the container owning pi's login dialog and blanks the OAuth progress output.
    const custom = vi.fn((_factory: unknown, _options?: unknown) => Promise.resolve(null));
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    await showLoginUI();

    expect(custom).toHaveBeenCalledTimes(1);
    expect(custom.mock.calls[0]?.[1]).toEqual({ overlay: true });
  });

  it("renders borders, menu items, and supports up/down wrapping and selection", async () => {
    let initialLines: string[] = [];
    let afterUpLines: string[] = [];

    const custom = makeMockCustom((ui) => {
      ui.invalidate();
      initialLines = ui.render(40);
      // Up from index 0 wraps to last item (Device Code), then Down wraps back to API Key, then Down -> Web Login
      ui.handleInput("\x1b[A");
      afterUpLines = ui.render(40);
      ui.handleInput("\x1b[B");
      ui.handleInput("\x1b[B");
      ui.handleInput("\n");
    });
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    const choice = await showLoginUI(false);

    expect(choice).toEqual({ method: "personal" });
    expect(initialLines[0]).toBe("─".repeat(40));
    expect(initialLines[initialLines.length - 1]).toBe("─".repeat(40));
    expect(initialLines.some((l) => l.includes(" > API Key"))).toBe(true);
    expect(afterUpLines.some((l) => l.includes(" > Device Code"))).toBe(true);
  });

  it("includes cached credentials option first when hasCached is true", async () => {
    const custom = makeMockCustom((ui) => {
      ui.handleInput("\r");
    });
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    const choice = await showLoginUI(true);

    expect(choice).toEqual({ method: "cached" });
  });

  it.each(["\x1b", "\x03"])("cancels and returns null on %j in select menu", async (key) => {
    const custom = makeMockCustom((ui) => {
      ui.handleInput(key);
    });
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    const choice = await showLoginUI();

    expect(choice).toBeNull();
  });

  it("validates ksk_ prefix and supports typing, backspace, Ctrl-U, and bracketed paste for API key", async () => {
    let invalidRender: string[] = [];

    const custom = makeMockCustom((ui) => {
      ui.handleInput("\r"); // Select API Key (index 0 when hasCached is false)
      // Type an invalid key and submit -> stays in apikey phase with warning
      ui.handleInput("bad_key");
      ui.handleInput("\r");
      invalidRender = ui.render(60);

      // Clear with Ctrl-U, type partial, backspace (\x7f and \x08), then finish with split bracketed paste
      ui.handleInput("\x15");
      ui.handleInput("ksk_abXY");
      ui.handleInput("\x7f");
      ui.handleInput("\x08");
      ui.handleInput("\x1b[200~1234");
      ui.handleInput("5678\n\x1b[201~");
      ui.handleInput("\r");
    });
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    const choice = await showLoginUI();

    expect(invalidRender.some((l) => l.includes("ksk_"))).toBe(true);
    expect(choice).toEqual({ method: "apikey", apiKey: "ksk_ab12345678" });
  });

  it("returns to select menu on Esc from API key or URL input and from region back to URL", async () => {
    const custom = makeMockCustom((ui) => {
      // Enter API key phase, then Esc back to select
      ui.handleInput("\r");
      ui.handleInput("ksk_ignored");
      ui.handleInput("\x1b");

      // Navigate to Device Code -> Enter URL -> invalid URL stays -> valid URL -> Region -> Esc back to URL -> Esc to select -> Esc cancel
      ui.handleInput("\x1b[B");
      ui.handleInput("\x1b[B");
      ui.handleInput("\r");
      ui.handleInput("not-a-url");
      ui.handleInput("\r");
      ui.handleInput("\x15");
      ui.handleInput("https://tenant.awsapps.com/start");
      ui.handleInput("\r");
      // Now in region phase; Esc goes back to URL phase
      ui.handleInput("\x1b");
      // Esc from URL goes back to select
      ui.handleInput("\x1b");
      // Esc from select cancels
      ui.handleInput("\x1b");
    });
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    const choice = await showLoginUI();

    expect(choice).toBeNull();
  });

  // Issue #180: the typed region ends up in every Kiro and OIDC hostname and in
  // the SSO-to-API region lookup, so `Ap-southeast-1` must mean `ap-southeast-1`.
  it.each([
    ["  Ap-southeast-1 ", "ap-southeast-1"],
    ["EU-WEST-1", "eu-west-1"],
    ["   ", undefined],
  ])("returns the typed IAM Identity Center region %j as %j", async (typed, expected) => {
    const custom = makeMockCustom((ui) => {
      ui.handleInput("\x1b[B"); // API Key -> Web Login
      ui.handleInput("\x1b[B"); // Web Login -> Device Code (IAM Identity Center)
      ui.handleInput("\r");
      ui.handleInput(paste("https://example-tenant.awsapps.com/start"));
      ui.handleInput("\r");
      ui.handleInput(paste(typed));
      ui.handleInput("\r");
    });
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    const choice = await showLoginUI();

    expect(choice).toEqual({ method: "idc", startUrl: "https://example-tenant.awsapps.com/start", region: expected });
  });
});

describe("showWaitingUI", () => {
  const sampleCreds: OAuthCredentials = {
    access: "access-token",
    refresh: "refresh-token",
    expires: Date.now() + 3600_000,
  };

  it("uses overlay mode, renders progress/auth updates, forwards outer callbacks, and resolves credentials", async () => {
    const outerOnProgress = vi.fn();
    const outerOnAuth = vi.fn();
    const outerCallbacks = makeCallbacks({
      onProgress: outerOnProgress,
      onAuth: outerOnAuth,
    });

    let capturedUi: RowsComponent | undefined;
    let linesAfterUpdates: string[] = [];

    const custom = vi.fn(
      (factory: unknown, _options?: unknown) =>
        new Promise<OAuthCredentials | null>((resolve) => {
          const tui = { requestRender: vi.fn() };
          capturedUi = (factory as (...args: unknown[]) => RowsComponent)(tui, makeTheme(), {}, resolve);
        }),
    );
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    const creds = await showWaitingUI(outerCallbacks, { method: "personal" }, async (merged) => {
      await Promise.resolve();
      merged.onProgress?.("Waiting for browser authorization...");
      merged.onAuth?.({ url: "https://auth.example.com/login", instructions: "Enter code ABCD-1234" });
      // Second onAuth call updates display but should not re-invoke outer onAuth
      merged.onAuth?.({ url: "https://auth.example.com/login", instructions: "Still waiting" });
      linesAfterUpdates = capturedUi?.render(50) ?? [];
      return sampleCreds;
    });

    expect(custom.mock.calls[0]?.[1]).toEqual({ overlay: true });
    expect(creds).toEqual(sampleCreds);
    expect(outerOnProgress).toHaveBeenCalledWith("Waiting for browser authorization...");
    expect(outerOnAuth).toHaveBeenCalledTimes(1);
    expect(linesAfterUpdates.some((l) => l.includes("Waiting for browser authorization..."))).toBe(true);
    expect(linesAfterUpdates.some((l) => l.includes("URL: https://auth.example.com/login"))).toBe(true);
    expect(linesAfterUpdates.some((l) => l.includes("Still waiting"))).toBe(true);
  });

  it.each(["\x1b", "q", "\x03"])("aborts signal and resolves null when %j is pressed", async (key) => {
    let aborted = false;
    const custom = vi.fn(
      (factory: unknown) =>
        new Promise<OAuthCredentials | null>((resolve) => {
          const tui = { requestRender: vi.fn() };
          const ui = (factory as (...args: unknown[]) => RowsComponent)(tui, makeTheme(), {}, resolve);
          queueMicrotask(() => ui.handleInput(key));
        }),
    );
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    const result = await showWaitingUI(makeCallbacks(), { method: "personal" }, (merged) => {
      return new Promise<OAuthCredentials>((_resolve, reject) => {
        merged.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("Aborted"));
        });
      });
    });

    expect(aborted).toBe(true);
    expect(result).toBeNull();
  });

  it("displays error and resolves null after timeout when runAuth rejects without abort", async () => {
    vi.useFakeTimers();
    let capturedUi: RowsComponent | undefined;

    const custom = vi.fn(
      (factory: unknown) =>
        new Promise<OAuthCredentials | null>((resolve) => {
          const tui = { requestRender: vi.fn() };
          capturedUi = (factory as (...args: unknown[]) => RowsComponent)(tui, makeTheme(), {}, resolve);
        }),
    );
    setExtensionContext({ ui: { custom } } as unknown as ExtensionContext);

    const promise = showWaitingUI(makeCallbacks(), { method: "personal" }, async () => {
      throw new Error("Network failure");
    });

    // Flush microtasks so rejection handler runs and schedules the 3000ms timer
    await Promise.resolve();
    await Promise.resolve();

    const errorLines = capturedUi?.render(50) ?? [];
    expect(errorLines.some((l) => l.includes("Error: Network failure"))).toBe(true);

    await vi.advanceTimersByTimeAsync(3000);
    await expect(promise).resolves.toBeNull();
  });
});
