import type {
  AgentTestResponse,
  ConsoleSettingsResponse,
  DeviceProfileResponse,
  DeviceReport,
  EndpointState,
  ExperimentalWritesResponse,
  PairingCodeResponse,
  TelegramChatRecord,
  WriteFeature,
} from "../../../src/api-contract.ts";
import type { BuildInfo } from "../../../src/version.ts";
import type { AuditEntry } from "../../../src/audit-log.ts";
import {
  type BehaviourKey,
  type BehaviourOverrides,
  type BehaviourValues,
  LOCK_ROLLBACK_MIN,
  RSRP_THRESHOLD,
  SINR_THRESHOLD,
  SMS_SEND_LIMIT_MAX,
  SMS_TRASH_DAYS,
  WAN_RECONNECT_MIN,
} from "../../../src/behaviour-settings.ts";
import { TOKEN_LIFETIMES_DAYS, TOKEN_PERMISSIONS, type TokenNotice, type TokenPermission } from "../../../src/console-policy.ts";
import type { PublicTokenRecord } from "../../../src/console-settings.ts";
import { DEVICE_FEATURES, isWriteFeature } from "../../../src/features.ts";
import { deviceIssueUrl } from "../../../src/feedback.ts";
import { FAMILY_AUTO, type RouterFamily, routerFamilyOf } from "../../../src/router-family.ts";
import type { ConnectionTestResult } from "../../../src/scheduler.ts";
import { agentStartBody, agentTestPrompt, agentTestStatus, defaultAgentToken, permissionList, reminderWaiting, smsOption, startTurnsOn } from "../core/agent-test-view.ts";
import { ApiError } from "../core/api.ts";
import {
  type NoticeTone,
  type TestedConnection,
  auditActionKey,
  auditCaller,
  chatIdText,
  connectionNotice,
  loginReason,
  daysLeft,
  needsLastAttempt,
  passwordProblem,
  telegramChatDetails,
  tokenFlowText,
  tokenState,
} from "../core/console-view.ts";
import { experimentalOffer, experimentalWrites, hasReportedFeatures, hasSwitch, isExperimentalWrite, readbackTone, reportVerified, writeReason, writeState } from "../core/device-access-view.ts";
import {
  featureKey,
  READBACK_KEYS,
  READ_STATE_KEYS,
  SECTION_KEYS,
  bandText,
  checksSummary,
  detectedText,
  deviceFeatureKey,
  endpointText,
  loginText,
  readText,
  reportFileName,
  reportIssueLink,
  reportJson,
  reportTimes,
  buildText,
  supportCells,
  supportIntro,
  supportDocsUrl,
  supportMarkText,
  supportNotes,
  switchScope,
  verificationNotice,
  writeResultDetail,
  writeStateKey,
  writesText,
} from "../core/device-view.ts";
import { PAUSE_CHOICES_MINUTES } from "../../../src/connection-pause.ts";
import { formatFingerprint } from "../../../src/router-trust.ts";
import { type RouterDraft, asksUsername, brandLabel, brandNote, brandOf, brandOptions, certificateOffer, connectionBody, draftOf, showsStored, switchBrand, usualAddress } from "../core/router-brand.ts";
import { DASH, formatAgo, formatClock } from "../core/format.ts";
import { pauseView } from "../core/pause-view.ts";
import { reportsConnection } from "../core/self-heal-view.ts";
import { type RiskyChange, type Unsaved, fewAttemptsLeft, riskyChange, saveQueue, unsaved } from "../core/settings-guard.ts";
import { type MessageParams, interpolate } from "../core/i18n.ts";
import type { SettingsDictionary, SettingsTextKey } from "../i18n/settings.ts";
import { historyEditor } from "./history-settings.ts";
import { emptyState, loadingState } from "./widgets.ts";
import { copyText } from "./clipboard.ts";
import type { AppContext } from "./context.ts";
import { byId, fieldError, guardedBackdrop, h, icon, modalBackdrop, mount, show } from "./dom.ts";
import { signInPanel } from "./sign-in-settings.ts";
import { forwardingButton } from "./sms/forwarding.ts";

export type SettingsTab = "router" | "device" | "general" | "history" | "login" | "tokens" | "telegram" | "security" | "audit";

const TABS: ReadonlyArray<{ id: SettingsTab; key: SettingsTextKey; icon: string }> = [
  { id: "router", key: "tab_router", icon: "tower" },
  { id: "device", key: "tab_device", icon: "cpu" },
  { id: "general", key: "tab_general", icon: "sliders" },
  { id: "history", key: "tab_history", icon: "layers" },
  { id: "login", key: "tab_login", icon: "key" },
  { id: "tokens", key: "tab_tokens", icon: "bot" },
  { id: "telegram", key: "tab_telegram", icon: "send" },
  { id: "security", key: "tab_security", icon: "shield" },
  { id: "audit", key: "tab_audit", icon: "history" },
];
/** Every lifetime the daemon accepts, then "never expires". */
const LIFETIMES: ReadonlyArray<number | null> = [...TOKEN_LIFETIMES_DAYS, null];
/** A write its owner can turn on: a generic HiLink write, or one another brand's driver implements. */
const DEFAULT_LIFETIME_DAYS = 90;
/** A new token reads SMS too unless unticked (what a read-only token did before permissions). */
const DEFAULT_PERMISSIONS: ReadonlyArray<TokenPermission> = ["sms-read"];
const PERMISSION_TEXT: Readonly<Record<TokenPermission, { label: SettingsTextKey; badge: SettingsTextKey }>> = {
  "sms-read": { label: "perm_sms_read", badge: "badge_sms_read" },
  control: { label: "perm_control", badge: "badge_control" },
  access: { label: "perm_access", badge: "badge_access" },
  "sms-write": { label: "perm_sms_write", badge: "badge_sms_write" },
};
type NumberSetting = "lockRollbackAfterMin" | "wanReconnectAfterMin" | "alertRsrpThresholdDbm" | "alertSinrThresholdDb" | "agentSmsSendLimitPerHour" | "smsTrashDays";
/**
 * Tab labels follow the dialog's own width (a container query): the labelled row needs about 51rem
 * in English and 43rem in Chinese; below that the tabs show icons and the current tab's name.
 */
const TAB_LABEL_CLASS: Readonly<Record<"zh-CN" | "en", { label: string; heading: string }>> = {
  "zh-CN": { label: "hidden @[43rem]:inline", heading: "fs-label @[43rem]:hidden" },
  en: { label: "hidden @[51rem]:inline", heading: "fs-label @[51rem]:hidden" },
};
const AUDIT_LIMIT = 200;
const NOTICE_ICON: Readonly<Record<NoticeTone, readonly [string, string]>> = {
  info: ["info", "text-info"],
  pending: ["alert", "text-warning"],
  success: ["check", "text-success"],
  danger: ["alert", "text-error"],
};
const ENDPOINT_STATE_CLASS: Readonly<Record<EndpointState, string>> = {
  supported: "text-success",
  unsupported: "faint",
  restricted: "text-warning",
  unknown: "faint",
};
const OUTCOME: Readonly<Record<AuditEntry["outcome"], readonly [SettingsTextKey, string]>> = {
  applied: ["outcome_applied", "text-success"],
  refused: ["outcome_refused", "text-warning"],
  failed: ["outcome_failed", "text-error"],
};

/** A refused save carries the failed test in its envelope. */
function refusedTest(err: unknown): ConnectionTestResult | null {
  return err instanceof ApiError ? (err.envelope?.connectionTest ?? null) : null;
}

/**
 * Settings: the router connection (tested before it is saved), the identified device and its report,
 * the console password, tokens, Telegram linking, the security switches and the audit log.
 * `open("router", true)` is the guided first run: a fresh install fills in the router; an upgrade
 * tests what `.env` imported and asks for a confirmation.
 */
export function mountSettings(ctx: AppContext, words: () => SettingsDictionary): { open(tab?: SettingsTab, guided?: boolean): void } {
  const dialog = byId<HTMLDialogElement>("settingsDialog");
  const t = (key: SettingsTextKey, params?: MessageParams): string => interpolate(ctx.tr.template(words(), key, params), params);
  let tab: SettingsTab = "router";
  let guided = false;
  let summary: ConsoleSettingsResponse | null = null;
  let draft: RouterDraft = draftOf(null);
  let lastResult: ConnectionTestResult | null = null;
  /** What the last test ran against, and whether FengSui told the brand itself (said with the result). */
  let lastTested: (TestedConnection & { detected: boolean }) | null = null;
  let testing = false;
  let pauseHost: HTMLElement | null = null;
  let pauseMinutes = 30;
  let pauseBusy = false;
  let pairingInFlight = false;
  /** The new token's permissions, and the token whose permissions are being edited (with the edit so far). */
  let draftPermissions: TokenPermission[] = [...DEFAULT_PERMISSIONS];
  let editing: { id: string; permissions: TokenPermission[] } | null = null;
  /** The token whose lifetime is being changed, with the choice so far (kept across redraws). */
  let renewing: { id: string; lifetime: string } | null = null;
  /** Whether the new token gets device identifiers masked. */
  let draftRedact = true;
  let minted: string | null = null;
  /** The console password form as typed (kept across redraws, dropped when the dialog closes). */
  const loginDraft = { current: "", next: "", repeat: "" };
  /** The ways to sign in whose settings are open: kept while the settings are. */
  const signInRows = new Set<string>();
  let pairing: PairingCodeResponse | null = null;
  let tokens: PublicTokenRecord[] | null = null;
  /** The chats the bot reaches (read again each time the Telegram tab opens). */
  let chats: TelegramChatRecord[] | null = null;
  let audit: AuditEntry[] | null = null;
  let device: DeviceProfileResponse | null = null;
  let report: DeviceReport | null = null;
  /** The daemon's build (`null`: not read yet), read again each time the Device tab opens. */
  let build: BuildInfo | null = null;
  /** The experimental writes and their recent results (read again each time the Device tab opens). */
  let experimental: ExperimentalWritesResponse | null = null;
  const switching = new Set<WriteFeature>();
  /**
   * The token chosen for the agent's test (`null`: the plan's suggestion; `""`: none), whether SMS stays
   * in it (the owner's last answer in this dialog; in by default), and a start or end on its way.
   */
  let agentToken: string | null = null;
  let agentSms = true;
  let agentBusy = false;
  /** Counts finished connection tests and saves: a profile read that one of them may have outdated is read again. */
  let deviceEpoch = 0;
  const loading = new Set<"tokens" | "audit" | "device" | "chats">();

  const fail = (err: unknown): void => {
    const code = err instanceof ApiError ? err.envelope?.errorCode : undefined;
    ctx.toast(code === "WRONG_PASSWORD" ? t("wrong_current") : ctx.describeError(err), "error");
  };
  const notice = (text: string, tone: NoticeTone = "info"): HTMLElement => {
    const [name, cls] = NOTICE_ICON[tone];
    return h(
      "div",
      { class: "fs-notice", data: { tone }, attrs: { role: tone === "danger" ? "alert" : "status" } },
      icon(name, `${cls} mt-0.5 shrink-0`),
      h("span", { class: "text-xs leading-relaxed" }, text)
    );
  };
  const input = (type: "text" | "password", value: string, autocomplete: string, placeholder = ""): HTMLInputElement => {
    const el = h("input", { class: "input input-sm rounded-lg w-full", attrs: { type, autocomplete, spellcheck: "false", ...(placeholder ? { placeholder } : {}) } });
    el.value = value;
    return el;
  };
  const field = (label: string, control: HTMLElement): HTMLElement => h("label", { class: "block space-y-1" }, h("span", { class: "fs-label" }, label), control);
  const button = (label: string, cls: string, onClick: () => void, iconName?: string): HTMLButtonElement =>
    h("button", { class: `btn btn-sm rounded-lg ${cls}`.trim(), attrs: { type: "button" }, on: { click: onClick } }, iconName ? icon(iconName) : null, label);
  const copyButton = (text: string): HTMLButtonElement =>
    button(t("copy"), "btn-ghost", () => void copyText(dialog, text).then((ok) => ctx.toast(ctx.t(ok ? "toast.copied" : "toast.copy_failed"), ok ? "success" : "warning")), "copy");
  // Named, not a live region: each render makes a new one, and a status region would say
  // "loading" again every time
  const spinner = (): HTMLElement => h("span", { class: "loading loading-dots loading-sm text-base-content/50", attrs: { role: "img", "aria-label": t("loading") } });

  // ---------------------------------------------------------------- router
  const togglePause = async (pausing: boolean): Promise<void> => {
    if (pauseBusy) return;
    const minutes = pauseMinutes;
    pauseBusy = true;
    renderPause();
    try {
      const res = pausing ? await ctx.api.pauseConnection(minutes) : await ctx.api.resumeConnection();
      ctx.store.update({ scheduler: res.status, avoidance: res.status.avoidance }, ["scheduler"]);
      ctx.toast(pausing ? t("pause_started", { minutes }) : t("pause_resumed"), "success");
    } catch (err: unknown) {
      fail(err);
    } finally {
      pauseBusy = false;
      renderPause();
    }
  };
  const startPause = (): void => {
    void togglePause(true);
  };
  const endPause = (): void => {
    void togglePause(false);
  };
  const renderPause = (): void => {
    if (!pauseHost) return;
    const view = pauseView(ctx.store.state.scheduler?.pause, ctx.now());
    const label = h("div", { class: "fs-label" }, t("pause_title"));
    const body: HTMLElement[] = [];
    if (view.state === "blocked") {
      const text = view.untilMs === null ? t("pause_blocked_soon") : t("pause_blocked", { time: formatClock(view.untilMs, false) });
      body.push(notice(text, "pending"));
    } else if (view.state === "paused") {
      const resume = button(t("pause_resume"), "btn-primary", endPause, "refresh");
      resume.dataset["action"] = "resume";
      resume.disabled = pauseBusy;
      body.push(
        notice(t("pause_active", { time: formatClock(view.untilMs, false), minutes: view.minutesLeft }), "info"),
        h("div", { class: "flex flex-wrap items-center gap-2" }, resume)
      );
    } else {
      const select = h("select", { class: "select select-sm rounded-lg w-auto", attrs: { "aria-label": t("pause_for") }, data: { field: "pause-minutes" } });
      for (const minutes of PAUSE_CHOICES_MINUTES) {
        const option = h("option", { attrs: { value: String(minutes) } }, t("pause_minutes", { minutes }));
        option.selected = minutes === pauseMinutes;
        select.append(option);
      }
      select.disabled = pauseBusy;
      select.addEventListener("change", () => {
        const chosen = Number(select.value);
        if (PAUSE_CHOICES_MINUTES.includes(chosen)) pauseMinutes = chosen;
      });
      const pause = button(t("pause_start"), "", startPause, "history");
      pause.dataset["action"] = "pause";
      pause.disabled = pauseBusy;
      body.push(h("p", { class: "text-xs muted" }, t("pause_note")), h("div", { class: "flex flex-wrap items-center gap-2" }, select, pause));
    }
    mount(pauseHost, h("div", { class: "space-y-2 rounded-lg bg-base-200/40 p-3" }, label, ...body));
  };

  const runTest = async (save: boolean): Promise<void> => {
    if (testing) return;
    const body = connectionBody(draft);
    const asked = draft.brand;
    const address = draft.url;
    /** The brand the test ran as: once FengSui has told it, the form shows it (and the next test skips the detection). */
    const tested = (family: RouterFamily | undefined): void => {
      lastTested = { family: family ?? (asked === FAMILY_AUTO ? "huawei" : asked), address, detected: asked === FAMILY_AUTO && family !== undefined };
      if (asked === FAMILY_AUTO && family !== undefined && draft.brand === FAMILY_AUTO) draft = switchBrand(draft, family);
    };
    testing = true;
    render();
    try {
      if (save) {
        const res = await ctx.api.saveConnection(body);
        lastResult = res.result;
        summary = res.settings;
        tested(routerFamilyOf(res.settings.cpe?.family));
        draft = draftOf(res.settings.cpe);
        guided = false;
        ctx.toast(t("saved"), "success");
        // The save cleared the breaker: drop its banner now rather than at the next status poll
        void ctx.api
          .sessionStatus()
          .then(({ status }) => ctx.store.update({ scheduler: status, avoidance: status.avoidance }, ["scheduler"]))
          .catch(() => undefined);
      } else {
        const res = await ctx.api.testConnection(body);
        lastResult = res.result;
        tested(res.family);
      }
    } catch (err) {
      lastResult = refusedTest(err);
      tested(undefined);
      if (!lastResult) fail(err);
    } finally {
      testing = false;
      draft.lastAttempt = false;
      // A test or save of the router in use identifies it again: the Device tab reads it afresh,
      // at once when it is the tab on screen
      deviceEpoch += 1;
      device = null;
      report = null;
      if (tab === "device") load("device");
      else render();
    }
  };

  const confirmReview = (): void => {
    void ctx.api
      .confirmReview()
      .then((next) => {
        summary = next;
        guided = false;
        ctx.toast(t("reviewed"), "success");
        // The password imported from .env comes next
        select(next.login.fromEnv ? "login" : tab);
      })
      .catch(fail);
  };

  const routerTab = (): HTMLElement => {
    const stored = summary?.cpe ?? null;
    const brand = h("select", { class: "select select-sm rounded-lg w-full", attrs: { "aria-label": t("brand") }, data: { field: "brand" } });
    for (const option of brandOptions(ctx.tr.locale, t("brand_auto"))) {
      const el = h("option", { attrs: { value: option.value } }, option.label);
      el.selected = option.value === draft.brand;
      brand.append(el);
    }
    brand.disabled = testing;
    // Another brand is another router: its usual address and user take the place of the old brand's, and the old result goes
    brand.addEventListener("change", () => {
      draft = switchBrand(draft, brandOf(brand.value));
      lastResult = null;
      lastTested = null;
      render();
    });
    const note = brandNote(draft.brand);
    const url = input("text", draft.url, "off", usualAddress(draft.brand));
    const user = input("text", draft.username, "username", draft.brand === FAMILY_AUTO ? t("username_default") : "");
    const pass = input("password", draft.password, "new-password", stored?.passwordSet ? t("password_keep") : "");
    // Each test logs in once: with few attempts left the button says so in its colour
    const fewLeft = fewAttemptsLeft(ctx.store.state.scheduler?.circuitBreaker.remainCount, lastResult && !lastResult.ok ? lastResult.remainCount : null);
    const test = button(t("test"), fewLeft ? "btn-warning" : "", () => void runTest(false));
    const save = button(t("save"), "btn-primary", () => void runTest(true));
    const review = button(t("confirm_review"), "btn-primary", confirmReview, "check");
    test.disabled = testing;
    save.disabled = testing;
    // Confirming keeps the imported connection: offered only while the form still shows it
    const sync = (): void => {
      // The stored password is used for the stored address only: another one needs it typed
      pass.placeholder = stored?.passwordSet && draft.url.trim() === stored.url ? t("password_keep") : "";
      const confirmable = summary?.reviewPending === true && lastResult?.ok === true && showsStored(draft, stored) && !testing;
      show(review, confirmable);
      show(save, !confirmable);
    };
    // A certificate is trusted for one address: typing another leaves the choice behind
    url.addEventListener("input", () => ((draft.url = url.value), (draft.certFingerprint = null), sync()));
    user.addEventListener("input", () => ((draft.username = user.value), sync()));
    pass.addEventListener("input", () => ((draft.password = pass.value), sync()));
    sync();

    let status: HTMLElement | null = null;
    if (testing) status = notice(t("testing"));
    else if (lastResult) {
      const n = connectionNotice(lastResult, t, lastTested ?? undefined);
      // A brand FengSui told itself is named first: the owner did not choose it
      const told = lastTested?.detected ? `${t("brand_detected", { brand: brandLabel(lastTested.family, ctx.tr.locale) })} ` : "";
      status = notice(told + t(n.key, n.params), n.tone);
    }
    // A login FengSui could not settle: its reason word for word, and where to report it
    const reason = testing ? null : loginReason(lastResult, lastTested ?? null);
    const loginBlock = reason
      ? h(
          "div",
          { class: "space-y-1.5 rounded-lg bg-base-200/40 p-2", data: { role: "login-reason" } },
          h("p", { class: "text-xs" }, h("span", { class: "fs-label" }, `${t("login_reason")} `), h("span", { class: "font-mono break-words select-all" }, reason)),
          h("p", { class: "text-xs muted" }, t("login_report_hint")),
          h("div", { class: "flex justify-end" }, h("a", { class: "btn btn-sm btn-ghost rounded-lg gap-1.5", attrs: { href: deviceIssueUrl(null), target: "_blank", rel: "noopener noreferrer" } }, icon("github"), t("report_open_issue")))
        )
      : null;
    // An HTTPS router with a certificate of its own: shown for its owner to compare, trusted only on their word
    let certificate: HTMLElement | null = null;
    const offer = testing ? null : certificateOffer(lastResult);
    if (offer) {
      const row = (label: string, value: string, mono = false): HTMLElement => h("div", { class: "text-xs" }, h("span", { class: "fs-label" }, `${label} `), h("span", { class: mono ? "font-mono break-all select-all" : "" }, value));
      certificate = h(
        "div",
        { class: "space-y-1.5 rounded-lg bg-base-200/40 p-2", data: { role: "certificate" } },
        row(t("cert_fingerprint"), offer.shown, true),
        offer.subject ? row(t("cert_subject"), offer.subject) : null,
        offer.validTo ? row(t("cert_valid_to"), offer.validTo) : null,
        h(
          "div",
          { class: "flex justify-end" },
          button(t("cert_trust"), "btn-warning", () => {
            draft.certFingerprint = offer.fingerprint256;
            void runTest(false);
          })
        )
      );
    }
    const trusted = stored?.certFingerprint && draft.url.trim() === stored.url && !offer ? h("p", { class: "text-xs faint break-all", data: { role: "certificate-trusted" } }, t("cert_trusted", { fingerprint: formatFingerprint(stored.certFingerprint) })) : null;
    let lastAttempt: HTMLElement | null = null;
    if (!testing && needsLastAttempt(lastResult)) {
      const box = h("input", { class: "checkbox checkbox-sm checkbox-warning mt-0.5", attrs: { type: "checkbox" } });
      box.checked = draft.lastAttempt;
      box.addEventListener("change", () => (draft.lastAttempt = box.checked));
      lastAttempt = h("label", { class: "flex items-start gap-2 text-xs cursor-pointer" }, box, h("span", null, t("last_attempt")));
    }
    pauseHost = h("div", { data: { role: "pause" } });
    renderPause();
    return h(
      "div",
      { class: "space-y-3" },
      pauseHost,
      field(t("brand"), brand),
      note ? h("p", { class: "text-xs faint leading-relaxed", data: { note: note.key } }, note.key === "brand_note" ? t("brand_note", { reads: note.reads.map((f) => t(featureKey(f))).join(t("agent_list_separator")), writes: note.writes.map((f) => t(featureKey(f))).join(t("agent_list_separator")) }) : t(note.key)) : null,
      field(t("url"), url),
      // A brand whose own page asks for a password only shows no user field
      asksUsername(draft.brand) ? h("div", { class: "grid grid-cols-1 sm:grid-cols-2 gap-3" }, field(t("username"), user), field(t("password"), pass)) : field(t("password"), pass),
      h("p", { class: "text-xs faint leading-relaxed", data: { role: "attempt-note" } }, t("password_attempt_note")),
      trusted,
      status,
      loginBlock,
      certificate,
      lastAttempt,
      h("div", { class: "flex flex-wrap gap-2 justify-end" }, test, save, review)
    );
  };

  // ---------------------------------------------------------------- device
  const downloadText = (name: string, text: string): void => {
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const link = h("a", { class: "hidden", attrs: { href: url, download: name } });
    dialog.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  /** What the report found per feature, in three lines: what the issue form's two fields can take over. */
  const summaryOf = (generated: DeviceReport): HTMLElement => {
    const TONE = { works: "text-success", failed: "text-warning", untested: "faint" } as const;
    const ICON = { works: "check", failed: "x", untested: "info" } as const;
    return h(
      "div",
      { class: "space-y-1 rounded-lg bg-base-200/40 p-2", data: { role: "report-summary" } },
      h("div", { class: "fs-label" }, t("report_summary_title")),
      ...checksSummary(generated, t).map(({ result, text }) => h("div", { class: `flex items-start gap-1.5 text-xs ${TONE[result]}`, data: { result } }, icon(ICON[result], "mt-0.5 shrink-0"), h("span", null, text))),
      h("p", { class: "text-[0.6875rem] faint" }, t("report_summary_hint"))
    );
  };

  const reportBlock = (): HTMLElement => {
    const create = button(
      t("report_create"),
      report ? "btn-ghost" : "btn-primary",
      () => {
        create.disabled = true;
        void ctx.api
          .deviceReport()
          .then((res) => {
            report = res.report;
            ctx.toast(t("report_created"), "success");
          })
          .catch(fail)
          .finally(render);
      },
      "shield"
    );
    let ready: HTMLElement | null = null;
    if (report) {
      const name = reportFileName(report);
      const json = reportJson(report);
      // A new issue with the title and the form only: the owner pastes or attaches the report there
      const issueUrl = reportIssueLink(report, ctx.demo);
      const fileIt = issueUrl
        ? h(
            "div",
            { class: "flex flex-wrap items-center gap-2 justify-end" },
            h("span", { class: "text-xs faint sm:flex-1" }, t("report_issue_hint")),
            h("a", { class: "btn btn-sm btn-primary rounded-lg gap-1.5", attrs: { href: issueUrl, target: "_blank", rel: "noopener noreferrer" } }, icon("github"), t("report_open_issue"))
          )
        : h("p", { class: "text-xs text-warning" }, t("report_demo_note"));
      ready = h(
        "div",
        { class: "space-y-2" },
        summaryOf(report),
        h("dl", { class: "space-y-0.5 text-xs", data: { role: "report-times" } }, ...reportTimes(report, ctx.tr.locale, t).map(({ label, value }) =>
          h("div", { class: "flex flex-wrap gap-x-2" }, h("dt", { class: "faint" }, label), h("dd", { class: "muted" }, value)))),
        h("div", { class: "text-xs muted" }, t("report_preview")),
        // Text only, never markup (the report is the router's data)
        h("pre", { class: "font-mono text-[0.6875rem] leading-snug max-h-64 overflow-auto rounded-lg bg-base-200/70 p-2 whitespace-pre-wrap break-all" }, json),
        h(
          "div",
          { class: "flex flex-wrap items-center gap-2" },
          h("code", { class: "font-mono text-[0.6875rem] break-all w-full sm:w-auto sm:flex-1 rounded-lg bg-base-200/70 p-2" }, name),
          button(t("report_download"), "btn-ghost", () => downloadText(name, json), "arrow-down"),
          copyButton(json)
        ),
        fileIt
      );
    }
    return h(
      "div",
      { class: "space-y-2" },
      h("div", { class: "fs-label" }, t("report_title")),
      h("p", { class: "text-xs muted" }, t("report_intro")),
      h("p", { class: "text-xs muted" }, t("report_steps")),
      notice(t("report_notice")),
      ready,
      h("div", { class: "flex justify-end" }, create)
    );
  };

  /**
   * This router's row of the Supported devices table, as the daemon worked it out (the table itself stays
   * on the documentation site): a mark per console module, what the △ and — cells hang on, and a link to
   * the brand's section. A model the table lacks shows the brand's defaults and asks for a report.
   */
  const supportBlock = (): HTMLElement | null => {
    const row = device?.support ?? null;
    if (!row) return null;
    const locale = ctx.tr.locale;
    const cells = supportCells(row, locale).map(({ label, mark }) => {
      const said = supportMarkText(mark, t);
      return h(
        "li",
        { class: "flex items-center gap-1.5 rounded-lg bg-base-200/40 px-2 py-1 text-xs", data: { mark: mark || "none" }, attrs: { title: said } },
        h("span", { class: "truncate" }, label),
        h("span", { class: "ml-auto font-semibold", attrs: { "aria-hidden": "true" } }, mark),
        h("span", { class: "sr-only" }, said)
      );
    });
    const notes = supportNotes(row, locale);
    const issueUrl = row.model === null && !ctx.demo ? deviceIssueUrl(device?.profile?.identity ?? null) : null;
    const intro = supportIntro(row);
    return h(
      "div",
      { class: "space-y-2", data: { support: row.section } },
      h("div", { class: "fs-label" }, t("support_title")),
      h("p", { class: "text-xs muted" }, t(intro.key, intro.params)),
      h("ul", { class: "grid grid-cols-2 sm:grid-cols-3 gap-1.5" }, ...cells),
      notes.length > 0 ? h("ul", { class: "list-disc pl-4 text-xs faint space-y-0.5" }, ...notes.map((note) => h("li", null, note))) : null,
      h("p", { class: "text-[0.6875rem] faint" }, t("support_legend")),
      h(
        "div",
        { class: "flex flex-wrap gap-2 justify-end" },
        issueUrl ? h("a", { class: "btn btn-sm btn-ghost rounded-lg gap-1.5", attrs: { href: issueUrl, target: "_blank", rel: "noopener noreferrer" } }, icon("github"), t("support_report")) : null,
        h("a", { class: "btn btn-sm btn-ghost rounded-lg gap-1.5", attrs: { href: supportDocsUrl(row, locale), target: "_blank", rel: "noopener noreferrer" } }, icon("info"), t("support_docs"))
      )
    );
  };

  const deviceTab = (): HTMLElement => {
    if (device === null) return loading.has("device") ? spinner() : h("div");
    const profile = device.profile;
    const verdict = verificationNotice(profile, device.verifiedFirmware, device.verifiedFeatureReports, device.support?.family);
    let details: HTMLElement | null = null;
    if (profile) {
      const id = profile.identity;
      const row = (label: string, value: string | null): HTMLElement =>
        h("div", { class: "flex flex-col sm:flex-row sm:items-baseline gap-x-3 py-1.5" }, h("dt", { class: "fs-label sm:w-28 shrink-0" }, label), h("dd", { class: "break-words" }, value ?? DASH));
      const features = DEVICE_FEATURES.map((feature) => {
        const capability = profile.capabilities.features[feature];
        // A setting that answered the probe is not yet a write somebody checked
        const supported = capability.source === "verified" || (capability.state === "supported" && !isWriteFeature(feature));
        const scheduler = ctx.store.state.scheduler;
        const write = isWriteFeature(feature) ? { state: writeState(scheduler, feature), reason: writeReason(scheduler, feature) } : undefined;
        const title = write && write.state !== "verified" ? t(writeStateKey(write.state, write.reason)) : "";
        return h(
          "li",
          { class: "flex items-center gap-1.5 rounded-lg bg-base-200/40 px-2 py-1 text-xs", ...(title ? { title } : {}) },
          icon(supported ? "check" : "info", supported ? "text-success" : "text-base-content/40"),
          h("span", { class: "truncate" }, t(featureKey(feature))),
          h("span", { class: "ml-auto faint" }, t(deviceFeatureKey(capability, write)))
        );
      });
      const endpoints = profile.capabilities.endpoints.map((endpoint) =>
        h(
          "li",
          { class: "flex flex-wrap items-baseline gap-x-2 py-1" },
          h("code", { class: "font-mono text-[0.6875rem] break-all flex-1" }, `GET ${endpoint.path}`),
          h("span", { class: `text-xs ${ENDPOINT_STATE_CLASS[endpoint.state]}` }, endpointText(endpoint, t))
        )
      );
      details = h(
        "div",
        { class: "space-y-4" },
        h(
          "dl",
          { class: "divide-y divide-base-content/[0.06]" },
          row(t("device_model"), id.marketingName ? `${id.model ?? "?"} · ${id.marketingName}` : id.model),
          row(t("device_firmware"), id.softwareVersion),
          row(t("device_webui"), id.webUiVersion),
          row(t("device_login"), loginText(id, t)),
          row(t("device_token_flow"), tokenFlowText(id.tokenFlow, t)),
          row(t("device_encryption"), t(id.ecc ? "ecc_on" : "ecc_off")),
          row(t("device_bands"), bandText(profile.capabilities.lteBands)),
          row(t("device_detected"), detectedText(profile, ctx.now(), ctx.tr.locale, t))
        ),
        // The verified model's tested features; another model shows what it answered instead (accessBlock)
        profile.verification === "verified" || profile.verification === "new-firmware"
          ? h("div", { class: "space-y-1.5" }, h("div", { class: "fs-label" }, t("features_title")), h("ul", { class: "grid grid-cols-2 sm:grid-cols-3 gap-1.5" }, ...features), h("p", { class: "text-xs faint" }, t("features_note")))
          : null,
        h("div", { class: "space-y-1" }, h("div", { class: "fs-label" }, t("endpoints_title")), h("ul", { class: "divide-y divide-base-content/[0.06]" }, ...endpoints), h("p", { class: "text-xs faint" }, t("endpoints_note")))
      );
    }
    return h("div", { class: "space-y-4" }, notice(t(verdict.key, verdict.params), verdict.tone), supportBlock(), accessBlock(), experimentalBlock(), agentBlock(), h("p", { class: "muted" }, t("device_intro")), details, h("p", { class: "text-xs muted", data: { role: "build" } }, t("build_line", { build: build ? buildText(build, t) : DASH })), reportBlock());
  };

  const loadBuild = (): void => {
    void ctx.api
      .health()
      .then((res) => {
        // A daemon from before builds were recorded says nothing
        build = res.build ?? { commit: null, builtAtIso: null };
        if (tab === "device") render();
      })
      .catch(() => undefined);
  };

  const loadExperimental = (): void => {
    void ctx.api
      .experimental()
      .then((res) => {
        experimental = res;
        if (tab === "device") render();
      })
      .catch(() => undefined);
  };

  /**
   * Turn one experimental write off, or back on (both at once: the writes FengSui implements for the
   * router are on by default). The daemon decides; its answer updates the gate's view everywhere in
   * the console.
   */
  const switchExperimental = async (feature: WriteFeature, input: HTMLInputElement): Promise<void> => {
    const on = input.checked;
    const label = t(featureKey(feature));
    // Turning a write back on opens it again where nobody may have checked it, so it is asked once; turning it off is the safe way
    if (on) {
      const model = ctx.store.state.scheduler?.device.model ?? "?";
      const yes = await ctx.confirm({ title: t("exp_enable_title", { feature: label }), body: [t("exp_enable_body", { model })], confirmLabel: t("exp_enable_action", { feature: label }), tone: "warning" });
      if (!yes) {
        input.checked = false;
        return;
      }
    }
    switching.add(feature);
    render();
    try {
      const res = await ctx.api.setExperimental({ feature, enabled: on });
      experimental = res;
      const scheduler = ctx.store.state.scheduler;
      if (scheduler) ctx.store.update({ scheduler: { ...scheduler, device: res.device } }, ["scheduler"]);
      ctx.toast(t(on ? "exp_on_done" : "exp_off_done", { feature: label }), "success");
    } catch (err) {
      fail(err);
    } finally {
      switching.delete(feature);
      render();
    }
  };

  /** Each write with its state, on any model: a switch for the experimental ones (on by default), and the recent results. */
  const experimentalBlock = (): HTMLElement | null => {
    const scheduler = ctx.store.state.scheduler;
    const offer = experimentalOffer(scheduler);
    if (offer.length === 0) return null;
    const model = scheduler?.device.model ?? "?";
    const rows = offer.map(({ feature, state }) => {
      const label = t(featureKey(feature));
      const about = `fs-exp-${feature}`;
      let control: HTMLElement | null = null;
      let scope: string | null = null;
      if (hasSwitch(scheduler, feature)) {
        const input = h("input", { class: "toggle toggle-sm toggle-warning", attrs: { type: "checkbox", role: "switch", "aria-label": t("exp_switch", { feature: label }), "aria-describedby": about } });
        input.checked = state !== "disabled";
        input.disabled = switching.has(feature);
        input.addEventListener("change", () => void switchExperimental(feature, input));
        control = input;
        scope = switchScope(feature, t, ctx.store.state.selfHeal?.lockRollback.afterMin);
      }
      return h(
        "li",
        { class: "flex items-center gap-3 py-1.5", data: { feature, state } },
        h(
          "span",
          { class: "flex-1 min-w-0 text-sm" },
          label,
          isExperimentalWrite(scheduler, feature) ? h("span", { class: "fs-badge ml-1.5", data: { role: "experimental" } }, t("capability_experimental")) : null,
          h(
            "span",
            { class: "block text-[0.6875rem]", attrs: { id: about } },
            h("span", { class: `block ${state === "enabled" ? "text-warning" : "faint"}` }, t(writeStateKey(state, writeReason(scheduler, feature)))),
            scope ? h("span", { class: "block faint" }, scope) : null
          )
        ),
        control
      );
    });
    // Every result the daemon keeps (`keptWrites`), newest first: a run of more than ten writes lost its first ones here (#71)
    const results = [...(experimental?.writes ?? [])].reverse();
    const TONE: Readonly<Record<ReturnType<typeof readbackTone>, string>> = { success: "text-success", warning: "text-warning", error: "text-error", info: "faint" };
    const resultRows = results.map((result) =>
      h(
        "li",
        { class: "py-1.5 space-y-0.5" },
        h(
          "div",
          { class: "flex flex-wrap items-baseline gap-x-2" },
          h("span", { class: "text-sm" }, t(featureKey(result.feature))),
          h("code", { class: "font-mono text-[0.6875rem] faint" }, result.action),
          h("span", { class: `ml-auto text-xs ${TONE[readbackTone(result)]}` }, t(READBACK_KEYS[result.readback]))
        ),
        h("div", { class: "text-[0.6875rem] faint break-all" }, writeResultDetail(result, ctx.now(), ctx.tr.locale, t))
      )
    );
    return h(
      "div",
      { class: "space-y-2" },
      h("div", { class: "fs-label" }, t("exp_title")),
      reportVerified(scheduler) ? notice(t("exp_intro_verified", { model }), "success") : notice(t("exp_intro", { model }), "pending"),
      h("ul", { class: "divide-y divide-base-content/[0.06]" }, ...rows),
      h("div", { class: "fs-label pt-2" }, t("exp_results_title")),
      resultRows.length > 0 ? h("ul", { class: "divide-y divide-base-content/[0.06]", attrs: { "data-role": "write-results" } }, ...resultRows) : h("p", { class: "text-xs faint" }, t("exp_results_empty")),
      h("p", { class: "text-xs faint" }, t("exp_results_note"))
    );
  };

  /** The test's answer: the experimental writes, the gate's view everywhere in the console, and the settings it changed. */
  const applyAgentTest = (res: AgentTestResponse): void => {
    experimental = res;
    summary = res.settings;
    // A token's permissions may have changed: the Tokens tab reads them again
    tokens = null;
    const scheduler = ctx.store.state.scheduler;
    if (scheduler) ctx.store.update({ scheduler: { ...scheduler, device: res.device } }, ["scheduler"]);
  };

  /**
   * Copy the test prompt. When that sets something (agent testing, what the agent's token needs),
   * one confirmation lists it all first, with SMS as an option kept by default; the confirming click
   * also copies, before the request.
   */
  const startAgentTest = async (prompt: string): Promise<void> => {
    const plan = experimental?.agentTest.plan;
    if (!plan || agentBusy) return;
    const tokenId = agentToken ?? defaultAgentToken(plan);
    let sms = agentSms && plan.sms.available;
    if (!startTurnsOn(plan, tokenId, sms)) {
      const ok = await copyText(dialog, prompt);
      ctx.toast(ctx.t(ok ? "toast.copied" : "toast.copy_failed"), ok ? "success" : "warning");
      return;
    }
    const model = ctx.store.state.scheduler?.device.model?.trim() || "?";
    const smsLabel = smsOption(plan, t);
    const yes = await ctx.confirm({
      title: t("agent_start_title", { model }),
      body: agentStartBody(plan, tokenId, t),
      confirmLabel: t("agent_start_confirm"),
      tone: "warning",
      ...(smsLabel ? { check: { label: smsLabel, checked: sms, onChange: (checked: boolean) => (sms = checked) } } : {}),
    });
    if (!yes) return;
    if (smsLabel) agentSms = sms;
    const copied = await copyText(dialog, prompt);
    agentBusy = true;
    render();
    try {
      applyAgentTest(await ctx.api.agentTest({ action: "start", model, revision: plan.revision ?? "", tokenId: tokenId || null, sms }));
      agentToken = null;
      ctx.toast(t(copied ? "agent_started" : "agent_started_copy_failed"), "warning");
    } catch (err) {
      if (err instanceof ApiError && err.envelope?.errorCode === "AGENT_TEST_PLAN_CHANGED") {
        experimental = null;
        loadExperimental();
        ctx.toast(t("agent_changed"), "warning");
      } else fail(err);
    } finally {
      agentBusy = false;
      render();
    }
  };

  /** End the test (put back what it turned on) or read its reminder. */
  const agentTestAction = (action: "end" | "ack"): void => {
    if (agentBusy) return;
    agentBusy = true;
    render();
    void ctx.api
      .agentTest({ action })
      .then((res) => {
        applyAgentTest(res);
        ctx.toast(t(action === "end" ? "agent_ended" : "agent_acked"), "success");
      })
      .catch(fail)
      .finally(() => {
        agentBusy = false;
        render();
      });
  };

  /**
   * Agents testing this router: where it has experimental writes, the prompt with the one-click start (what
   * it turns on, then the test in progress with its reminder and the way back); on every model the
   * switch that lets agents probe the router.
   */
  const agentBlock = (): HTMLElement => {
    const status = experimental?.agentTest ?? null;
    const plan = status?.plan ?? null;
    const current = status?.current ?? null;
    const access = ctx.store.state.scheduler?.device ?? null;
    const model = access?.model ?? "?";
    const identity = device?.profile?.identity ?? null;
    const issueUrl = deviceIssueUrl(identity ? { model: identity.model, softwareVersion: identity.softwareVersion } : { model, softwareVersion: null });
    // Made for the router in use: its brand and the reads and writes open on it
    const prompt =
      access && plan?.available
        ? agentTestPrompt({ family: access.family, variant: identity?.variant ?? null, model, firmware: identity?.softwareVersion ?? null, reads: access.reads, features: access.features, sms: plan.sms, issueUrl, reportsConnection: reportsConnection(ctx.store.state.telemetry), lockWanCheck: ctx.store.state.selfHeal?.lockRollback.probeEnabled === true, lockRollbackAfterMin: ctx.store.state.selfHeal?.lockRollback.afterMin ?? null, verifiedModel: access.writes === "allowed", lockRats: access.lockRats }, ctx.tr.locale, t)
        : "";
    let test: HTMLElement | null = null;
    if (plan?.available || current) {
      const tokenId = plan ? (agentToken ?? defaultAgentToken(plan)) : "";
      let picker: HTMLElement | null = null;
      if (plan?.available && plan.tokenNeeded) {
        const select = h(
          "select",
          { class: "select select-sm rounded-lg w-full sm:w-auto", attrs: { "aria-label": t("agent_token_label") }, data: { agentTest: "token" } },
          ...plan.tokens.map((token) =>
            h(
              "option",
              { attrs: { value: token.id } },
              token.agentUsedAtIso ? t("agent_token_used", { name: token.name, when: formatAgo(Date.parse(token.agentUsedAtIso), ctx.now(), ctx.tr.locale) }) : token.name
            )
          ),
          h("option", { attrs: { value: "" } }, t("agent_token_none"))
        );
        select.value = tokenId;
        select.disabled = agentBusy;
        select.addEventListener("change", () => {
          agentToken = select.value;
          render();
        });
        picker = settingBlock(t("agent_token_label"), select, h("p", { class: "text-xs muted" }, t("agent_token_note")));
      }
      const buttons: HTMLButtonElement[] = [];
      if (reminderWaiting(current)) buttons.push(button(t("agent_ack"), "btn-ghost", () => agentTestAction("ack"), "check"));
      if (current) buttons.push(button(t("agent_end"), "btn-ghost text-warning", () => agentTestAction("end"), "x"));
      if (plan?.available) {
        const turnsOn = startTurnsOn(plan, tokenId, agentSms);
        buttons.push(button(t(turnsOn ? "agent_start" : "agent_copy"), turnsOn ? "btn-primary" : "", () => void startAgentTest(prompt), "copy"));
      }
      for (const control of buttons) control.disabled = agentBusy;
      test = h(
        "div",
        { class: "space-y-2", data: { agentTest: "prompt" } },
        h("div", { class: "fs-label" }, t("agent_test_title")),
        h("p", { class: "text-xs muted" }, t("agent_test_note")),
        current ? h("div", { data: { agentTest: "status" } }, notice(agentTestStatus(current, ctx.now(), ctx.tr.locale, t).join(" "), current.passed ? "success" : "pending")) : null,
        picker,
        plan?.available ? h("pre", { class: "font-mono text-[0.6875rem] whitespace-pre-wrap break-words rounded-lg bg-base-200/70 p-2 max-h-48 overflow-y-auto" }, prompt) : null,
        h("div", { class: "flex flex-wrap gap-2 justify-end" }, ...buttons)
      );
    }
    return h("div", { class: "space-y-2", data: { agentTest: "section" } }, h("div", { class: "fs-label" }, t("agent_section")), test, choiceRow("agentExperimental", t("agent_exp"), t("agent_exp_note"), onOff()));
  };

  /** Whether FengSui writes to this router, and per read section what it answered (schedulerStatus.device). */
  const accessBlock = (): HTMLElement | null => {
    const access = ctx.store.state.scheduler?.device;
    if (!access || access.writes === "unknown") return null;
    const unverified = access.writes === "experimental";
    const open = experimentalWrites(ctx.store.state.scheduler);
    // The model is verified as a whole, and what FengSui added since is experimental on it: each write's own state tells
    const partial = hasReportedFeatures(ctx.store.state.scheduler) || (!unverified && experimentalOffer(ctx.store.state.scheduler).some(({ feature }) => isExperimentalWrite(ctx.store.state.scheduler, feature)));
    const reads = (Object.keys(SECTION_KEYS) as Array<keyof typeof SECTION_KEYS>).map((section) => {
      const read = access.reads[section];
      const good = read.state === "verified" || read.state === "available";
      return h(
        "li",
        { class: "flex items-center gap-1.5 rounded-lg bg-base-200/40 px-2 py-1 text-xs" },
        icon(good ? "check" : read.state === "unavailable" ? "x" : "info", good ? "text-success" : "text-base-content/40"),
        h("span", { class: "whitespace-nowrap" }, t(SECTION_KEYS[section])),
        h("span", { class: `ml-auto text-right ${read.state === "unavailable" ? "text-warning" : "faint"}`, title: t(READ_STATE_KEYS[read.state]) }, readText(read, t))
      );
    });
    return h(
      "div",
      { class: "space-y-1.5" },
      h("div", { class: "fs-label" }, t("access_title")),
      h(
        "div",
        { class: `flex items-center gap-1.5 text-sm ${unverified ? "text-warning" : ""}`, data: { role: "writes" } },
        icon(!unverified ? "unlock" : open.length > 0 ? "alert" : "lock"),
        writesText(access.writes, open.length, t, reportVerified(ctx.store.state.scheduler), partial)
      ),
      h("ul", { class: "grid grid-cols-1 sm:grid-cols-2 gap-1.5" }, ...reads),
      unverified ? h("p", { class: "text-xs faint" }, t("access_note")) : null
    );
  };

  // ---------------------------------------------------------------- console password
  const loginTab = (): HTMLElement => {
    const current = input("password", loginDraft.current, "current-password");
    const next = input("password", loginDraft.next, "new-password");
    const repeat = input("password", loginDraft.repeat, "new-password");
    current.addEventListener("input", () => (loginDraft.current = current.value));
    next.addEventListener("input", () => (loginDraft.next = next.value));
    repeat.addEventListener("input", () => (loginDraft.repeat = repeat.value));
    const nextError = fieldError(next, "fs-login-next-error");
    const repeatError = fieldError(repeat, "fs-login-repeat-error");
    const submit = h("button", { class: "btn btn-sm btn-primary rounded-lg", attrs: { type: "submit" } }, t("change_password"));
    const changedAt = summary?.login.changedAtIso;
    const form = h(
      "form",
      { class: "space-y-3", attrs: { novalidate: "" } },
      summary?.login.fromEnv ? notice(t("guide_login_env"), "pending") : null,
      field(t("current_password"), current),
      field(t("new_password"), next),
      nextError.node,
      field(t("repeat_password"), repeat),
      repeatError.node,
      submit
    );
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const problem = passwordProblem(next.value, repeat.value);
      nextError.say(problem === "short" ? t("password_short") : null);
      repeatError.say(problem === "mismatch" ? t("password_mismatch") : null);
      if (problem) {
        (problem === "short" ? next : repeat).focus();
        return;
      }
      submit.disabled = true;
      void ctx.api
        .changePassword(current.value, next.value)
        .then((updated) => {
          summary = updated;
          Object.assign(loginDraft, { current: "", next: "", repeat: "" });
          ctx.toast(t("password_changed"), "success");
          render();
        })
        .catch(fail)
        .finally(() => (submit.disabled = false));
    });
    const changed = changedAt ? t("password_changed_at", { when: formatAgo(Date.parse(changedAt), ctx.now(), ctx.tr.locale) }) : "";
    return signInPanel(ctx, { t, notice, input, field, button, copyButton, spinner }, { form, fromEnv: summary?.login.fromEnv === true, changed }, signInRows);
  };

  // ---------------------------------------------------------------- tokens
  const tokenRow = (token: PublicTokenRecord, now: number): HTMLElement => {
    const expired = tokenState(token, now) === "expired";
    const days = daysLeft(token, now);
    const revoke = button(t("revoke"), "btn-ghost btn-xs text-error", () => {
      void ctx
        .confirm({ title: t("revoke_title", { name: token.name }), body: [t("revoke_body")], confirmLabel: t("revoke"), tone: "error" })
        .then(async (yes) => {
          if (!yes) return;
          await ctx.api.revokeToken(token.id);
          tokens = tokens?.filter((x) => x.id !== token.id) ?? null;
          ctx.toast(t("revoked"), "success");
          render();
        })
        .catch(fail);
    });
    const validity = expired ? t("expired") : days === null ? t("never_expires") : t("expires_in", { days });
    const used = token.lastUsedAtIso ? t("last_used", { when: formatAgo(Date.parse(token.lastUsedAtIso), now, ctx.tr.locale) }) : t("never_used");
    return h(
      "li",
      { class: `flex items-center gap-3 rounded-xl px-3 py-2 bg-base-200/40${expired ? " opacity-60" : ""}` },
      h(
        "div",
        { class: "min-w-0 flex-1 space-y-0.5" },
        h(
          "div",
          { class: "flex flex-wrap items-center gap-1.5" },
          h("span", { class: "font-semibold truncate" }, token.name),
          ...(token.permissions.length === 0
            ? [h("span", { class: "fs-badge" }, t("badge_data_only"))]
            : token.permissions.map((permission) => h("span", { class: "fs-badge", data: { permission } }, t(PERMISSION_TEXT[permission].badge)))),
          token.imported ? h("span", { class: "fs-badge" }, t("imported")) : null,
          token.telegramExposedAtIso ? h("span", { class: "fs-badge", data: { kind: "warn" } }, t("telegram_exposed")) : null
        ),
        h("div", { class: "text-[0.6875rem] faint num" }, `…${token.hint} · ${validity} · ${used}`),
        maskingSwitch(token),
        token.expiryNotice
          ? tokenNotice(token, "expiry", t(`expiry_${token.expiryNotice}`, { when: new Date(token.expiresAtIso ?? 0).toLocaleString(ctx.tr.locale, { dateStyle: "medium", timeStyle: "short" }) }))
          : null,
        token.mcpWidened && !expired ? tokenNotice(token, "mcp", mcpWider(token, token.mcpWidened)) : null,
        editing?.id === token.id ? permissionEditor(token) : null,
        renewing?.id === token.id ? lifetimeEditor(token, renewing) : null
      ),
      h(
        "div",
        { class: "flex flex-col sm:flex-row items-end" },
        editing?.id === token.id
          ? null
          : button(t("edit_permissions"), "btn-ghost btn-xs", () => {
              editing = { id: token.id, permissions: [...token.permissions] };
              renewing = null;
              render();
            }),
        renewing?.id === token.id
          ? null
          : button(t("edit_lifetime"), "btn-ghost btn-xs", () => {
              renewing = { id: token.id, lifetime: String(DEFAULT_LIFETIME_DAYS) };
              editing = null;
              render();
            }),
        revoke
      )
    );
  };

  const lifetimeSelect = (): HTMLSelectElement => {
    const select = h(
      "select",
      { class: "select select-sm rounded-lg", attrs: { "aria-label": t("lifetime") } },
      ...LIFETIMES.map((days) =>
        h("option", { attrs: { value: days === null ? "never" : String(days) } }, days === null ? t("lifetime_never") : days === 1 ? t("lifetime_one_day") : t("lifetime_days", { days }))
      )
    );
    select.value = String(DEFAULT_LIFETIME_DAYS);
    return select;
  };
  const chosenDays = (select: HTMLSelectElement): number | null => (select.value === "never" ? null : Number(select.value));

  /** A new lifetime from now, for a token that expired too: its value stays, so its clients do. */
  const lifetimeEditor = (token: PublicTokenRecord, edit: { lifetime: string }): HTMLElement => {
    const select = lifetimeSelect();
    select.value = edit.lifetime;
    select.addEventListener("change", () => (edit.lifetime = select.value));
    const done = (): void => {
      renewing = null;
      render();
    };
    const save = button(t("save_permissions"), "btn-primary btn-xs", () => {
      save.disabled = true;
      void ctx.api
        .setTokenLifetime(token.id, chosenDays(select))
        .then(({ record }) => {
          tokens = tokens?.map((x) => (x.id === token.id ? record : x)) ?? null;
          ctx.toast(t("switch_saved"), "success");
          done();
        })
        .catch((err: unknown) => {
          save.disabled = false;
          fail(err);
        });
    });
    return h(
      "div",
      { class: "pt-2 space-y-2", data: { renewing: token.id } },
      h("div", { class: "text-xs muted" }, t("lifetime_note")),
      h("div", { class: "flex flex-wrap items-center gap-2" }, select, save, button(t("cancel_edit"), "btn-ghost btn-xs", done))
    );
  };

  /** Something to tell about a token, on its row until its owner has read it (or acted on it). */
  const tokenNotice = (token: PublicTokenRecord, kind: TokenNotice, text: string): HTMLElement => {
    const ack = button(t("token_notice_ack"), "btn-xs", () => {
      ack.disabled = true;
      void ctx.api
        .readTokenNotice(token.id, kind)
        .then(({ record }) => (tokens = tokens?.map((x) => (x.id === token.id ? record : x)) ?? null))
        .catch(fail)
        .finally(() => render());
    });
    return h("div", { class: "py-1 space-y-1.5", data: { tokenNotice: kind } }, notice(text, "pending"), ack);
  };

  /** What the token can do more through MCP than before the upgrade; what was ticked or lent since is in neither half. */
  const mcpWider = (token: PublicTokenRecord, widened: ReadonlyArray<TokenPermission>): string => {
    const can = (permissions: ReadonlyArray<TokenPermission>): string => [t("mcp_wider_read"), ...(permissions.length ? [permissionList(permissions, t)] : [])].join(t("agent_list_separator"));
    const before = token.mcpBefore ?? [];
    return t("mcp_wider", { name: token.name, before: can(before), after: can(token.permissions.filter((permission) => before.includes(permission) || widened.includes(permission))) });
  };

  /** Whether a token gets device identifiers masked: on every row, so nobody has to find out from a failed read. */
  const maskingSwitch = (token: PublicTokenRecord): HTMLElement => {
    const toggle = h("input", { class: "toggle toggle-xs toggle-primary", attrs: { type: "checkbox", role: "switch", "aria-label": `${t("mask_token")}: ${token.name}` }, data: { masking: token.id } });
    toggle.checked = token.redact;
    toggle.addEventListener("change", () => {
      const redact = toggle.checked;
      toggle.disabled = true;
      void askUnmask(token.name, redact, token.redact)
        .then(async (yes) => {
          if (!yes) return;
          const { record } = await ctx.api.setTokenMasking(token.id, redact);
          tokens = tokens?.map((x) => (x.id === token.id ? record : x)) ?? null;
          token = record;
          ctx.toast(t("switch_saved"), "success");
        })
        .catch(fail)
        .finally(() => {
          toggle.checked = token.redact;
          toggle.disabled = false;
          // Drawn again meanwhile: the switch on screen is another one
          if (dialog.open && !toggle.isConnected) render();
        });
    });
    return h("label", { class: "inline-flex items-center gap-2 cursor-pointer text-xs" }, toggle, t("mask_token"));
  };

  /** Checkboxes for what a token may do besides reading; `current` reads the latest choice, `set` stores it. */
  const permissionChecks = (current: () => TokenPermission[], set: (next: TokenPermission[]) => void): HTMLElement =>
    h(
      "div",
      { class: "grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1.5" },
      ...TOKEN_PERMISSIONS.map((permission) => {
        const box = h("input", { class: "checkbox checkbox-xs checkbox-primary mt-0.5", attrs: { type: "checkbox" }, data: { permission } });
        box.checked = current().includes(permission);
        box.addEventListener("change", () => {
          const chosen = current();
          set(TOKEN_PERMISSIONS.filter((p) => (p === permission ? box.checked : chosen.includes(p))));
        });
        return h("label", { class: "flex items-start gap-2 cursor-pointer" }, box, h("span", { class: "text-xs" }, t(PERMISSION_TEXT[permission].label)));
      })
    );

  const permissionEditor = (token: PublicTokenRecord): HTMLElement => {
    const save = button(t("save_permissions"), "btn-primary btn-xs", () => {
      const next = editing?.permissions ?? token.permissions;
      save.disabled = true;
      void ctx.api
        .setTokenPermissions(token.id, next)
        .then((res) => {
          tokens = tokens?.map((x) => (x.id === token.id ? res.record : x)) ?? null;
          editing = null;
          ctx.toast(t("permissions_saved"), "success");
        })
        .catch(fail)
        .finally(() => render());
    });
    const cancel = button(t("cancel_edit"), "btn-ghost btn-xs", () => {
      editing = null;
      render();
    });
    return h(
      "div",
      { class: "pt-2 space-y-2", data: { editing: token.id } },
      permissionChecks(
        () => editing?.permissions ?? token.permissions,
        (next) => {
          if (editing) editing.permissions = next;
        }
      ),
      h("div", { class: "flex gap-2" }, save, cancel)
    );
  };

  const tokensTab = (): HTMLElement => {
    const name = input("text", "", "off", t("token_name"));
    name.maxLength = 64;
    name.setAttribute("aria-label", t("token_name"));
    const lifetime = lifetimeSelect();
    const create = button(t("create_token"), "btn-primary", () => {
      if (!name.value.trim()) {
        ctx.toast(t("token_name_required"), "warning");
        name.focus();
        return;
      }
      const request = { name: name.value.trim(), permissions: [...draftPermissions], lifetimeDays: chosenDays(lifetime), redact: draftRedact };
      create.disabled = true;
      void askUnmask(request.name, request.redact, true)
        .then(async (yes) => {
          if (!yes) return;
          const res = await ctx.api.createToken(request);
          minted = res.token;
          tokens = [...(tokens ?? []), res.record];
          draftPermissions = [...DEFAULT_PERMISSIONS];
          draftRedact = true;
          ctx.toast(t("token_created"), "success");
          // Closed meanwhile: shown at the next open, never written into the hidden dialog
          if (dialog.open) render();
        })
        .catch(fail)
        .finally(() => (create.disabled = false));
    });
    const mask = h("input", { class: "toggle toggle-xs toggle-primary mt-0.5", attrs: { type: "checkbox", role: "switch" }, data: { newToken: "masking" } });
    mask.checked = draftRedact;
    mask.addEventListener("change", () => (draftRedact = mask.checked));
    const now = ctx.now();
    const shown = minted;
    let list: HTMLElement | null = null;
    if (tokens === null) list = loading.has("tokens") ? spinner() : null;
    else if (tokens.length === 0) list = h("p", { class: "faint" }, t("no_tokens"));
    else list = h("ul", { class: "space-y-1.5" }, ...tokens.map((token) => tokenRow(token, now)));
    return h(
      "div",
      { class: "space-y-3" },
      h("p", { class: "muted" }, t("tokens_intro")),
      shown
        ? h(
            "div",
            { class: "space-y-2" },
            notice(t("token_once"), "pending"),
            h(
              "div",
              { class: "flex flex-wrap items-center gap-2" },
              h("code", { class: "font-mono text-xs break-all flex-1 basis-48 rounded-lg bg-base-200/70 p-2" }, shown),
              copyButton(shown),
              // Until then closing the dialog asks first: the token is never shown again
              button(t("token_copied"), "btn-primary", () => {
                minted = null;
                render();
              }, "check")
            )
          )
        : null,
      h("div", { class: "grid grid-cols-1 sm:grid-cols-[1fr_auto_auto] gap-2" }, name, lifetime, create),
      h(
        "div",
        { class: "space-y-1.5", data: { newToken: "permissions" } },
        h("div", { class: "text-xs muted" }, t("perm_title")),
        permissionChecks(
          () => draftPermissions,
          (next) => {
            draftPermissions = next;
          }
        )
      ),
      h(
        "label",
        { class: "flex items-start gap-2 cursor-pointer" },
        mask,
        h("span", { class: "text-xs space-y-0.5" }, h("span", { class: "block" }, t("mask_token")), h("span", { class: "block muted" }, t("mask_token_note")))
      ),
      list,
      sendSection()
    );
  };

  // ---------------------------------------------------------------- telegram
  const chatRow = (chat: TelegramChatRecord, now: number, masked: boolean): HTMLElement => {
    const kind = t(chat.kind === "group" ? "chat_group" : "chat_private");
    const id = chatIdText(chat.chatId, masked);
    // A chat only .env authorizes is removed there, not here
    const unlink =
      chat.linkedWith === null
        ? null
        : button(t("unlink_one"), "btn-ghost btn-xs text-error", () => {
            void ctx
              .confirm({ title: t("unlink_one_title"), body: [`${kind} ${id}`, t("unlink_one_body")], confirmLabel: t("unlink_one"), tone: "error" })
              .then(async (yes) => {
                if (!yes) return;
                chats = (await ctx.api.unlinkTelegramChat(chat.chatId)).chats;
                ctx.toast(t(chat.fromEnv ? "unlinked_one_env" : "unlinked_one"), "success");
                render();
              })
              .catch(fail);
          });
    unlink?.setAttribute("aria-label", `${t("unlink_one")} ${kind} ${id}`);
    const linkedAt = chat.linkedAtIso ? [t("chat_linked_at", { when: formatAgo(Date.parse(chat.linkedAtIso), now, ctx.tr.locale) })] : [];
    return h(
      "li",
      { class: "flex items-center gap-3 rounded-xl px-3 py-2 bg-base-200/40" },
      icon(chat.kind === "group" ? "contacts" : "user", "text-base-content/50 shrink-0"),
      h(
        "div",
        { class: "min-w-0 flex-1 space-y-0.5" },
        h(
          "div",
          { class: "flex flex-wrap items-center gap-1.5" },
          h("span", { class: "font-semibold" }, kind),
          h("span", { class: "font-mono text-xs num" }, id),
          chat.fromEnv ? h("span", { class: "fs-badge" }, ".env") : null
        ),
        h("div", { class: "text-[0.6875rem] faint break-words" }, [...telegramChatDetails(chat, masked, t), ...linkedAt].join(" · "))
      ),
      unlink
    );
  };

  const telegramTab = (): HTMLElement => {
    if (!summary?.telegram.configured) return notice(t("telegram_off"));
    const issue = async (group: boolean): Promise<void> => {
      if (pairingInFlight) return;
      pairingInFlight = true;
      create.disabled = true;
      createGroup.disabled = true;
      try {
        pairing = await ctx.api.pairingCode(group);
      } catch (err) {
        fail(err);
      } finally {
        pairingInFlight = false;
        create.disabled = false;
        createGroup.disabled = false;
        if (dialog.open) render();
      }
    };
    const create = button(t("pairing_create"), "btn-primary", () => void issue(false), "key");
    // Everyone in the group reads what the bot posts there, so a group code is asked for on purpose
    const createGroup = button(t("pairing_group_create"), "btn-ghost", () => {
      if (pairingInFlight) return;
      void ctx
        .confirm({ title: t("pairing_group_title"), body: [t("pairing_group_body"), t("pairing_group_owner"), t("pairing_group_admin")], confirmLabel: t("pairing_group_create"), tone: "warning" })
        .then((yes) => (yes ? issue(true) : undefined))
        .catch(fail);
    }, "contacts");
    create.disabled = pairingInFlight;
    createGroup.disabled = pairingInFlight;
    const unlink = button(t("unlink_all"), "btn-ghost btn-sm text-error", () => {
      void ctx
        .confirm({ title: t("unlink_title"), body: [t("unlink_body")], confirmLabel: t("unlink_all"), tone: "error" })
        .then(async (yes) => {
          if (!yes) return;
          const res = await ctx.api.unlinkTelegram();
          ctx.toast(t("unlinked", { count: res.unlinked }), "success");
          load("chats");
        })
        .catch(fail);
    });
    const refresh = button(t("chats_refresh"), "btn-ghost btn-xs", () => load("chats"), "refresh");
    const now = ctx.now();
    const masked = ctx.privacy.isMasked("telegram");
    let list: HTMLElement | null = null;
    if (chats === null) list = loading.has("chats") ? spinner() : null;
    else if (chats.length === 0) list = h("p", { class: "text-xs faint" }, t("chats_empty"));
    else list = h("ul", { class: "space-y-1.5" }, ...chats.map((chat) => chatRow(chat, now, masked)));
    return h(
      "div",
      { class: "space-y-3" },
      h("p", { class: "muted" }, t("telegram_intro")),
      pairing
        ? h(
            "div",
            { class: "rounded-xl bg-base-200/60 p-3 space-y-1" },
            h("div", { class: "text-xs muted" }, t(pairing.group ? "pairing_group_send" : "pairing_send")),
            h("div", { class: "flex items-center gap-2" }, h("code", { class: "font-mono text-lg tracking-wider flex-1 break-all" }, pairing.command), copyButton(pairing.command))
          )
        : null,
      h("div", { class: "flex flex-wrap gap-2" }, create, createGroup),
      h(
        "section",
        { class: "space-y-2 pt-2", attrs: { "aria-label": t("chats_title") } },
        h("div", { class: "flex items-center justify-between gap-2" }, h("div", { class: "fs-label" }, t("chats_title")), refresh),
        list,
        // Nothing to unlink: no "unlink all" either
        chats?.some((chat) => chat.linkedWith !== null) ? h("div", { class: "flex justify-end" }, unlink) : null
      )
    );
  };

  // ---------------------------------------------------------------- behaviour (general, AI agents)
  // A change made while another is saved goes with the next request: none is dropped. A refused
  // change puts its control back to the stored value once nothing is left to send
  const behaviourQueue = saveQueue<BehaviourOverrides>(
    (body) =>
      ctx.api.consoleBehaviour(body).then(async (next) => {
        summary = next;
        if ("lockWanCheck" in body || "lockRollbackAfterMin" in body || "wanReconnectAfterMin" in body) {
          const updated = await ctx.api.sessionStatus().catch(() => null);
          if (updated) ctx.store.update({ selfHeal: updated.selfHeal }, ["scheduler"]);
        }
        ctx.toast(t("switch_saved"), "success");
      }, fail),
    () => render()
  );
  const saveBehaviour = (body: BehaviourOverrides): void => behaviourQueue.save(body);

  const RISK_TEXT: Readonly<Record<RiskyChange["kind"], { title: SettingsTextKey; body: SettingsTextKey[]; action: SettingsTextKey; tone: "warning" | "error" }>> = {
    "trash-shorter": { title: "risk_trash_title", body: ["risk_trash_body"], action: "risk_trash_action", tone: "error" },
    "trash-off": { title: "risk_trash_off_title", body: ["risk_trash_off_body"], action: "risk_trash_off_action", tone: "error" },
    "send-any": { title: "risk_send_any_title", body: ["risk_send_any_body"], action: "risk_send_any_action", tone: "warning" },
    unmask: { title: "risk_unmask_title", body: ["risk_unmask_body", "mask_token_note"], action: "risk_unmask_action", tone: "warning" },
  };
  const askRisk = (risk: RiskyChange, params?: MessageParams): Promise<boolean> => {
    const text = RISK_TEXT[risk.kind];
    return ctx.confirm({ title: t(text.title, params), body: text.body.map((key) => t(key)), confirmLabel: t(text.action), tone: text.tone });
  };
  /** Whether to go on with a token's masking: asked only when it stops masking. */
  const askUnmask = async (name: string, next: boolean, current: boolean): Promise<boolean> => {
    const risk = riskyChange("redact", next, current);
    return risk === null || (await askRisk(risk, { name }));
  };
  /**
   * Save a behaviour change; one that clears data or gives agents and tokens more is asked about
   * first (`next` is the value it puts in effect, `.env`'s for a return to it). A "no" shows the stored value again.
   */
  const saveAsked = (key: BehaviourKey, body: BehaviourOverrides, next: unknown): void => {
    const risk = riskyChange(key, next, summary?.behaviour[key]?.value);
    if (!risk) return saveBehaviour(body);
    void askRisk(risk).then((yes) => (yes ? saveBehaviour(body) : render()));
  };

  const settingBlock = (label: string, control: HTMLElement, ...notes: Array<HTMLElement | null>): HTMLElement =>
    h("div", { class: "space-y-1.5" }, h("div", { class: "fs-label" }, label), control, ...notes);

  /** A setting picked from a list, the first entry following `.env` (as the metrics switch does). */
  const choiceRow = <K extends BehaviourKey>(key: K, label: string, note: string | null, options: ReadonlyArray<readonly [BehaviourValues[K], string]>): HTMLElement | null => {
    const entry = summary?.behaviour[key];
    if (!entry) return null;
    const nameOf = (value: unknown): string => options.find(([option]) => option === value)?.[1] ?? String(value);
    const select = h(
      "select",
      { class: "select select-sm rounded-lg w-full sm:w-auto", attrs: { "aria-label": label }, data: { setting: key } },
      h("option", { attrs: { value: "env" } }, t("follow_env", { value: nameOf(entry.envValue) })),
      ...options.map(([, text], index) => h("option", { attrs: { value: String(index) } }, text))
    );
    select.value = entry.source === "env" ? "env" : String(options.findIndex(([option]) => option === entry.value));
    select.disabled = behaviourQueue.busy;
    select.addEventListener("change", () => {
      select.disabled = true;
      const picked = select.value === "env" ? null : (options[Number(select.value)]?.[0] ?? null);
      saveAsked(key, { [key]: picked } as BehaviourOverrides, picked ?? entry.envValue);
    });
    return settingBlock(label, select, note ? h("p", { class: "text-xs muted" }, note) : null);
  };

  /** Where a typed value comes from, with the way back to `.env`. */
  const sourceLine = (key: BehaviourKey, shown: string): HTMLElement => {
    const entry = summary?.behaviour[key];
    return entry?.source === "console"
      ? h("p", { class: "text-xs faint" }, t("set_here"), " · ", button(t("back_to_env"), "btn-link btn-xs px-0 h-auto min-h-0", () => saveAsked(key, { [key]: null } as BehaviourOverrides, entry.envValue)))
      : h("p", { class: "text-xs faint" }, t("from_env", { value: shown }));
  };

  /** A whole number (minutes, a threshold, a limit), saved when it changes; `off` accepts 0 for off. */
  const numberRow = (key: NumberSetting, label: string, note: string, range: { min: number; max: number }, unit: string, off = false): HTMLElement | null => {
    const entry = summary?.behaviour[key];
    if (!entry) return null;
    const box = h("input", { class: "input input-sm rounded-lg w-28 num", attrs: { type: "number", step: "1", min: String(off ? 0 : range.min), max: String(range.max), "aria-label": label }, data: { setting: key } });
    box.value = String(entry.value);
    box.disabled = behaviourQueue.busy;
    // A value out of range is said beside the box and stays there to be corrected
    const error = fieldError(box, `fs-setting-${key}-error`);
    box.addEventListener("change", () => {
      const value = Number(box.value);
      if (box.value.trim() === "" || value === entry.value) {
        box.value = String(entry.value);
        error.say(null);
        return;
      }
      if (!Number.isInteger(value) || !((off && value === 0) || (value >= range.min && value <= range.max))) {
        error.say(t(off ? "number_range_off" : "number_range", { min: range.min, max: range.max }));
        return;
      }
      error.say(null);
      box.disabled = true;
      saveAsked(key, { [key]: value } as BehaviourOverrides, value);
    });
    const envShown = off && entry.envValue === 0 ? t("off") : `${entry.envValue} ${unit}`;
    return settingBlock(label, h("div", { class: "flex items-center gap-2" }, box, h("span", { class: "text-xs muted" }, unit)), error.node, h("p", { class: "text-xs muted" }, note), sourceLine(key, envShown));
  };

  const countryRow = (): HTMLElement | null => {
    const entry = summary?.behaviour.defaultCountryCode;
    if (!entry) return null;
    const box = input("text", entry.value, "off", t("country_placeholder"));
    box.classList.replace("w-full", "w-28");
    box.setAttribute("aria-label", t("country_code"));
    box.dataset["setting"] = "defaultCountryCode";
    box.disabled = behaviourQueue.busy;
    const error = fieldError(box, "fs-setting-defaultCountryCode-error");
    box.addEventListener("change", () => {
      const raw = box.value.trim();
      if (raw === entry.value) return error.say(null);
      if (raw !== "" && !/^\+?\d{1,4}$/.test(raw)) {
        error.say(t("country_invalid"));
        return;
      }
      error.say(null);
      box.disabled = true;
      saveBehaviour({ defaultCountryCode: raw });
    });
    return settingBlock(t("country_code"), box, error.node, h("p", { class: "text-xs muted" }, t("country_code_note")), sourceLine("defaultCountryCode", entry.envValue || t("country_placeholder")));
  };

  const group = (title: string, ...rows: Array<HTMLElement | null>): HTMLElement =>
    h("section", { class: "space-y-3 rounded-xl bg-base-200/40 p-3" }, h("h5", { class: "font-semibold" }, title), ...rows);

  const onOff = (): ReadonlyArray<readonly [boolean, string]> => [
    [true, t("on")],
    [false, t("off")],
  ];

  const generalTab = (): HTMLElement => {
    if (!summary) return spinner();
    return h(
      "div",
      { class: "space-y-4" },
      h("p", { class: "muted" }, t("general_intro")),
      group(
        t("sec_self_heal"),
        numberRow("lockRollbackAfterMin", t("lock_rollback"), t("lock_rollback_note"), LOCK_ROLLBACK_MIN, t("unit_min"), true),
        choiceRow("lockWanCheck", t("lock_check"), t("lock_check_note"), onOff()),
        numberRow("wanReconnectAfterMin", t("wan_redial"), t("wan_redial_note"), WAN_RECONNECT_MIN, t("unit_min"), true)
      ),
      group(
        t("sec_alerts"),
        choiceRow("alertsEnabled", t("alerts_enabled"), t("alerts_enabled_note"), onOff()),
        choiceRow("alertNotifyMinSeverity", t("alert_floor"), t("alert_floor_note"), [
          ["info", t("sev_info")],
          ["warning", t("sev_warning")],
          ["critical", t("sev_critical")],
        ]),
        numberRow("alertRsrpThresholdDbm", t("rsrp_threshold"), t("rsrp_threshold_note"), RSRP_THRESHOLD, "dBm"),
        numberRow("alertSinrThresholdDb", t("sinr_threshold"), t("sinr_threshold_note"), SINR_THRESHOLD, "dB")
      ),
      group(
        t("sec_sms"),
        choiceRow("smsAutoMarkRead", t("sms_auto_read"), t("sms_auto_read_note"), onOff()),
        numberRow("smsTrashDays", t("sms_trash_days"), t("sms_trash_days_note"), { min: 1, max: SMS_TRASH_DAYS.max }, t("unit_days"), true),
        countryRow(),
        ctx.store.state.smsEnabled ? forwardingButton(ctx, "general") : null
      )
    );
  };

  /** What tokens may send by SMS, through REST and MCP together: shared by all of them, so not a permission of one. */
  const sendSection = (): HTMLElement | null => {
    if (!summary) return null;
    return group(
      t("sec_token_sms"),
      choiceRow("agentSmsSendPolicy", t("agent_send_policy"), t("agent_send_policy_note"), [
        ["known", t("policy_known")],
        ["any", t("policy_any")],
      ]),
      numberRow("agentSmsSendLimitPerHour", t("agent_send_limit"), t("agent_send_limit_note"), { min: 0, max: SMS_SEND_LIMIT_MAX }, t("unit_per_hour"))
    );
  };

  // ---------------------------------------------------------------- security
  const switchQueue = saveQueue<{ telegramReset?: boolean; metricsEnabled?: boolean | null }>(
    (body) =>
      ctx.api.consoleSwitches(body).then((next) => {
        summary = next;
        ctx.toast(t("switch_saved"), "success");
      }, fail),
    () => render()
  );
  const saveSwitches = (body: { telegramReset?: boolean; metricsEnabled?: boolean | null }): void => switchQueue.save(body);

  const securityTab = (): HTMLElement => {
    const s = summary;
    if (!s) return h("div");
    let reset: HTMLElement | null = null;
    let toggle: HTMLInputElement | null = null;
    if (s.telegram.configured) {
      toggle = h("input", { class: "toggle toggle-sm toggle-primary mt-0.5", attrs: { type: "checkbox", role: "switch" } });
      toggle.checked = s.telegram.resetEnabled;
      toggle.disabled = switchQueue.busy;
      reset = h(
        "label",
        { class: "flex items-start gap-3 cursor-pointer" },
        toggle,
        h("span", { class: "space-y-1" }, h("span", { class: "block" }, t("telegram_reset")), h("span", { class: "block text-xs muted" }, t("telegram_reset_note")))
      );
    }
    const metrics = h(
      "select",
      { class: "select select-sm rounded-lg w-full sm:w-auto", attrs: { "aria-label": t("metrics") } },
      h("option", { attrs: { value: "env" } }, t("metrics_env", { state: t(s.metrics.envEnabled ? "metrics_on" : "metrics_off") })),
      h("option", { attrs: { value: "on" } }, t("metrics_on")),
      h("option", { attrs: { value: "off" } }, t("metrics_off"))
    );
    metrics.value = s.metrics.source === "env" ? "env" : s.metrics.enabled ? "on" : "off";
    metrics.disabled = switchQueue.busy;
    // The control changed waits for its save; the other stays free (its change goes with the next request)
    if (toggle) {
      const reset = toggle;
      reset.addEventListener("change", () => {
        reset.disabled = true;
        saveSwitches({ telegramReset: reset.checked });
      });
    }
    metrics.addEventListener("change", () => {
      metrics.disabled = true;
      saveSwitches({ metricsEnabled: metrics.value === "env" ? null : metrics.value === "on" });
    });
    return h(
      "div",
      { class: "space-y-5" },
      reset,
      h(
        "div",
        { class: "space-y-1.5" },
        h("div", { class: "fs-label" }, t("metrics")),
        metrics,
        h("p", { class: "text-xs muted" }, t("metrics_note", { url: `${window.location.origin}/metrics` }))
      )
    );
  };

  // ---------------------------------------------------------------- audit
  const auditTab = (): HTMLElement => {
    const names = { web: t("ch_web"), token: t("ch_token"), mcp: t("ch_mcp"), telegram: t("ch_telegram"), "self-heal": t("ch_self_heal"), system: t("ch_system") } as const;
    // What was done in words; the daemon's own name for it stays in the tooltip
    const auditActionLabel = (action: string): HTMLElement => {
      const key = auditActionKey(action);
      return key ? h("span", { class: "text-xs", title: action }, t(key)) : h("span", { class: "font-mono text-xs" }, action);
    };
    const refresh = button(
      t("audit_refresh"),
      "btn-ghost btn-xs",
      () => {
        audit = null;
        load("audit");
      },
      "refresh"
    );
    const now = ctx.now();
    let list: HTMLElement | null = null;
    if (audit === null) list = loading.has("audit") ? spinner() : null;
    else if (audit.length === 0) list = h("p", { class: "faint" }, t("audit_empty"));
    else {
      list = h(
        "ul",
        { class: "divide-y divide-base-content/[0.06]" },
        ...audit.map((entry) => {
          const [key, cls] = OUTCOME[entry.outcome];
          return h(
            "li",
            { class: "py-2 space-y-0.5" },
            h(
              "div",
              { class: "flex flex-wrap items-baseline gap-x-2" },
              h("span", { class: `text-xs font-semibold ${cls}` }, t(key)),
              auditActionLabel(entry.action),
              h("span", { class: "text-xs muted" }, auditCaller(entry, names)),
              h("span", { class: "ml-auto text-[0.6875rem] faint num", title: new Date(entry.tsIso).toLocaleString(ctx.tr.locale, { hour12: false }) }, formatAgo(Date.parse(entry.tsIso), now, ctx.tr.locale))
            ),
            entry.detail ? h("div", { class: "text-[0.6875rem] faint break-words" }, entry.detail) : null
          );
        })
      );
    }
    return h("div", { class: "space-y-3" }, h("div", { class: "flex items-start justify-between gap-3" }, h("p", { class: "muted" }, t("audit_intro")), refresh), list);
  };

  // ---------------------------------------------------------------- frame
  const load = (what: "tokens" | "audit" | "device" | "chats"): void => {
    if (loading.has(what)) return;
    loading.add(what);
    const epoch = deviceEpoch;
    const request =
      what === "tokens"
        ? ctx.api.tokens().then((res) => void (tokens = res.tokens))
        : what === "audit"
          ? ctx.api.audit(AUDIT_LIMIT).then((res) => void (audit = res.entries))
          : what === "chats"
            ? ctx.api.telegramChats().then((res) => void (chats = res.chats))
            : ctx.api.deviceProfile().then((res) => void (device = res));
    void request.catch(fail).finally(() => {
      loading.delete(what);
      // A test or save ended while the profile was on its way: what came back may predate it
      if (what === "device" && epoch !== deviceEpoch) {
        device = null;
        if (tab === "device") return load("device");
      }
      render();
    });
    render();
  };

  const select = (next: SettingsTab): void => {
    tab = next;
    if (next === "tokens" && tokens === null) load("tokens");
    else if (next === "audit" && audit === null) load("audit");
    else if (next === "device" && device === null) load("device");
    // A chat may have sent /auth since the tab was last open: read the list each time
    else if (next === "telegram" && summary?.telegram.configured === true) load("chats");
    else render();
    // The experimental writes and their results change with every write: read them each time
    if (next === "device") {
      loadExperimental();
      loadBuild();
    }
  };

  const history = historyEditor(ctx, t, (s) => { summary = s; }, () => { if (dialog.open && tab === "history") render(); });
  const VIEWS: Readonly<Record<SettingsTab, () => HTMLElement>> = {
    router: routerTab,
    device: deviceTab,
    general: generalTab,
    history: () => summary?.history ? history.view(summary.history) : notice(t("history_unavailable")),
    login: loginTab,
    tokens: tokensTab,
    telegram: telegramTab,
    security: securityTab,
    audit: auditTab,
  };

  const render = (): void => {
    const labels = TAB_LABEL_CLASS[ctx.tr.locale];
    const nav = h(
      "nav",
      { class: "fs-seg fs-settings-nav w-full sm:w-auto justify-between", attrs: { "aria-label": t("title") } },
      ...TABS.map((entry) =>
        h(
          "button",
          { class: entry.id === tab ? "is-active" : "", title: t(entry.key), attrs: { type: "button", "aria-label": t(entry.key), "aria-current": entry.id === tab ? "true" : "false" }, on: { click: () => select(entry.id) } },
          icon(entry.icon),
          h("span", { class: labels.label }, t(entry.key))
        )
      )
    );
    const current = TABS.find((entry) => entry.id === tab);
    mount(
      dialog,
      h(
        "div",
        { class: "modal-box sm:max-w-4xl p-0 flex flex-col max-h-[90dvh]" },
        h(
          "div",
          { class: "flex items-center gap-2 px-5 pt-5 pb-3" },
          icon("settings", "text-primary text-lg"),
          h("h3", { class: "text-lg font-bold serif" }, t("title")),
          h("button", { class: "ml-auto btn btn-ghost btn-sm btn-circle", attrs: { type: "button", "aria-label": ctx.t("common.close") }, on: { click: () => void guardedClose() } }, icon("x", "text-base"))
        ),
        h(
          "div",
          { class: "@container flex-1 overflow-y-auto px-5 pb-5 space-y-4 text-sm" },
          guided ? notice(summary?.cpe ? t("guide_review") : t("guide_fresh")) : null,
          nav,
          current ? h("h4", { class: labels.heading }, t(current.key)) : null,
          VIEWS[tab]()
        )
      ),
      guardedBackdrop(ctx.t("common.close"), () => void guardedClose())
    );
  };

  const UNSAVED_TEXT: Readonly<Record<Unsaved, SettingsTextKey>> = {
    history: "unsaved_history",
    token: "unsaved_token",
    router: "unsaved_router",
    password: "unsaved_password",
    permissions: "unsaved_permissions",
  };
  let asking = false;
  /** Close, unless that would lose a token shown once or something typed and not saved, and the owner keeps it. */
  const guardedClose = async (): Promise<void> => {
    if (asking || history.busy) return;
    const token = editing ? tokens?.find((x) => x.id === editing?.id) : undefined;
    const lost = unsaved({
      minted: minted !== null,
      history: history.dirty,
      draft,
      stored: summary?.cpe ?? null,
      password: loginDraft.current !== "" || loginDraft.next !== "" || loginDraft.repeat !== "",
      editing: editing && token ? { stored: token.permissions, ticked: editing.permissions } : null,
    });
    if (lost) {
      asking = true;
      const discard = await ctx.confirm({ title: t("unsaved_title"), body: [t(UNSAVED_TEXT[lost])], confirmLabel: t("discard_close"), tone: lost === "token" ? "error" : "warning" });
      asking = false;
      if (!discard) return;
    }
    if (dialog.open) dialog.close();
  };
  // Escape asks the same way. Taken on the window, after a term's help has had its Escape, and before
  // the browser's own close: a dialog whose `cancel` was refused may be closed by the next Escape unasked
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || !dialog.open || !(event.target instanceof Node) || !dialog.contains(event.target)) return;
    event.preventDefault();
    void guardedClose();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    void guardedClose();
  });

  /** A minted token, a pairing code and a typed router password live only while the dialog is open. */
  const forget = (): void => {
    history.reset();
    minted = null;
    pairing = null;
    pairingInFlight = false;
    agentToken = null;
    agentSms = true;
    agentBusy = false;
    editing = null;
    renewing = null;
    draftPermissions = [...DEFAULT_PERMISSIONS];
    draftRedact = true;
    draft.password = "";
    Object.assign(loginDraft, { current: "", next: "", repeat: "" });
    pauseHost = null;
  };
  dialog.addEventListener("close", () => {
    // The event comes up to a frame after the close; opened again by then, open() has forgotten it all
    // already, and drawing here would put the closed settings over the new ones
    if (dialog.open) return;
    forget();
    // Off the page too, not only off the screen: the closed dialog keeps its last content otherwise
    render();
    pauseHost = null;
  });
  ctx.store.subscribe(["scheduler"], () => {
    if (dialog.open && tab === "router") renderPause();
  });
  ctx.tr.onChange(() => {
    if (dialog.open) render();
  });

  /** The dialog before the settings arrive: open at once, so a slow daemon still answers the click. */
  let opening = 0;
  const openingBox = (body: HTMLElement): void => {
    mount(
      dialog,
      h(
        "div",
        { class: "modal-box sm:max-w-4xl p-0 flex flex-col" },
        h(
          "div",
          { class: "flex items-center gap-2 px-5 pt-5 pb-3" },
          icon("settings", "text-primary text-lg"),
          h("h3", { class: "text-lg font-bold serif" }, t("title")),
          h("form", { class: "ml-auto", attrs: { method: "dialog" } }, h("button", { class: "btn btn-ghost btn-sm btn-circle", attrs: { "aria-label": ctx.t("common.close") } }, icon("x", "text-base")))
        ),
        h("div", { class: "px-5 pb-5" }, body)
      ),
      modalBackdrop(ctx.t("common.close"))
    );
  };
  const loadSettings = (nextTab: SettingsTab, isGuided: boolean, fresh: boolean): void => {
    const run = ++opening;
    void ctx.api
      .consoleSettings()
      .then((s) => {
        if (run !== opening || !dialog.open) return;
        summary = s;
        guided = isGuided;
        draft = draftOf(s.cpe);
        lastResult = null;
        lastTested = null;
        tokens = null;
        chats = null;
        audit = null;
        device = null;
        report = null;
        experimental = null;
        select(nextTab);
        // An imported connection is tested at once; the user only has to confirm it
        if (isGuided && s.cpe) void runTest(false);
      })
      .catch((err: unknown) => {
        if (run !== opening || !dialog.open) return;
        if (!fresh) return fail(err);
        // Nothing to show yet: say so in the dialog, with a way to try again
        const retry = h("button", { class: "btn btn-primary btn-sm rounded-lg", attrs: { type: "button" }, data: { settingsRetry: "1" } }, t("open_retry"));
        retry.addEventListener("click", () => {
          openingBox(loadingState(t("loading")));
          loadSettings(nextTab, isGuided, true);
        });
        openingBox(h("div", { class: "space-y-3", attrs: { role: "alert" } }, emptyState("alert", t("open_failed"), ctx.describeError(err)), h("div", { class: "flex justify-center" }, retry)));
        retry.focus();
      });
  };
  const open = (nextTab: SettingsTab = "router", isGuided = false): void => {
    // Open at once with a loading state; a failure is then said in the dialog, not only in a toast
    const fresh = !dialog.open;
    if (fresh) {
      forget();
      openingBox(loadingState(t("loading")));
      dialog.showModal();
    }
    loadSettings(nextTab, isGuided, fresh);
  };
  return { open };
}
