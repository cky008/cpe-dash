import type { TokenPermission } from "./console-policy.ts";
import { t } from "./i18n.ts";
import { sanitizeFreeText } from "./sanitize.ts";
import type { MutexSessionScheduler } from "./scheduler.ts";
import type { ExpiryAlert } from "./token-expiry.ts";
import type { SupportedLocale } from "./types.ts";

/** A token that can do more through MCP than before the upgrade, and which of its permissions that is. */
export interface WidenedAlert {
  name: string;
  widened: TokenPermission[];
}

/** What the console settings have to tell about tokens now; each is handed out once. */
interface TokenNews {
  takeExpiryAlerts(): ExpiryAlert[];
  takeWidenedAlerts(): WidenedAlert[];
}

/** Where alerts go: the scheduler's history, which the console, Telegram and the webhook follow. */
interface AlertSink {
  raiseAlert(alert: Parameters<MutexSessionScheduler["raiseAlert"]>[0]): unknown;
}

/** One alert names at most this many tokens; the console's list marks every one. */
const MAX_NAMED = 10;

/** Date and time as the machine FengSui runs on reads them. */
function localTime(iso: string): string {
  const at = new Date(iso);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/**
 * What the token list says on a token, as alerts too (history, console, Telegram, webhook), once each:
 * `TOKEN_MCP_WIDENED` after an upgrade and `TOKEN_EXPIRY` for the token a new install imported. They
 * name the token, its permissions and dates, never its value.
 */
export class TokenAlerts {
  readonly #news: TokenNews;
  readonly #scheduler: AlertSink;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(news: TokenNews, scheduler: AlertSink) {
    this.#news = news;
    this.#scheduler = scheduler;
  }

  start(): void {
    if (this.#timer) return;
    this.check();
    this.#timer = setInterval(() => this.check(), 60_000);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  check(): void {
    const widened = this.#news.takeWidenedAlerts();
    if (widened.length > 0) {
      this.#scheduler.raiseAlert({ severity: "warning", code: "TOKEN_MCP_WIDENED", messageZh: this.#widened("zh-CN", widened), messageEn: this.#widened("en", widened) });
    }
    for (const { name, expiresAtIso, stage } of this.#news.takeExpiryAlerts()) {
      const params = { name: sanitizeFreeText(name), when: localTime(expiresAtIso) };
      this.#scheduler.raiseAlert({
        severity: stage === "imported" ? "info" : "warning",
        code: "TOKEN_EXPIRY",
        messageZh: t("zh-CN", `alerts.token_${stage}`, params),
        messageEn: t("en", `alerts.token_${stage}`, params),
      });
    }
  }

  #widened(locale: SupportedLocale, tokens: ReadonlyArray<WidenedAlert>): string {
    const items = tokens
      .slice(0, MAX_NAMED)
      .map(({ name, widened }) => t(locale, "agent_test.token", { name: sanitizeFreeText(name), permissions: widened.map((permission) => t(locale, `agent_test.permission_${permission}`)).join(t(locale, "agent_test.list_separator")) }));
    if (tokens.length > MAX_NAMED) items.push(t(locale, "alerts.token_more", { count: tokens.length - MAX_NAMED }));
    return t(locale, "alerts.token_mcp_widened", { items: items.join(t(locale, "agent_test.item_separator")) });
  }
}
