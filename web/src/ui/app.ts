import { ApiClient, ApiError } from "../core/api.ts";
import { RECOVERY_COMMANDS, passwordProblem } from "../core/console-view.ts";
import { versionLabel } from "../core/device-access-view.ts";
import { createEndpoints } from "../core/endpoints.ts";
import { lazyLoad, loaded, onFailedLoad } from "../core/feedback.ts";
import type { PanelWords } from "../i18n/panels-zh-CN.ts";
import { type Locale, Translator, detectLocale } from "../core/i18n.ts";
import { closeStreamsForBackForwardCache } from "../core/page-lifecycle.ts";
import { prefetchOnIntent } from "../core/prefetch.ts";
import { type KeyValueStorage, loadPreferences, savePreference } from "../core/prefs.ts";
import { type SeasonChoice, type SeasonView, bonusOf, editionOf, eggPreview, saveSeasonChoice, seasonDay, seasonView, settlePreferences } from "../core/seasonal.ts";
import { rememberSignedIn } from "../core/preload.ts";
import { PASSWORD_ONLY, autoEntry, loginLayout, signInResultKey, takeSignInResult } from "../core/sign-in-view.ts";
import { PrivacyState, maskValue } from "../core/privacy.ts";
import { type EventSourceLike, type SseEvent, SseClient } from "../core/sse.ts";
import { Store, mergeAlerts, reduceSseEvent } from "../core/store.ts";
import type { SettingsDictionary } from "../i18n/settings.ts";
import type { MessageKey } from "../i18n/zh-CN.ts";
import { mountBanners } from "./banners.ts";
import { mountCharts } from "./charts.ts";
import type { AppContext } from "./context.ts";
import { nameDialogs } from "./dialog-names.ts";
import { byId, show } from "./dom.ts";
import { VIEW_EVENT, type ViewName, mountHeader } from "./header.ts";
import { mountReportLinks } from "./year-nav.ts";
import { mountHealthCard } from "./health-card.ts";
import { mountIdentityCards } from "./identity-cards.ts";
import { mountNeighbors } from "./neighbors.ts";
import { mountOperatorCards } from "./operator-cards.ts";
import { mountProgress } from "./progress.ts";
import { mountRfCard } from "./rf-card.ts";
import { applyI18n, clearSuccessToasts, confirmDialog, describeError, showToast, watchDialogsForToasts } from "./services.ts";
import type { SettingsTab } from "./settings.ts";
import { applyTheme, watchSystemTheme } from "./theme.ts";
import { mountTopology } from "./topology.ts";
import { mountFreshness } from "./freshness-view.ts";
import { watchForNewBuild } from "./new-build.ts";
import { mountTrafficCard } from "./traffic-card.ts";

/** Scheduler status has no SSE frame of its own; this in-memory read costs the router nothing. */
const SESSION_STATUS_POLL_MS = 10_000;

/** Sign in; choose the console password with the setup code; or reset it with a reset code. */
type LoginMode = "login" | "setup" | "reset";

const LOGIN_KEYS: Readonly<Record<LoginMode, { note: MessageKey | null; code: MessageKey; password: MessageKey; submit: MessageKey; error: MessageKey }>> = {
  login: { note: null, code: "login.setup_code", password: "login.placeholder", submit: "login.submit", error: "login.error_failed" },
  setup: { note: "login.setup_note", code: "login.setup_code", password: "login.new_password", submit: "login.setup_submit", error: "login.error_setup_code" },
  reset: { note: "login.reset_note", code: "login.reset_code", password: "login.new_password", submit: "login.reset_submit", error: "login.error_reset_code" },
};

function browserStorage(): KeyValueStorage {
  try {
    // A full store can still be read and a previous choice to show identifiers removed.
    window.localStorage.getItem("fengsui.probe");
    return window.localStorage;
  } catch {
    const memory = new Map<string, string>();
    return {
      temporary: true,
      getItem: (key) => memory.get(key) ?? null,
      setItem: (key, value) => void memory.set(key, value),
      removeItem: (key) => void memory.delete(key),
    };
  }
}

/** Each language is its own chunk; only the active one loads with the page. */
const DICTIONARIES: Readonly<Record<Locale, () => Promise<Readonly<Record<MessageKey, string>>>>> = {
  "zh-CN": () => import("../i18n/zh-CN.ts").then((m) => m.zhCN),
  en: () => import("../i18n/en.ts").then((m) => m.en),
};
const SETTINGS_WORDS: Readonly<Record<Locale, () => Promise<SettingsDictionary>>> = {
  "zh-CN": () => import("../i18n/settings-zh-CN.ts").then((m) => m.zh),
  en: () => import("../i18n/settings-en.ts").then((m) => m.en),
};

/** Alerts after which what self-healing will do next has changed. */
const SELF_HEAL_ALERTS: ReadonlySet<string> = new Set(["LOCK_ROLLED_BACK", "LOCK_ROLLBACK_FAILED", "WAN_AUTO_RECONNECT", "WAN_RECONNECT_EXHAUSTED", "SELF_HEAL_READ_ONLY"]);

/** How the console reaches its daemon: the page's own origin, or the static demo's services in the same page. */
export interface AppTransport {
  fetchImpl: typeof fetch;
  createEventSource: (url: string) => EventSourceLike;
  /** Set by the static demo, whose backend lives in the page. */
  demo?: boolean;
}

const BROWSER_TRANSPORT: AppTransport = {
  fetchImpl: (input, init) => window.fetch(input, init),
  createEventSource: (url) => new EventSource(url, { withCredentials: true }),
};

export async function startApp(transport: AppTransport = BROWSER_TRANSPORT): Promise<void> {
  const storage = browserStorage();
  const preview = eggPreview(window.location.search, transport.demo === true);
  const today = (): Date => seasonDay(Date.now(), preview);
  /** A choice this browser would not store holds in this page. */
  let unsaved: SeasonChoice | undefined;
  const season = (): SeasonView => {
    const view = seasonView(storage, today());
    return unsaved === undefined ? view : { ...view, choice: unsaved };
  };
  const prefs = settlePreferences(loadPreferences(storage), season());
  const initialLocale = detectLocale(prefs.locale, navigator.languages ?? [navigator.language]);
  let handleUnauthorized = (): void => undefined;
  const api = createEndpoints(new ApiClient({ fetchImpl: transport.fetchImpl, onUnauthorized: () => handleUnauthorized() }));
  // Whether a session exists has nothing to do with the dictionary: ask while the language chunk loads
  const authStatus = api.authStatus();
  authStatus.catch(() => undefined); // answered at the end of startApp
  const tr = new Translator<MessageKey>(initialLocale, await DICTIONARIES[initialLocale]());
  // The first panel request and its words run together. A locale switch waits for this dictionary too.
  const panels: Partial<Record<Locale, PanelWords>> = {};
  let panelsRequested = false;
  const panelWords = async (locale: Locale): Promise<void> => {
    panelsRequested = true;
    panels[locale] ??= await (locale === "en" ? import("../i18n/panels-en.ts") : import("../i18n/panels-zh-CN.ts"));
  };
  const settingsWords: Partial<Record<Locale, SettingsDictionary>> = {};
  let settingsRequested = false;
  const switchLocale = async (locale: Locale): Promise<void> => {
    if (!tr.has(locale)) tr.add(locale, await DICTIONARIES[locale]());
    // Let an open dialog redraw only once both its words and the page's are available.
    if (settingsRequested) settingsWords[locale] ??= await SETTINGS_WORDS[locale]();
    if (panelsRequested) await panelWords(locale);
    tr.setLocale(locale);
  };
  const store = new Store();
  const privacy = new PrivacyState(prefs.maskOnOpen);
  const tickers = new Set<() => void>();
  setInterval(() => {
    if (document.hidden) return;
    for (const listener of [...tickers]) listener();
  }, 1000);

  /** Ask whether the daemon serves another console than this page; `true`: the page is about to reload for it. */
  let newBuild = (_asked?: boolean): Promise<boolean> => Promise.resolve(false);
  const ctx: AppContext = {
    panel: async module => (await Promise.all([loaded(module), loaded(panelWords(tr.locale))]))[0],
    get words() { return panels[tr.locale]!; },
    tr,
    t: (key, params) => tr.t(key, params),
    store,
    api,
    privacy,
    prefs,
    storage,
    toast: (message, tone, action) => showToast(tr, message, tone, action),
    season: {
      view: season,
      choose: (choice) => {
        const on = season().season;
        unsaved = !on || saveSeasonChoice(storage, on, choice) ? undefined : choice;
        applyTheme(prefs, true, season());
        // Switched back from the notice while the picker is open
        if (byId<HTMLDialogElement>("appearanceDialog").open) void loadAppearance().then((dialog) => dialog.refresh(), ignore);
      },
    },
    confirm: (options) => confirmDialog(tr, options),
    routerSettings: (target) => void loadControls().then((controls) => controls.open(target), () => undefined),
    describeError: (error) => describeError(tr, error),
    now: () => Date.now(),
    demo: transport.demo === true,
    onTick: (listener) => {
      tickers.add(listener);
      return () => tickers.delete(listener);
    },
  };

  watchDialogsForToasts();
  applyI18n(tr);
  tr.onChange((locale) => {
    savePreference(storage, "locale", locale);
    prefs.locale = locale;
    applyI18n(tr);
  });
  applyTheme(prefs, false, season());
  watchSystemTheme(prefs, season);
  // What a seasonal theme brings along is a chunk of its own; if it does not load, the theme is all there is
  const root = document.documentElement;
  const startSeason = (): void => {
    if (editionOf(root.dataset["theme"]) ?? bonusOf(root.dataset["theme"])) void import("./season.ts").then((m) => m.startSeason(ctx)).catch(() => undefined);
  };
  startSeason();
  new MutationObserver(startSeason).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  // A season begins or ends in a page left open overnight, too
  let date = today().getDate();
  ctx.onTick(() => {
    if (date === today().getDate()) return;
    date = today().getDate();
    applyTheme(prefs, true, season());
  });
  nameDialogs();

  // A tab left open over an upgrade reloads by itself: asked at every `hello` (the daemon restarts to upgrade,
  // so the stream reconnects) and when a part of the console does not load
  newBuild = watchForNewBuild(ctx);
  onFailedLoad(() => void newBuild(true));
  // Dialogs and drawers are lazy chunks, loaded on first use. A chunk that fails to load is most often one an
  // upgraded daemon no longer serves: the page then reloads. Otherwise it says so, and the next click loads it again
  const lazy = <T>(load: () => Promise<T>): (() => Promise<T>) =>
    lazyLoad(load, () => void newBuild(true).then((reloading) => {
      if (!reloading) ctx.toast(tr.t("err.reload_after_update"), "error");
    }));
  const ignore = (): undefined => undefined;
  const loadAppearance = lazy(() => ctx.panel(import("./appearance.ts")).then((m) => m.mountAppearance(ctx, switchLocale)));
  const loadAlerts = lazy(() => import("./alerts.ts").then((m) => m.mountAlerts(ctx)));
  const openAlerts = (): void => {
    void loadAlerts().then((panel) => panel.open(), ignore);
  };
  const loadControls = lazy(() => ctx.panel(import("./controls.ts")).then((m) => m.mountControls(ctx)));
  const loadYear = lazy(() => ctx.panel(import("./year.ts")).then((m) => m.mountYear(ctx)));
  const reports = mountReportLinks(ctx, loadYear);
  const loadMcpGuide = lazy(() => ctx.panel(import("./mcp-guide.ts")).then((m) => m.mountMcpGuide(ctx)));
  const loadSettingsChunk = () => Promise.all([import("./settings.ts"), SETTINGS_WORDS[tr.locale]()]);
  const loadSettings = lazy(async () => {
    settingsRequested = true;
    const locale = tr.locale;
    const [module, words] = await loadSettingsChunk();
    settingsWords[locale] = words;
    return module.mountSettings(ctx, () => settingsWords[tr.locale] ?? words);
  });
  const openSettings = (tab?: SettingsTab, guided = false): void => {
    void loadSettings().then((dialog) => dialog.open(tab, guided), ignore);
  };
  let appMounted = false;
  let sse: SseClient | null = null;
  let statusTimer: ReturnType<typeof setInterval> | null = null;

  const loginView = byId("loginView");
  const appView = byId("appView");
  // Start a dialog's chunk downloading when its button is about to be pressed (core/prefetch.ts)
  prefetchOnIntent(
    (type, listener) => document.addEventListener(type, listener, { capture: true, passive: true }),
    (target) => (target instanceof Element ? target.closest<HTMLElement>("[data-action]")?.dataset["action"] : undefined),
    {
      "open-settings": loadSettingsChunk,
      "open-device": loadSettingsChunk,
      "open-controls": () => import("./controls.ts"),
      "open-alerts": () => import("./alerts.ts"),
      "open-appearance": () => import("./appearance.ts"),
      "open-mcp-guide": () => import("./mcp-guide.ts"),
    }
  );

  // A control event supersedes an old rollback notice. A timer tick must
  // let a slow successful poll finish, even if it takes several intervals.
  let sessionRead: symbol | undefined;
  /** `background`: the periodic poll, which nobody is waiting on. */
  const refreshSessionStatus = async (background = false): Promise<void> => {
    if (background && sessionRead) return;
    const request = Symbol();
    sessionRead = request;
    try {
      const before = store.state;
      const snapshot = await api.sessionStatus(background ? { priority: "low" } : undefined);
      if (request !== sessionRead || before.routerEpoch !== store.state.routerEpoch) return;
      const { status, selfHeal } = snapshot;
      store.syncLocks(before, snapshot);
      store.update({ scheduler: status, avoidance: status.avoidance, selfHeal }, ["scheduler"]);
    } catch {
      // The SSE banner already reports an unreachable daemon
    } finally {
      if (request === sessionRead) sessionRead = undefined;
    }
  };

  /** Snapshots `hello` does not carry (contract §3.1): fetched at start and after every reconnect. */
  let snapshotsInFlight: Promise<void> | null = null;
  const loadSnapshots = (): Promise<void> => {
    snapshotsInFlight ??= fetchSnapshots().finally(() => {
      snapshotsInFlight = null;
    });
    return snapshotsInFlight;
  };
  const fetchSnapshots = async (): Promise<void> => {
    const before = store.state;
    const results = await Promise.allSettled([api.telemetry(), api.neighbors(), api.topology(), api.settings(), api.alerts(), api.accessControl()]);
    if (before.routerEpoch !== store.state.routerEpoch) return;
    const [telemetry, neighbors, topology, settings, alerts, access] = results;
    if (telemetry.status === "fulfilled") {
      const v = telemetry.value;
      store.update(
        {
          scheduler: v.schedulerStatus,
          avoidance: v.schedulerStatus.avoidance,
          telemetry: store.state.telemetry === before.telemetry ? v.telemetry : store.state.telemetry,
          alerts: mergeAlerts(store.state.alerts, v.recentAlerts),
        },
        ["scheduler", "telemetry", "alerts"]
      );
      store.syncLocks(before, v);
    } else if (settings.status === "fulfilled") store.syncLocks(before, settings.value);
    if (neighbors.status === "fulfilled") store.update({ neighbors: neighbors.value.neighbors }, ["neighbors"]);
    store.loadSnapshots(before, {
      ...(topology.status === "fulfilled" && { topology: topology.value.topology }),
      ...(access.status === "fulfilled" && { accessControl: access.value.accessControl, accessGuard: access.value.guard }),
      ...(settings.status === "fulfilled" && { settings: settings.value.settings }),
    });
    if (alerts.status === "fulfilled") store.update({ alerts: mergeAlerts(store.state.alerts, alerts.value.alerts) }, ["alerts"]);
  };

  // The caller's protected devices come only from the daemon cache. Observe
  // merged snapshots too: either half can arrive by push or by HTTP echo.
  let previousTopology = store.state.topology;
  let previousGuard = store.state.accessGuard;
  store.subscribe(["topology", "accessControl"], () => {
    const { topology, accessControl, accessGuard } = store.state;
    const changed = topology !== previousTopology && accessGuard === previousGuard;
    previousTopology = topology;
    previousGuard = accessGuard;
    if (!topology || (!changed && (accessGuard || !accessControl))) return;
    void api.accessControl().then(r => {
      const current = store.state;
      const list = r.accessControl;
      if (current.topology !== topology || !list || topology.routerRevision !== list.routerRevision) return;
      // A manual refresh may have finished in between. Compare the table
      // actually on screen, independently of the caller-specific guard.
      const newer = !current.accessControl || list.capturedAtMs > current.accessControl.capturedAtMs;
      const sameGuard = current.accessGuard === accessGuard;
      if (newer || sameGuard) store.update({
        ...(sameGuard && { accessGuard: r.guard }),
        ...(newer && { accessControl: list }),
      }, ["accessControl"]);
    }).catch(() => undefined);
  });

  const notifySideEffects = (event: SseEvent): void => {
    switch (event.name) {
      case "router:changed":
        clearSuccessToasts();
        privacy.forgetDevices();
        void refreshSessionStatus();
        return;
      case "hello":
        void newBuild();
        void loadSnapshots();
        // `hello` carries the scheduler but not what self-healing will do next
        void refreshSessionStatus();
        return;
      case "alert": {
        const alert = event.data;
        if (alert.code.startsWith("CIRCUIT_") || SELF_HEAL_ALERTS.has(alert.code)) void refreshSessionStatus();
        if (alert.severity !== "info") ctx.toast(tr.pick(alert.messageZh, alert.messageEn), alert.severity === "critical" ? "error" : "warning");
        // The AI agent test's reminder also reaches a console left in a background tab; a click opens the alerts, which reads it
        if (alert.code === "AGENT_TEST_STILL_ON" && "Notification" in window && Notification.permission === "granted" && document.hidden) {
          const notice = new Notification(tr.t("toast.agent_test_still_on"), { body: tr.pick(alert.messageZh, alert.messageEn), tag: alert.id });
          notice.addEventListener("click", () => {
            window.focus();
            notice.close();
            openAlerts();
          });
        }
        return;
      }
      case "control:applied":
        // A write whose read-back differs, or could not be read, is a warning, not a success
        ctx.toast(tr.pick(event.data.summaryZh, event.data.summaryEn), event.data.check?.readback === "mismatch" || event.data.check?.readback === "unknown" ? "warning" : "success");
        // A lock opens (an unlock closes) self-healing's window: show it without waiting for the next poll
        if (event.data.lockState) void refreshSessionStatus();
        return;
      case "session:avoidance":
        if (!event.data.active && event.data.stateCode === "-1") ctx.toast(tr.pick(event.data.messageZh, event.data.messageEn), "info");
        return;
      case "sms:new": {
        const msg = event.data;
        const masked = privacy.isMasked("sms");
        const number = msg.sender.displayNumber || msg.phone;
        const who = msg.contact?.name ?? (masked ? maskValue("phone", number) : number);
        const code = msg.verificationCode;
        ctx.toast(code && !masked ? tr.t("toast.new_sms_otp", { who, code }) : tr.t("toast.new_sms", { who }), "info");
        if ("Notification" in window && Notification.permission === "granted" && document.hidden) {
          // Privacy mode keeps message text (and codes) out of OS notification centres
          const body = masked ? "" : msg.content.slice(0, 180);
          new Notification(tr.t("toast.new_sms", { who }), { body, tag: msg.uid });
        }
        return;
      }
      default:
        return;
    }
  };

  const startStreams = (): void => {
    sse?.stop();
    sse = new SseClient({
      url: "/api/events",
      createEventSource: transport.createEventSource,
      onEvent: (event) => {
        store.apply(reduceSseEvent(store.state, event));
        notifySideEffects(event);
      },
      onStatus: (status) => {
        store.update({ sse: status }, ["sse"]);
        // The auth probe answers 200 { authenticated: false }, so the API client's 401 hook never fires here
        if (status.state === "unauthorized") handleUnauthorized();
      },
      isAuthenticated: async () => (await api.authStatus()).authenticated,
    });
    sse.start();
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = setInterval(() => {
      if (!document.hidden) void refreshSessionStatus(true);
    }, SESSION_STATUS_POLL_MS);
  };

  let loginMode: LoginMode = "login";
  /** The ways the daemon offers this client to sign in (the password alone until it has said). */
  let methods = PASSWORD_ONLY;
  /** Signing out in this tab holds the page back from entering by itself (open access, Cloudflare Access). */
  const SIGNED_OUT_KEY = "fengsui.signedOutHere";
  const signedOutHere = (): boolean => {
    try {
      return window.sessionStorage.getItem(SIGNED_OUT_KEY) === "1";
    } catch {
      return false;
    }
  };
  const holdAutoEntry = (hold: boolean): void => {
    try {
      if (hold) window.sessionStorage.setItem(SIGNED_OUT_KEY, "1");
      else window.sessionStorage.removeItem(SIGNED_OUT_KEY);
    } catch {
      // no session storage: the page enters by itself again, which only costs a click on "sign out" twice
    }
  };
  /** The keys go into data-i18n attributes, so a language switch relabels the current mode. */
  const setLoginMode = (mode: LoginMode): void => {
    loginMode = mode;
    const keys = LOGIN_KEYS[mode];
    const relabel = (el: HTMLElement, key: MessageKey, attribute: "i18n" | "i18nPlaceholder"): void => {
      el.dataset[attribute] = key;
      if (attribute === "i18n") el.textContent = tr.t(key);
      else (el as HTMLInputElement).placeholder = tr.t(key);
    };
    if (keys.note) relabel(byId("loginModeText"), keys.note, "i18n");
    byId("loginModeCommand").textContent = mode === "login" ? "" : RECOVERY_COMMANDS[mode];
    show(byId("loginModeNote"), keys.note !== null);
    show(byId("loginCodeRow"), mode !== "login");
    show(byId("loginConfirmRow"), mode !== "login");
    relabel(byId("loginCode"), keys.code, "i18nPlaceholder");
    const password = byId<HTMLInputElement>("loginToken");
    // What this client may sign in with (the daemon says): the password row, the linked accounts, open access
    const layout = loginLayout(mode, methods);
    relabel(password, layout.codeOnly ? "login.new_password_optional" : keys.password, "i18nPlaceholder");
    password.autocomplete = mode === "login" ? "current-password" : "new-password";
    relabel(byId("loginSubmit"), layout.codeOnly ? "login.reset_submit_code_only" : keys.submit, "i18n");
    show(password.closest("label") ?? password, layout.password);
    show(byId("loginSubmit"), layout.submit);
    show(byId("loginGithub"), layout.github);
    byId("loginOidc").textContent = tr.t("login.oidc", { name: layout.oidc ?? "" });
    show(byId("loginOidc"), layout.oidc !== null);
    show(byId("loginAccess"), layout.access);
    show(byId("loginOpen"), layout.open);
    const toggle = byId("loginModeToggle");
    relabel(toggle, mode === "reset" ? "login.back" : methods.password ? "login.forgot" : "login.cant_sign_in", "i18n");
    show(toggle, mode !== "setup");
    byId("loginError").classList.add("hidden");
    (mode === "login" ? password : byId<HTMLInputElement>("loginCode")).focus();
  };
  byId("loginModeToggle").addEventListener("click", () => setLoginMode(loginMode === "reset" ? "login" : "reset"));

  const showLogin = (expired: boolean, setupRequired = false): void => {
    reports.suspend();
    for (const dialog of document.querySelectorAll<HTMLDialogElement>("dialog[open]")) dialog.close();
    sse?.stop();
    privacy.forgetDevices();
    privacy.setGlobal(prefs.maskOnOpen);
    rememberSignedIn(storage, false);
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = null;
    appView.classList.add("hidden");
    loginView.classList.remove("hidden");
    setLoginMode(setupRequired ? "setup" : "login");
    const error = byId("loginError");
    error.textContent = expired ? tr.t("login.expired") : "";
    error.classList.toggle("hidden", !expired);
    // A daemon that restarted ends every session: after an upgrade this is where an open page finds itself
    if (expired) void newBuild();
    // The ways to sign in may have changed since this page loaded (password turned off, an account linked)
    if (expired) {
      void api.authStatus().then(
        (status) => {
          methods = status.methods;
          if (loginMode !== "login" || loginView.classList.contains("hidden")) return;
          setLoginMode("login");
          error.classList.remove("hidden");
        },
        () => undefined
      );
    }
  };

  /** First run or an upgrade from .env: lead into the router settings until they are confirmed. */
  const guideSetup = (): void => {
    void api
      .consoleSettings()
      .then((settings) => {
        if (!settings.cpe || settings.reviewPending) openSettings("router", true);
      })
      .catch(() => undefined);
  };

  const enterApp = (): void => {
    rememberSignedIn(storage, true);
    loginView.classList.add("hidden");
    appView.classList.remove("hidden");
    if (!appMounted) {
      appMounted = true;
      // The SMS centre is a lazy chunk, loaded the first time its view is shown (again on the next visit if that failed)
      const loadSms = lazy(() => import("./sms/index.ts").then((m) => m.mountSms(ctx, true)));
      document.addEventListener(VIEW_EVENT, (event) => {
        if ((event as CustomEvent<ViewName>).detail === "sms") void loadSms().catch(ignore);
      });
      mountHeader(ctx);
      mountBanners(ctx, { reconnectNow: () => sse?.reconnectNow(), refreshStatus: refreshSessionStatus });
      mountOperatorCards(ctx);
      mountIdentityCards(ctx);
      mountRfCard(ctx);
      mountTrafficCard(ctx);
      mountHealthCard(ctx);
      mountProgress(ctx, { refreshStatus: refreshSessionStatus });
      mountCharts(ctx);
      mountNeighbors(ctx);
      mountTopology(ctx);
      mountFreshness(ctx, { reload: loadSnapshots });
      applyI18n(tr);
      // The version with the model the daemon goes by (the router may be another model than the H168-383)
      let version: string | null = null;
      const renderVersion = (): void => {
        if (version !== null) byId("versionLabel").textContent = versionLabel(version, store.state.scheduler);
      };
      store.subscribe("scheduler", renderVersion);
      void api
        .health()
        .then((h) => {
          version = h.version;
          renderVersion();
        })
        .catch(() => undefined);
    }
    reports.resume();
    startStreams();
    void loadSnapshots();
    guideSetup();
  };

  handleUnauthorized = () => {
    if (!loginView.classList.contains("hidden")) return;
    showLogin(true);
  };

  /** While the daemon refuses sign-ins for a while, the button waits and the message counts down. */
  let rateLimitedUntil = 0;
  let rateLimitTimer: ReturnType<typeof setInterval> | null = null;
  const loginError = (message: string): void => {
    const error = byId("loginError");
    error.textContent = message;
    error.classList.remove("hidden");
  };
  const startRateLimit = (seconds: number): void => {
    rateLimitedUntil = Date.now() + seconds * 1000;
    const button = byId<HTMLButtonElement>("loginSubmit");
    if (rateLimitTimer) clearInterval(rateLimitTimer);
    const tick = (): void => {
      const left = Math.ceil((rateLimitedUntil - Date.now()) / 1000);
      if (left <= 0) {
        if (rateLimitTimer) clearInterval(rateLimitTimer);
        rateLimitTimer = null;
        button.disabled = false;
        byId("loginError").classList.add("hidden");
        return;
      }
      button.disabled = true;
      loginError(tr.t("login.error_rate_limited", { seconds: left }));
    };
    tick();
    rateLimitTimer = setInterval(tick, 1000);
  };

  byId<HTMLFormElement>("loginForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = byId<HTMLInputElement>("loginToken");
    const codeInput = byId<HTMLInputElement>("loginCode");
    const confirmInput = byId<HTMLInputElement>("loginConfirm");
    const button = byId<HTMLButtonElement>("loginSubmit");
    const error = byId("loginError");
    const showError = loginError;
    const password = input.value;
    const code = codeInput.value.trim();
    const mode = loginMode;
    if (rateLimitedUntil > Date.now()) return;
    // The form is novalidate: say what is missing instead of doing nothing
    if (mode !== "login" && !code) {
      showError(tr.t("login.error_empty_code"));
      codeInput.focus();
      return;
    }
    // Password sign-in is off: a reset code alone gets the owner in; a new password is optional
    const codeOnly = loginLayout(mode, methods).codeOnly && !password && !confirmInput.value;
    if (!password && !codeOnly) {
      showError(tr.t("login.error_empty"));
      input.focus();
      return;
    }
    if (mode !== "login" && !codeOnly) {
      const problem = passwordProblem(password, confirmInput.value);
      if (problem) {
        showError(tr.t(problem === "short" ? "login.error_short" : "login.error_mismatch"));
        return;
      }
    }
    button.disabled = true;
    button.textContent = tr.t("login.submitting");
    error.classList.add("hidden");
    input.removeAttribute("aria-invalid");
    const request = mode === "login" ? api.login(password) : mode === "setup" ? api.setupLogin(code, password) : api.resetLogin(code, codeOnly ? undefined : password);
    request
      .then(() => {
        holdAutoEntry(false);
        input.value = "";
        codeInput.value = "";
        confirmInput.value = "";
        setLoginMode("login");
        enterApp();
      })
      .catch((err: unknown) => {
        let message = tr.t(LOGIN_KEYS[mode].error);
        if (err instanceof ApiError && err.kind === "rate_limited") {
          startRateLimit(err.envelope?.retryAfterSec ?? 60);
          return;
        } else if (err instanceof ApiError && (err.kind === "network" || err.kind === "timeout")) {
          message = tr.t("login.error_network");
        } else if (err instanceof ApiError && err.kind === "validation") {
          message = tr.t("login.error_short");
        } else if (err instanceof ApiError && err.envelope?.errorCode === "ALREADY_SET_UP") {
          setLoginMode("login");
          message = tr.t("login.error_set_up");
        }
        showError(message);
        // A wrong password is retyped, not added to
        if (!(err instanceof ApiError) || (err.kind !== "network" && err.kind !== "timeout")) {
          input.setAttribute("aria-invalid", "true");
          input.select();
        }
      })
      .finally(() => {
        button.disabled = rateLimitedUntil > Date.now();
        button.textContent = tr.t(LOGIN_KEYS[loginMode].submit);
      });
  });

  /**
   * Sign out, and reload only once the daemon has ended the session: a failed request leaves the console as
   * it is with a notice, so nobody walks away from a console that is still signed in. On a touch screen,
   * where the button sits next to Settings, a mistap is asked about first.
   */
  const logout = (button: HTMLButtonElement): void => {
    if (button.disabled) return;
    const coarse = window.matchMedia("(pointer: coarse)").matches;
    const asked = coarse ? ctx.confirm({ title: tr.t("logout.confirm_title"), body: [tr.t("logout.confirm_body")], confirmLabel: tr.t("nav.logout"), tone: "warning" }) : Promise.resolve(true);
    void asked.then((ok) => {
      if (!ok) return;
      button.disabled = true;
      api
        .logout()
        .then(() => {
          holdAutoEntry(true);
          window.location.reload();
        })
        .catch((err: unknown) => {
          button.disabled = false;
          ctx.toast(tr.t("logout.failed", { message: describeError(tr, err) }), "error");
        });
    });
  };

  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-action]") : null;
    switch (target?.dataset["action"]) {
      case "open-year":
        reports.open();
        break;
      case "toggle-locale":
        void switchLocale(tr.locale === "zh-CN" ? "en" : "zh-CN").catch(() => newBuild(true).then((reloading) => {
          if (!reloading) ctx.toast(tr.t("err.reload_after_update"), "error");
        }));
        return;
      case "open-appearance":
        void loadAppearance().then((dialog) => dialog.open(), ignore);
        return;
      case "open-alerts":
        openAlerts();
        return;
      case "open-controls":
        void loadControls().then((controls) => controls.open(), ignore);
        return;
      case "open-mcp-guide":
        void loadMcpGuide().then((guide) => guide.open(), ignore);
        return;
      case "open-settings":
        openSettings();
        return;
      case "open-device":
        openSettings("device");
        return;
      case "open-general":
        openSettings("general");
        return;
      case "toggle-privacy":
        privacy.setGlobal(!privacy.globalMasked);
        return;
      case "logout":
        if (target instanceof HTMLButtonElement) logout(target);
        return;
      default:
        return;
    }
  });

  closeStreamsForBackForwardCache((type, listener) => window.addEventListener(type, listener), {
    stop: () => {
      sse?.stop();
      if (statusTimer) clearInterval(statusTimer);
      statusTimer = null;
    },
    restart: startStreams,
    running: () => appMounted && !appView.classList.contains("hidden"),
  });
  window.addEventListener("online", () => sse?.reconnectNow());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      sse?.reconnectNow();
      void refreshSessionStatus();
    }
  });

  /** Enter through Cloudflare Access or open access. `quiet`: the page tried by itself, so only a real answer is shown. */
  const enterWith = (kind: "access" | "open", quiet: boolean): void => {
    const button = byId<HTMLButtonElement>(kind === "access" ? "loginAccess" : "loginOpen");
    button.disabled = true;
    (kind === "access" ? api.accessSignIn() : api.openSignIn())
      .then(() => {
        holdAutoEntry(false);
        enterApp();
      })
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.kind === "rate_limited") {
          startRateLimit(err.envelope?.retryAfterSec ?? 60);
          return;
        }
        const notLinked = err instanceof ApiError && err.envelope?.errorCode === "IDENTITY_NOT_LINKED";
        if (notLinked) loginError(tr.t("login.signin_unknown"));
        else if (!quiet) loginError(tr.t(kind === "access" ? "login.access_failed" : "login.error_network"));
      })
      .finally(() => (button.disabled = false));
  };
  byId("loginAccess").addEventListener("click", () => enterWith("access", false));
  byId("loginOpen").addEventListener("click", () => enterWith("open", false));

  authStatus
    .then((status) => {
      // GitHub sent the browser back with `?signin=<result>`: read it once and take it out of the address
      const outcome = takeSignInResult(window.location.search);
      if (outcome.result !== null) window.history.replaceState(null, "", `${window.location.pathname}${outcome.rest}${window.location.hash}`);
      const words = signInResultKey(outcome.result);
      methods = status.methods;
      if (status.authenticated) {
        enterApp();
        // Linked, or a setup to correct: either way the place to be is FengSui settings → Sign-in
        if (outcome.result === "linked" || outcome.result === "credentials") openSettings("login");
        if (words) ctx.toast(tr.t(words), outcome.result === "linked" ? "success" : "warning");
        return;
      }
      showLogin(false, status.setupRequired);
      if (words) {
        loginError(tr.t(words));
        return;
      }
      const auto = status.setupRequired ? null : autoEntry(methods, signedOutHere());
      if (auto) enterWith(auto, true);
    })
    .catch(() => {
      // Say at once that the daemon cannot be reached, not only after a password was typed
      showLogin(false);
      loginError(tr.t("login.error_network"));
    });
}
