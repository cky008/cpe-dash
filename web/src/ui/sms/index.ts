import type { EnrichedSmsMessage, SmsThreadDetail, SmsThreadSummary } from "../../../../src/api-contract.ts";
import { MAX_SMS_SEGMENTS, detectSmsTextMode } from "../../../../src/sms/text-mode.ts";
import { ApiError } from "../../core/api.ts";
import { canWrite, unavailableSection, writeState } from "../../core/device-access-view.ts";
import type { ThreadFilter } from "../../core/endpoints.ts";
import { DASH } from "../../core/format.ts";
import { LatestRequest, SMS_DELETE_MAX, type SmsActions, formatDayLabel, formatShortTime, parseMsgTime, smsActions, smsActionsKey, threadDeleteUids, threadGroup } from "../../core/sms.ts";
import type { MessageKey } from "../../i18n/zh-CN.ts";
import type { AppContext } from "../context.ts";
import { byId, debounce, h, holdsUnsavedWork, icon, mount, replay, show } from "../dom.ts";
import { VIEW_EVENT, type ViewName } from "../header.ts";
import { revealButton } from "../sensitive.ts";
import { emptyState, loadingState, unavailableState } from "../widgets.ts";
import { billingLine, openCompose } from "./compose.ts";
import { openContacts } from "./contacts.ts";
import { forwardingButton } from "./forwarding.ts";
import { sendAndReport } from "./send.ts";
import { openTrash } from "./trash.ts";
import { SMS_SCOPE, type SendNotice, type SmsShared, avatar, copyOtp, countryName, isBrandSender, messageBody, otpChip, senderTitle, shownNumber } from "./shared.ts";

const FILTERS: ReadonlyArray<{ id: ThreadFilter; key: MessageKey; icon: string; cls: string; empty: MessageKey }> = [
  { id: "all", key: "sms.inbox", icon: "inbox", cls: "text-primary", empty: "sms.all_empty" },
  { id: "unread", key: "sms.unread", icon: "unread", cls: "text-warning", empty: "sms.unread_empty" },
  { id: "otp", key: "sms.otp", icon: "key", cls: "text-success", empty: "sms.otp_empty" },
];

const GROUP_KEYS: Readonly<Record<ReturnType<typeof threadGroup>, MessageKey>> = {
  today: "sms.group_today",
  yesterday: "sms.group_yesterday",
  week: "sms.group_week",
  month: "sms.group_month",
  earlier: "sms.group_earlier",
};

/** Messages closer than this (same direction, same day) join into one bubble group. */
const GROUP_GAP_MS = 5 * 60_000;

export function mountSms(ctx: AppContext, initiallyVisible: boolean): void {
  const view = byId("smsView");
  const sidebar = byId("smsSidebar");
  const listPane = byId("smsListPane");
  const chatPane = byId("smsChatPane");

  let filter: ThreadFilter = "all";
  let search = "";
  /** `null` until the first listing arrives: loading, not "no conversations". */
  let threads: SmsThreadSummary[] | null = null;
  let navCounts = { all: 0, unread: 0, otp: 0 };
  let selectedKey: string | null = null;
  let thread: SmsThreadDetail | null = null;
  let notice: SendNotice | null = null;
  let visible = initiallyVisible;
  let dirty = true;
  let syncing = false;
  const seenLatest = new Map<string, string>();
  const renderedUids = new Set<string>();
  let renderedThreadKey: string | null = null;

  const shared: SmsShared = {
    contacts: [],
    countries: [],
    defaultCountryCode: ctx.store.state.sms?.defaultCountryCode ?? "",
    reload: () => reload(),
    openThread: (key) => openThread(key),
    setNotice: (next) => {
      notice = next;
      renderNotice();
    },
    openCompose: (prefill) => openCompose(ctx, shared, prefill),
    openContacts: (prefill) => openContacts(ctx, shared, prefill),
  };

  // ── Static skeleton ────────────────────────────────────────────────────────
  const searchInput = h("input", { attrs: { type: "search", autocomplete: "off", "aria-label": ctx.t("sms.search") } });
  const listTitle = h("h1", { class: "serif text-2xl font-bold leading-none" });
  const listTitleIcon = h("span", { class: "text-[1.35rem]" });
  const listCount = h("span", { class: "ml-auto text-sm muted num" });
  const privacySlot = h("span");
  // Phones have no sidebar: forwarding and Recently deleted open from the list header
  const forwardingSlot = h("span", { class: "md:hidden" });
  const trashCount = h("span", { class: "text-[0.625rem] num" });
  const trashButton = h(
    "button",
    { class: "btn btn-ghost btn-xs rounded-lg gap-1 md:hidden", title: ctx.t("sms.trash"), attrs: { type: "button", "aria-label": ctx.t("sms.trash") }, data: { smsTrash: "header" } },
    icon("trash", "text-sm"),
    trashCount
  );
  trashButton.addEventListener("click", () => openTrash(ctx, shared));
  const mobileFilters = h("div", { class: "fs-seg md:hidden w-full" });
  const threadList = h("div", { class: "flex-1 overflow-y-auto px-2.5 pb-28" });
  // A model nobody verified writes SMS where FengSui implements it for the model, unless its owner turned that off
  const locked = (): boolean => !canWrite(ctx.store.state.scheduler, "smsWrite");
  // What the router's SMS interface can do: a button for a write it has no way to do is not offered
  const actions = (): SmsActions => smsActions(ctx.store.state.sms?.abilities);
  const canSend = (): boolean => !locked() && actions().send;
  const fab = h("button", { class: "fab-compose btn btn-primary btn-circle size-13 absolute right-5 bottom-6 z-10", attrs: { type: "button", "aria-label": ctx.t("sms.new") } }, icon("plus", "text-2xl"));
  fab.addEventListener("click", () => shared.openCompose());
  const listHeader = h(
    "header",
    { class: "px-4 pt-5 pb-3 space-y-3 shrink-0" },
    h("div", { class: "flex items-center gap-1.5 sm:gap-2.5" }, listTitleIcon, listTitle, listCount, forwardingSlot, trashButton, privacySlot),
    h(
      "search",
      { class: "block", attrs: { role: "search" } },
      h("label", { class: "field-soft" }, icon("search"), searchInput, h("kbd", { class: "kbd kbd-xs hidden md:inline-flex opacity-60" }, "/"))
    ),
    mobileFilters
  );

  const messagesList = h("div", { class: "flex-1 overflow-y-auto" });
  const noticeSlot = h("div", { class: "px-4 md:px-6" });
  const replyArea = h("textarea", { attrs: { rows: "1" } });
  // A reply written and not sent yet
  holdsUnsavedWork(() => replyArea.value.trim() !== "");
  const replyHint = h("span", { class: "text-[0.6875rem] faint truncate" });
  const replyMode = h("span", { class: "ml-auto text-[0.6875rem] faint num whitespace-nowrap" });
  const replySend = h("button", { class: "btn btn-primary btn-circle btn-sm", attrs: { type: "submit" } }, icon("arrow-up", "text-base"));
  const replyForm = h(
    "form",
    { class: "px-4 md:px-6 pb-4 pt-2 shrink-0" },
    h("div", { class: "composer mx-auto max-w-3xl" }, replyArea, h("div", { class: "flex items-center gap-2 pl-4 pr-2 pb-2" }, replyHint, replyMode, replySend))
  );
  // Named from the start: it is only an arrow, and the first conversation may not have drawn yet
  replySend.setAttribute("aria-label", ctx.t("chat.send"));
  const nonDialable = h("div", { class: "px-6 py-4 text-xs muted flex items-center justify-center gap-1.5" });
  const chatHeader = h("header", { class: "px-4 md:px-6 pt-4 pb-3 flex items-center gap-3 shrink-0 border-b border-base-content/[0.06]" });
  const chatEmpty = h("div", { class: "flex-1 flex flex-col items-center justify-center gap-5 p-8 text-center anim-fade" });
  // A message that arrives in the open conversation is read out from here (the list itself is redrawn whole)
  const arrivals = h("div", { class: "sr-only", attrs: { "aria-live": "polite", "aria-atomic": "true" }, data: { smsArrivals: "1" } });
  const chatActive = h("div", { class: "hidden flex-1 flex flex-col min-h-0" }, chatHeader, messagesList, arrivals, noticeSlot, nonDialable, replyForm);
  /** The two panes as built here (again after a router without SMS made way for one that has it). */
  const mountPanes = (): void => {
    mount(listPane, listHeader, threadList, fab);
    mount(chatPane, chatEmpty, chatActive);
  };
  mountPanes();

  // ── Data ───────────────────────────────────────────────────────────────────
  const threadRequests = new LatestRequest();
  const loadThreads = async (): Promise<void> => {
    // The filter and search this list is for: they may change while it is on its way
    const asked = { filter, search };
    const latest = threadRequests.begin();
    const res = await ctx.api.smsThreads(asked.filter, asked.search);
    if (!latest()) return;
    threads = res.threads;
    ctx.store.update({ sms: res.status, smsEnabled: true }, ["sms"]);
    if (asked.filter === "all" && !asked.search) {
      navCounts = { all: threads.length, unread: res.status.mirror.unreadTotal, otp: threads.filter((t) => t.hasOtp).length };
    }
    renderThreadList();
    renderSidebar();
  };

  /** The key the conversation on screen was opened with (the daemon may answer with another spelling of it). */
  let shownKey: string | null = null;
  const loadActiveThread = async (preserveScroll: boolean): Promise<void> => {
    const key = selectedKey;
    if (!key) return;
    // Another conversation: the one on screen goes at once, so nothing is read, or answered, in the wrong one
    if (shownKey !== key) {
      thread = null;
      shownKey = null;
      renderConversation({ preserveScroll: false });
    }
    let res: Awaited<ReturnType<typeof ctx.api.smsThread>>;
    try {
      res = await ctx.api.smsThread(key);
    } catch (err) {
      // It never opened: back to the list rather than an empty pane (or, on a phone, a blank screen)
      if (selectedKey === key && thread === null) {
        selectedKey = null;
        view.dataset["mobileView"] = "list";
        renderThreadList();
        renderConversation({ preserveScroll: false });
      }
      throw err;
    }
    if (selectedKey !== key) return;
    thread = res.thread;
    shownKey = key;
    renderConversation({ preserveScroll });
  };

  const reload = async (): Promise<void> => {
    if (!ctx.store.state.smsEnabled) return;
    try {
      await loadThreads();
      await loadActiveThread(true);
      dirty = false;
    } catch (err) {
      if (err instanceof ApiError && err.kind === "sms_disabled") {
        ctx.store.update({ smsEnabled: false }, ["sms"]);
        renderDisabled();
        return;
      }
      // The first listing failed: say so where the list goes, rather than loading for ever
      if (threads === null) mount(threadList, emptyState("alert", ctx.t("sms.load_failed"), ctx.describeError(err)));
      ctx.toast(ctx.describeError(err), "error");
    }
  };

  const loadReference = async (): Promise<void> => {
    const [countries, contacts] = await Promise.allSettled([ctx.api.smsCountries(), ctx.api.smsContacts()]);
    if (countries.status === "fulfilled") {
      shared.countries = countries.value.countries;
      shared.defaultCountryCode = countries.value.defaultCountryCode;
    }
    if (contacts.status === "fulfilled") shared.contacts = contacts.value.contacts;
    renderSidebar();
  };

  // On a phone the list and the chat take turns; focus follows the pane that shows, or it is lost with the
  // one that hid (A16)
  const narrow = (): boolean => matchMedia("(max-width: 767.98px)").matches;
  const showList = (): void => {
    view.dataset["mobileView"] = "list";
    if (narrow() && selectedKey !== null) threadList.querySelector<HTMLElement>(`[data-thread-key="${CSS.escape(selectedKey)}"] .thread-row`)?.focus();
  };
  const focusChat = (): void => {
    const title = chatHeader.querySelector<HTMLElement>("h2");
    if (!narrow() || view.dataset["mobileView"] !== "chat" || !title) return;
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
  };

  const openThread = async (key: string): Promise<void> => {
    selectedKey = key;
    for (const item of threadList.querySelectorAll<HTMLElement>("[data-thread-key]")) {
      const row = item.querySelector<HTMLElement>(".thread-row");
      const on = item.dataset["threadKey"] === key;
      row?.classList.toggle("is-active", on);
      if (on) row?.setAttribute("aria-current", "true");
      else row?.removeAttribute("aria-current");
    }
    view.dataset["mobileView"] = "chat";
    try {
      await loadActiveThread(false);
    } catch (err) {
      ctx.toast(ctx.describeError(err), "error");
    }
    focusChat();
  };

  // ── Sidebar ────────────────────────────────────────────────────────────────
  const renderSidebar = (): void => {
    const status = ctx.store.state.sms;
    const trashTotal = status?.mirror.trashTotal ?? 0;
    trashCount.textContent = trashTotal > 0 ? String(trashTotal) : "";
    trashButton.title = ctx.t("sms.trash");
    trashButton.setAttribute("aria-label", ctx.t("sms.trash"));
    mount(forwardingSlot, forwardingButton(ctx, "header"));
    // The sidebar is the filters' navigation, not an aside to the content (A20)
    sidebar.setAttribute("role", "navigation");
    sidebar.setAttribute("aria-label", ctx.t("sms.filters_nav"));
    const counters = status?.counters;
    const used = counters ? counters.localInbox + counters.localOutbox + counters.localDraft : 0;
    const pct = counters && counters.localMax > 0 ? Math.min(100, (used / counters.localMax) * 100) : 0;
    const syncBtn = h("button", { class: "btn btn-ghost btn-sm rounded-lg justify-start gap-2 font-normal", attrs: { type: "button" } }, icon("refresh", syncing ? "animate-spin" : ""), ctx.t(syncing ? "sms.syncing" : "sms.sync"));
    syncBtn.disabled = syncing;
    syncBtn.addEventListener("click", () => void fullSync());
    mount(
      sidebar,
      ...FILTERS.map((f) => {
        const count = navCounts[f.id];
        return h(
          "button",
          { class: `nav-item ${filter === f.id ? "is-active" : ""}`, attrs: { type: "button", "aria-pressed": String(filter === f.id) }, on: { click: () => setFilter(f.id) } },
          icon(f.icon, f.cls),
          ctx.t(f.key),
          h("span", { class: "count" }, count > 0 ? String(count) : "")
        );
      }),
      h(
        "button",
        { class: "nav-item mt-4", attrs: { type: "button" }, on: { click: () => shared.openContacts() } },
        icon("contacts", "text-secondary"),
        ctx.t("sms.contacts"),
        h("span", { class: "count" }, shared.contacts.length > 0 ? String(shared.contacts.length) : "")
      ),
      forwardingButton(ctx, "nav"),
      h(
        "button",
        { class: "nav-item", attrs: { type: "button" }, data: { smsTrash: "nav" }, on: { click: () => openTrash(ctx, shared) } },
        icon("trash", "text-base-content/50"),
        ctx.t("sms.trash"),
        h("span", { class: "count" }, trashTotal > 0 ? String(trashTotal) : "")
      ),
      h("div", { class: "flex-1" }),
      h(
        "div",
        { class: "rounded-xl border border-base-content/[0.07] bg-base-100/60 p-3 text-xs space-y-2" },
        h("div", { class: "flex justify-between muted" }, h("span", null, ctx.t("sms.storage")), h("span", { class: "num" }, counters ? (counters.localMax > 0 ? `${used} / ${counters.localMax}` : String(used)) : DASH)),
        h("div", { class: `fs-meter ${pct >= 90 ? "text-error" : pct >= 75 ? "text-warning" : "text-primary"}` }, h("span", { style: `width:${pct.toFixed(1)}%` })),
        h("div", { class: "faint flex items-center gap-1.5" }, icon("lock"), ctx.t("sms.mirror", { count: status?.mirror.messagesTotal ?? 0 })),
        status?.syncPending ? h("div", { class: "text-warning flex items-center gap-1.5" }, icon("history"), ctx.t("sms.pending_sync")) : null,
        status?.storageFull ? h("div", { class: "text-error flex items-center gap-1.5" }, icon("alert"), ctx.t("sms.storage_full")) : null
      ),
      syncBtn
    );
    mount(
      mobileFilters,
      ...FILTERS.map((f) =>
        h("button", { class: filter === f.id ? "is-active flex-1 justify-center" : "flex-1 justify-center", attrs: { type: "button", "aria-pressed": String(filter === f.id) }, on: { click: () => setFilter(f.id) } }, ctx.t(f.key))
      ),
      h("button", { class: "flex-1 justify-center", attrs: { type: "button" }, on: { click: () => shared.openContacts() } }, ctx.t("sms.contacts"))
    );
  };

  const fullSync = async (): Promise<void> => {
    syncing = true;
    renderSidebar();
    try {
      const res = await ctx.api.smsSync("full");
      ctx.store.update({ sms: res.status }, ["sms"]);
      if (res.summary) ctx.toast(ctx.t("toast.sync_done", { added: res.summary.added, updated: res.summary.updated, removed: res.summary.removed }), "success");
      else ctx.toast(ctx.t("toast.sync_yielded"), "warning");
      await reload();
    } catch (err) {
      ctx.toast(ctx.describeError(err), "error");
    } finally {
      syncing = false;
      renderSidebar();
    }
  };

  const setFilter = (next: ThreadFilter): void => {
    filter = next;
    renderListHeader();
    renderSidebar();
    void loadThreads().catch((err: unknown) => ctx.toast(ctx.describeError(err), "error"));
  };

  // ── Thread list ────────────────────────────────────────────────────────────
  const renderListHeader = (): void => {
    const meta = FILTERS.find((f) => f.id === filter) ?? FILTERS[0];
    if (!meta) return;
    listTitle.textContent = ctx.t(meta.key);
    mount(listTitleIcon, icon(meta.icon, `${meta.cls} anim-pop-in`));
    searchInput.placeholder = ctx.t("sms.search");
    searchInput.setAttribute("aria-label", ctx.t("sms.search"));
    mount(privacySlot, revealButton(ctx, SMS_SCOPE));
    fab.title = ctx.t("sms.new");
    fab.setAttribute("aria-label", ctx.t("sms.new"));
    // Whatever the conversation pane shows: a router that cannot send, or SMS writes turned off, gets no button
    show(fab, canSend());
  };

  const renderThreadList = (): void => {
    if (threads === null) {
      listCount.textContent = "";
      mount(threadList, loadingState(ctx.t("sms.loading")));
      return;
    }
    listCount.textContent = threads.length > 0 ? String(threads.length) : "";
    const meta = FILTERS.find((f) => f.id === filter) ?? FILTERS[0];
    if (threads.length === 0 || !meta) {
      mount(threadList, emptyState(meta?.icon ?? "inbox", ctx.t(search ? "sms.no_match" : (meta?.empty ?? "sms.all_empty")), filter === "all" && !search ? ctx.t("sms.all_empty_hint") : undefined));
      return;
    }
    const firstRender = seenLatest.size === 0;
    const nodes: HTMLElement[] = [];
    let lastGroup = "";
    // Each day group is a heading and a list; a thread is one item: its row is one button, and its code chip
    // a sibling button beside it, so nothing interactive sits inside another control
    let groupList: HTMLElement | null = null;
    const pushThread = (t: SmsThreadSummary, row: HTMLElement): void => {
      // The preview line is what the row's aria-describedby points at
      row.querySelector("p")?.setAttribute("id", row.getAttribute("aria-describedby") ?? "");
      groupList?.append(h("li", { class: "thread-item", data: { threadKey: t.threadKey } }, row, t.latestOtp ? otpChip(ctx, t.latestOtp, false) : null));
    };
    threads.forEach((t, i) => {
      const group = threadGroup(t.latestMessage.date);
      if (group !== lastGroup) {
        groupList = h("ul", { class: "thread-group", attrs: { role: "list" } });
        nodes.push(h("h3", { class: "section-head" }, ctx.t(GROUP_KEYS[group])), groupList);
        lastGroup = group;
      }
      const prev = seenLatest.get(t.threadKey);
      seenLatest.set(t.threadKey, t.latestMessage.uid);
      const fresh = !firstRender && prev !== t.latestMessage.uid;
      const unread = t.unreadCount > 0;
      const title = senderTitle(ctx, t.sender, t.contact, t.phone);
      const preview = (t.matchedPreview ?? t.latestMessage.content).replace(/\s+/g, " ");
      const when = formatShortTime(t.latestMessage.date, ctx.tr.locale);
      pushThread(
        t,
        h(
          "button",
          {
            class: `thread-row ${t.threadKey === selectedKey ? "is-active" : ""} ${fresh ? "anim-flash" : ""} ${t.latestOtp ? "has-code" : ""}`,
            attrs: {
              type: "button",
              ...(t.threadKey === selectedKey ? { "aria-current": "true" } : {}),
              // A short name (who, unread, when); the preview is its description, so the name doesn't read two lines of text
              "aria-label": unread ? ctx.t("sms.row_label_unread", { who: title, n: t.unreadCount, time: when }) : ctx.t("sms.row_label", { who: title, time: when }),
              "aria-describedby": `thread-preview-${i}`,
            },
            style: `--i:${i}`,
          },
          avatar(t.contact?.name ?? t.displayName, { brand: isBrandSender(t.sender), known: Boolean(t.contact), size: "size-10 text-sm" }),
          h(
            "div",
            { class: "min-w-0 flex-1" },
            h(
              "div",
              { class: "flex items-center gap-2" },
              h("span", { class: `truncate text-[0.9375rem] ${unread ? "font-bold" : "font-semibold"}` }, title),
              h("span", { class: `ml-auto shrink-0 text-xs num ${unread ? "text-primary font-medium" : "faint"}` }, formatShortTime(t.latestMessage.date, ctx.tr.locale))
            ),
            h(
              "div",
              { class: "mt-0.5 flex items-start gap-2" },
              h(
                "p",
                { class: `flex-1 text-[0.8125rem] leading-snug line-clamp-2 ${unread ? "text-base-content/80" : "text-base-content/50"}` },
                t.latestMessage.direction === "out" ? h("span", { class: "faint" }, ctx.t("chat.me")) : null,
                // Plain text: a link here would sit inside the row's button
                ...messageBody(ctx, preview, t.latestMessage.verificationCode).map((n) => (n instanceof HTMLAnchorElement ? document.createTextNode(n.textContent ?? "") : n))
              ),
              unread
                ? t.unreadCount > 1
                  ? h("span", { class: "badge badge-primary badge-sm rounded-full font-semibold num mt-0.5" }, String(t.unreadCount))
                  : h("span", { class: "unread-dot mt-1.5" })
                : null
            )
          )
        )
      );
    });
    mount(threadList, ...nodes);
  };

  threadList.addEventListener("click", (event) => {
    const el = event.target instanceof Element ? event.target : null;
    const chip = el?.closest<HTMLElement>("[data-copy-otp]");
    if (chip) {
      event.stopPropagation();
      void copyOtp(ctx, chip);
      return;
    }
    const key = el?.closest<HTMLElement>("[data-thread-key]")?.dataset["threadKey"];
    if (key) void openThread(key);
  });
  searchInput.addEventListener(
    "input",
    debounce(() => {
      search = searchInput.value;
      void loadThreads().catch((err: unknown) => ctx.toast(ctx.describeError(err), "error"));
    }, 180)
  );

  // ── Conversation ───────────────────────────────────────────────────────────
  const renderEmptyChat = (): void => {
    const newBtn = h("button", { class: "btn btn-primary btn-sm rounded-lg gap-1.5", attrs: { type: "button" } }, icon("plus"), ctx.t("sms.new"));
    newBtn.addEventListener("click", () => shared.openCompose());
    mount(
      chatEmpty,
      h("div", { class: "size-20 rounded-[1.75rem] bg-base-200 grid place-items-center faint" }, icon("message", "text-4xl")),
      h("div", { class: "space-y-1.5" }, h("h2", { class: "text-base font-semibold serif" }, ctx.t("chat.empty_title")), h("p", { class: "text-sm muted max-w-xs" }, ctx.t("chat.empty_desc"))),
      locked()
        ? h("p", { class: "text-xs muted max-w-xs flex items-center gap-1.5" }, icon("lock"), ctx.t("dev.sms_read_only"))
        : actions().send
          ? newBtn
          : h("p", { class: "text-xs muted max-w-xs flex items-center gap-1.5", data: { smsNoSend: "empty" } }, icon("info"), ctx.t("chat.no_send")),
      canSend() && ctx.prefs.singleKeyShortcuts ? h("p", { class: "text-xs faint hidden md:block" }, h("kbd", { class: "kbd kbd-xs" }, "N"), ` ${ctx.t("sms.new")} · `, h("kbd", { class: "kbd kbd-xs" }, "/"), ` ${ctx.t("sms.search")}`) : null,
      // An experimental write on a model nobody verified: say how it differs
      writeState(ctx.store.state.scheduler, "smsWrite") === "enabled"
        ? h("p", { class: "text-xs text-warning max-w-xs flex items-start gap-1.5" }, icon("alert", "mt-0.5 shrink-0"), ctx.t("dev.sms_experimental"))
        : null
    );
  };

  const markRead = (button: HTMLButtonElement, key: string): void => {
    button.disabled = true;
    ctx.api
      .smsRead({ threadKey: key })
      .then((res) => {
        ctx.toast(ctx.t("toast.marked_read", { count: res.count }), "success");
        return reload();
      })
      .catch((err: unknown) => ctx.toast(ctx.describeError(err), "error"))
      .finally(() => {
        button.disabled = false;
      });
  };

  const deleteMessage = async (message: EnrichedSmsMessage): Promise<void> => {
    const days = ctx.store.state.sms?.trashDays ?? 30;
    const where = days > 0 ? ctx.t("chat.delete_body", { days }) : ctx.t("chat.delete_body_final");
    const ok = await ctx.confirm({
      title: ctx.t("chat.delete_title"),
      body: message.isUnread ? [where, ctx.t("chat.delete_unread")] : [where],
      confirmLabel: ctx.t("chat.delete"),
      tone: "error",
    });
    if (!ok) return;
    try {
      const res = await ctx.api.smsDelete([message.uid]);
      ctx.toast(ctx.t(res.trashDays > 0 ? "toast.deleted_to_trash" : "toast.deleted"), "success");
      await reload();
    } catch (err) {
      ctx.toast(ctx.describeError(err), "error");
    }
  };

  /** A router that deletes a whole conversation at a time: every message of it, in one request. */
  const deleteThread = async (detail: SmsThreadDetail): Promise<void> => {
    const uids = threadDeleteUids(detail.messages);
    if (!uids) return;
    const days = ctx.store.state.sms?.trashDays ?? 30;
    const ok = await ctx.confirm({
      title: ctx.t("chat.delete_thread_title"),
      body: days > 0 ? [ctx.t("chat.delete_thread_body", { count: uids.length }), ctx.t("chat.delete_thread_kept", { days })] : [ctx.t("chat.delete_thread_body_final", { count: uids.length })],
      confirmLabel: ctx.t("chat.delete_thread"),
      tone: "error",
    });
    if (!ok) return;
    try {
      const res = await ctx.api.smsDelete(uids);
      ctx.toast(ctx.t(res.trashDays > 0 ? "toast.deleted_to_trash" : "toast.deleted"), "success");
      // The conversation is gone: close it, rather than stay on an empty one whose reply box still works
      if (selectedKey !== null && shownKey === selectedKey && thread?.threadKey === detail.threadKey) {
        selectedKey = null;
        shownKey = null;
        thread = null;
        view.dataset["mobileView"] = "list";
        renderConversation({ preserveScroll: false });
      }
      await reload();
    } catch (err) {
      ctx.toast(ctx.describeError(err), "error");
    }
  };

  const renderConversation = (opts: { preserveScroll: boolean }): void => {
    if (!thread) {
      show(chatEmpty, true);
      show(chatActive, false);
      // One on its way: say so, rather than "pick a conversation"
      if (selectedKey !== null) mount(chatEmpty, loadingState(ctx.t("chat.loading")));
      else renderEmptyChat();
      return;
    }
    const detail = thread;
    // The loader it showed while opening goes too, so nothing still says it is loading
    if (chatEmpty.querySelector("[data-loading]")) mount(chatEmpty);
    const isSwitch = renderedThreadKey !== detail.threadKey;
    if (isSwitch) {
      renderedThreadKey = detail.threadKey;
      renderedUids.clear();
      if (notice && notice.threadKey !== detail.threadKey) notice = null;
    }
    show(chatEmpty, false);
    show(chatActive, true);
    if (isSwitch) replay(chatActive, "anim-fade");

    // Header
    const s = detail.sender;
    const title = senderTitle(ctx, s, detail.contact, detail.phone);
    const country = s.countryCode ? `${countryName(ctx, s)} ${s.countryCode}` : countryName(ctx, s);
    const number = s.e164 ?? detail.phone;
    const sub = (detail.contact ? [shownNumber(ctx, number), country, detail.contact.note ?? ""] : [s.type === "alphanumeric" ? "" : country]).filter(Boolean);
    sub.push(detail.messages.length === 1 ? ctx.t("chat.records_one") : ctx.t("chat.records", { count: detail.messages.length }));
    const unreadCount = detail.messages.filter((m) => m.isUnread).length;
    const back = h("button", { class: "btn btn-ghost btn-sm btn-square -ml-2 md:hidden", attrs: { type: "button", "aria-label": ctx.t("chat.back") } }, icon("chevron-left", "text-xl"));
    back.addEventListener("click", () => {
      showList();
    });
    const markBtn = h("button", { class: "btn btn-ghost btn-sm rounded-lg gap-1.5 text-primary", attrs: { type: "button" } }, icon("check-check"), `${ctx.t("chat.mark_read")} · ${unreadCount}`);
    markBtn.addEventListener("click", () => markRead(markBtn, detail.threadKey));
    const editBtn = h("button", { class: "btn btn-ghost btn-sm btn-square rounded-lg", title: ctx.t("chat.edit_contact"), attrs: { type: "button", "aria-label": ctx.t("chat.edit_contact") } }, icon("pencil", "text-base"));
    // Only on a router that deletes a whole conversation at a time; one too long for a request says so instead
    const tooLong = threadDeleteUids(detail.messages) === null;
    const threadDeleteLabel = tooLong ? ctx.t("chat.delete_thread_too_long", { max: SMS_DELETE_MAX }) : ctx.t("chat.delete_thread");
    const threadDeleteBtn =
      actions().deleteThread && !locked()
        ? h("button", { class: "btn btn-ghost btn-sm btn-square rounded-lg hover:text-error", title: threadDeleteLabel, attrs: { type: "button", "aria-label": threadDeleteLabel }, data: { smsDeleteThread: "" } }, icon("trash", "text-base"))
        : null;
    if (threadDeleteBtn) {
      threadDeleteBtn.disabled = tooLong;
      threadDeleteBtn.addEventListener("click", () => void deleteThread(detail));
    }
    editBtn.addEventListener("click", () => shared.openContacts({ phone: s.e164 ?? detail.phone, name: detail.contact?.name ?? "", note: detail.contact?.note ?? "" }));
    mount(
      chatHeader,
      back,
      avatar(title, { brand: isBrandSender(s), known: Boolean(detail.contact), size: "size-10 text-sm", accent: true }),
      h("div", { class: "min-w-0 flex-1" }, h("h2", { class: "text-lg font-bold truncate leading-tight" }, title), h("p", { class: "text-xs muted truncate mt-0.5" }, sub.join(" · "))),
      h("div", { class: "flex items-center gap-1 shrink-0" }, unreadCount > 0 && !locked() ? markBtn : null, s.type === "alphanumeric" ? null : editBtn, threadDeleteBtn)
    );

    // Bubbles
    const prevScroll = messagesList.scrollTop;
    const nearBottom = messagesList.scrollHeight - messagesList.scrollTop - messagesList.clientHeight < 120;
    const nodes: HTMLElement[] = [];
    let lastDay = "";
    const msgs = detail.messages;
    const arrived: EnrichedSmsMessage[] = [];
    msgs.forEach((m, idx) => {
      const day = m.date.split(" ")[0] ?? "";
      if (day !== lastDay) {
        nodes.push(h("div", { class: "day-sep" }, formatDayLabel(day, ctx.tr.locale)));
        lastDay = day;
      }
      const prev = msgs[idx - 1];
      const next = msgs[idx + 1];
      const joins = (a: EnrichedSmsMessage | undefined, b: EnrichedSmsMessage): boolean =>
        a !== undefined && a.direction === b.direction && (a.date.split(" ")[0] ?? "") === (b.date.split(" ")[0] ?? "") && Math.abs(parseMsgTime(b.date) - parseMsgTime(a.date)) < GROUP_GAP_MS;
      const sameAsPrev = joins(prev, m);
      const sameAsNext = next !== undefined && joins(m, next);
      const out = m.direction === "out";
      const isNew = !isSwitch && !renderedUids.has(m.uid);
      renderedUids.add(m.uid);
      if (isNew && !out) arrived.push(m);
      const meta: Array<string | HTMLElement> = [m.date.split(" ")[1]?.slice(0, 5) ?? ""];
      if (m.isUnread) meta.push(h("span", { class: "text-primary font-medium" }, ctx.t("chat.unread")));
      if (m.pending) meta.push(h("span", { class: "text-warning font-medium" }, ctx.t("chat.pending")));
      if (m.localOnly) meta.push(h("span", { class: "faint", title: ctx.t("chat.local_only_hint") }, ctx.t("chat.local_only")));
      const showMeta = !sameAsNext || m.isUnread || Boolean(m.pending) || Boolean(m.localOnly) || Boolean(m.verificationCode);
      const del = h(
        "button",
        { class: "reveal-on-hover btn btn-ghost btn-xs btn-circle faint hover:text-error shrink-0", title: ctx.t("chat.delete"), attrs: { type: "button", "aria-label": ctx.t("chat.delete") } },
        icon("trash", "text-sm")
      );
      del.addEventListener("click", () => void deleteMessage(m));
      if (locked() || !actions().deleteMessage) del.classList.add("hidden");
      nodes.push(
        h(
          "div",
          { class: `group flex flex-col ${out ? "items-end" : "items-start"} ${sameAsPrev ? "mt-0.5" : "mt-3"} ${isNew ? "anim-pop-in" : ""}` },
          // Who wrote it and when, for a screen reader: the bubble's side and colour say it only to the eye
          h("span", { class: "sr-only" }, ctx.t("chat.said_by", { who: out ? ctx.t("chat.me_name") : title, time: m.date })),
          h(
            "div",
            { class: `flex items-center gap-1.5 max-w-[85%] sm:max-w-[72%] ${out ? "flex-row-reverse" : ""}` },
            h(
              "div",
              { class: `bubble ${out ? "bubble-out" : "bubble-in"} ${m.pending ? "is-pending" : ""} ${sameAsPrev ? "join-top" : ""} ${sameAsNext ? "join-bottom" : ""}`, title: m.date },
              ...messageBody(ctx, m.content, m.verificationCode)
            ),
            m.pending ? null : del
          ),
          m.verificationCode ? h("div", { class: "mt-1.5" }, otpChip(ctx, m.verificationCode, true)) : null,
          showMeta ? h("div", { class: "mt-1 px-1.5 flex items-center gap-1.5 text-[0.6875rem] faint" }, ...meta.flatMap((part, i) => (i === 0 ? [part] : [h("span", null, "·"), part]))) : null
        )
      );
    });
    mount(messagesList, h("div", { class: "mx-auto max-w-3xl px-5 md:px-8 pt-2 pb-6" }, ...nodes));
    const latest = arrived.at(-1);
    if (latest) arrivals.textContent = ctx.t("chat.new_from", { who: title, text: latest.content });
    else if (isSwitch) arrivals.textContent = "";
    if (isSwitch || !opts.preserveScroll) {
      messagesList.scrollTop = messagesList.scrollHeight;
    } else if (nearBottom) {
      // A new message glides into view, unless the reader asked for less motion (B21)
      messagesList.scrollTo({ top: messagesList.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    } else {
      messagesList.scrollTop = prevScroll;
    }

    // Composer / notices
    renderNotice();
    const dialable = detail.dialable && detail.replyPhone !== null;
    show(replyForm, dialable && canSend());
    show(nonDialable, !dialable || !canSend());
    if (locked()) mount(nonDialable, icon("lock"), ctx.t("dev.sms_read_only"));
    else if (!actions().send) mount(nonDialable, icon("info"), ctx.t("chat.no_send"));
    else mount(nonDialable, icon("info"), ctx.t("chat.non_dialable"));
    replyHint.textContent = detail.replyPhone ? ctx.t("chat.reply_to", { phone: shownNumber(ctx, detail.replyPhone) }) : "";
    replyArea.placeholder = ctx.t("chat.reply_placeholder");
    // A placeholder goes once typing starts, and some readers and voice control ignore it: a name of its own
    replyArea.setAttribute("aria-label", replyArea.placeholder);
    replySend.title = ctx.t("chat.send");
    replySend.setAttribute("aria-label", replySend.title);
    syncComposer();
  };

  messagesList.addEventListener("click", (event) => {
    const chip = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-copy-otp]") : null;
    if (chip) void copyOtp(ctx, chip);
  });

  const renderNotice = (): void => {
    if (!notice || notice.threadKey !== thread?.threadKey) {
      mount(noticeSlot);
      return;
    }
    const dismiss = h("button", { class: "btn btn-ghost btn-xs btn-circle ml-auto shrink-0", attrs: { type: "button", "aria-label": ctx.t("common.close") } }, icon("x"));
    dismiss.addEventListener("click", () => {
      notice = null;
      renderNotice();
    });
    mount(
      noticeSlot,
      h(
        "div",
        { class: "fs-notice mx-auto max-w-3xl anim-pop-in", data: { tone: notice.tone }, attrs: { role: "alert" } },
        icon(notice.tone === "pending" ? "history" : "alert", `${notice.tone === "pending" ? "text-warning" : "text-error"} mt-0.5 text-base`),
        h("div", { class: "min-w-0" }, h("div", { class: "font-semibold" }, notice.title), h("div", { class: "muted text-xs mt-0.5" }, notice.body)),
        dismiss
      )
    );
  };

  /** A reply on its way: another press, a key repeat or typing must not post it again. */
  let replying = false;
  const syncComposer = (): void => {
    replyArea.style.height = "auto";
    replyArea.style.height = `${Math.min(replyArea.scrollHeight, 160)}px`;
    const text = replyArea.value;
    const mode = detectSmsTextMode(text);
    replyMode.textContent = text ? billingLine(ctx, mode) : "";
    replyMode.classList.toggle("text-error", mode.segments > MAX_SMS_SEGMENTS);
    replySend.disabled = replying || !text.trim() || mode.segments > MAX_SMS_SEGMENTS;
  };
  replyArea.addEventListener("input", syncComposer);
  replyArea.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) replyForm.requestSubmit();
    }
  });

  replyForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const detail = thread;
    const phone = detail?.replyPhone;
    const content = replyArea.value.trim();
    // requestSubmit() does not look at the disabled button, so the flag is what keeps it to one send
    if (replying || !detail || !phone || !content) return;
    replying = true;
    replySend.disabled = true;
    // Typing on while it sends would be cleared with the sent text, so the box waits for the outcome
    replyArea.readOnly = true;
    const sent = replyArea.value;
    const spinner = h("span", { class: "loading loading-spinner loading-xs" });
    replySend.replaceChildren(spinner);
    notice = null;
    renderNotice();
    void sendAndReport(ctx, { phone, content, countryCode: shared.defaultCountryCode })
      .then((report) => {
        if (report.submitted && replyArea.value === sent) replyArea.value = "";
        notice = report.notice ? { ...report.notice, threadKey: detail.threadKey } : null;
        renderNotice();
        return reload();
      })
      .finally(() => {
        replying = false;
        replyArea.readOnly = false;
        replySend.replaceChildren(icon("arrow-up", "text-base"));
        syncComposer();
      });
  });

  // On a phone an open conversation is a step of its own in the browser history, so the system Back (the
  // Android key, the iOS edge swipe) returns to the list instead of leaving the console. Whatever opens or
  // closes the conversation sets data-mobile-view; this follows it.
  const phone = window.matchMedia("(max-width: 767.98px)");
  const inHistory = (): boolean => (history.state as { smsChat?: unknown } | null)?.smsChat === true;
  new MutationObserver(() => {
    const chat = view.dataset["mobileView"] === "chat";
    if (chat && !inHistory() && phone.matches) history.pushState({ smsChat: true }, "", location.href);
    else if (!chat && inHistory()) history.back();
  }).observe(view, { attributes: true, attributeFilter: ["data-mobile-view"] });
  window.addEventListener("popstate", () => {
    if (view.dataset["mobileView"] === "chat" && !inHistory()) view.dataset["mobileView"] = "list";
  });

  const renderDisabled = (): void => {
    mount(listPane, emptyState("message", ctx.t("sms.disabled_title"), ctx.t("sms.disabled_body")));
    mount(chatPane);
    mount(sidebar);
  };

  /** A model without SMS (or without a listing FengSui reads): nothing to show here. */
  const renderUnavailable = (code: string | null): void => {
    mount(listPane, unavailableState(ctx.t, "message", code));
    mount(chatPane);
    mount(sidebar);
  };

  // ── Wiring ─────────────────────────────────────────────────────────────────
  const renderAll = (): void => {
    renderListHeader();
    renderSidebar();
    renderThreadList();
    renderConversation({ preserveScroll: true });
  };

  document.addEventListener(VIEW_EVENT, (event) => {
    visible = (event as CustomEvent<ViewName>).detail === "sms";
    if (visible && dirty) {
      void loadReference();
      void reload();
    }
  });
  ctx.store.subscribe("smsMessages", () => {
    if (visible) void reload();
    else dirty = true;
  });
  // What the router's interface can do arrives with the first listing: redraw what offers a write then
  let actionsKey = smsActionsKey(ctx.store.state.sms?.abilities);
  ctx.store.subscribe("sms", () => {
    if (!ctx.store.state.smsEnabled) return renderDisabled();
    const next = smsActionsKey(ctx.store.state.sms?.abilities);
    if (next === actionsKey) return renderSidebar();
    actionsKey = next;
    renderAll();
  });
  // Whether SMS writes are open on this router, and its SMS section, redrawn only when they change (the status polls every 10 s)
  let deviceKey = "";
  ctx.store.subscribe("scheduler", () => {
    const missing = unavailableSection(ctx.store.state.scheduler, "sms");
    const next = `${locked()}|${missing ? (missing.code ?? "-") : ""}`;
    if (next === deviceKey) return;
    const wasMissing = deviceKey.split("|")[1] !== "" && deviceKey !== "";
    deviceKey = next;
    if (missing) return renderUnavailable(missing.code);
    if (wasMissing) mountPanes();
    renderAll();
  });
  ctx.store.subscribe("contacts", () => {
    void ctx.api.smsContacts().then((res) => {
      shared.contacts = res.contacts;
      renderSidebar();
    }, () => undefined);
  });
  ctx.privacy.onChange(() => {
    renderListHeader();
    renderThreadList();
    renderConversation({ preserveScroll: true });
  });
  ctx.tr.onChange(renderAll);
  document.addEventListener("keydown", (event) => {
    if (!visible || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, select, [contenteditable='true']") || document.querySelector("dialog[open]")) return;
    // N and / only while one-key shortcuts are on (FengSui settings → Appearance; WCAG 2.1.4)
    const shortcuts = ctx.prefs.singleKeyShortcuts;
    if ((event.key === "n" || event.key === "N") && shortcuts && canSend()) {
      event.preventDefault();
      shared.openCompose();
    } else if (event.key === "/" && shortcuts) {
      event.preventDefault();
      view.dataset["mobileView"] = "list";
      searchInput.focus();
    } else if (event.key === "Escape" && view.dataset["mobileView"] === "chat") {
      showList();
    }
  });
  renderAll();
  // Loaded by the switch to this view, which could only focus the empty view: hand it to the heading (A16)
  if (document.activeElement === view) {
    listTitle.tabIndex = -1;
    listTitle.focus({ preventScroll: true });
  }
  if (visible) {
    void loadReference();
    void reload();
  }
}
