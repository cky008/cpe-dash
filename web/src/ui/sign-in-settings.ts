import type { LinkedIdentitySummary, SignInSettingsResponse } from "../../../src/api-contract.ts";
import { ApiError } from "../core/api.ts";
import { formatAgo } from "../core/format.ts";
import type { MessageParams } from "../core/i18n.ts";
import { signInProblemKeys } from "../core/sign-in-view.ts";
import type { SettingsTextKey } from "../i18n/settings.ts";
import type { AppContext } from "./context.ts";
import { type Child, h, icon, mount } from "./dom.ts";

/**
 * FengSui settings → Sign-in: every way to sign in is one row that says what it is right now (the password, GitHub,
 * another sign-in service, Cloudflare Access, open access); its settings and the accounts linked through it
 * are inside, opened on demand. It reads `/api/console/sign-in` and redraws itself after each change; the
 * daemon decides what is allowed (it never leaves the owner without a sign-in), this only says so in advance
 * where it can.
 */

export interface SignInPanelTools {
  t: (key: SettingsTextKey, params?: MessageParams) => string;
  notice: (text: string, tone?: "info" | "pending" | "danger") => HTMLElement;
  input: (type: "text" | "password", value: string, autocomplete: string, placeholder?: string) => HTMLInputElement;
  field: (label: string, control: HTMLElement) => HTMLElement;
  button: (label: string, cls: string, onClick: () => void, iconName?: string) => HTMLButtonElement;
  copyButton: (text: string) => HTMLButtonElement;
  spinner: () => HTMLElement;
}

/** The console password's own part: its form, and what its row says of it. */
export interface PasswordPart {
  form: HTMLElement;
  /** It is still the one from `.env`: said on the row, where it is seen without opening it. */
  fromEnv: boolean;
  changed: string;
}

type RowName = "password" | "github" | "oidc" | "access" | "open";
/** What a row's badge says at a glance: it works, it needs a step, it is off or not set up. */
type RowTone = "on" | "todo" | "off";

const ROW_ICONS: Readonly<Record<RowName, string>> = { password: "key", github: "github", oidc: "user", access: "shield", open: "unlock" };

const TAILSCALE = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];
const LAN = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7", "fe80::/10"];

export function signInPanel(ctx: AppContext, tools: SignInPanelTools, password: PasswordPart, openRows: Set<string>): HTMLElement {
  const { t, notice, input, field, button, copyButton, spinner } = tools;
  const host = h("section", { class: "space-y-4", data: { role: "sign-in" } });
  let state: SignInSettingsResponse | null = null;
  let busy = false;
  /** The daemon has no such settings (an older one): the password is all there is. */
  let unavailable = false;
  /**
   * What the owner typed and has not saved yet: kept across redraws, and let go of only once it is saved (a
   * setup that was refused stays as typed, with what to correct said next to it).
   */
  const draft = {
    clientId: "",
    clientSecret: "",
    editGithub: false,
    /** The by-hand GitHub form is open (it is folded away by default: one click does the same). */
    manualGithub: false,
    password: "",
    networks: null as string | null,
    oidc: null as { name: string; issuer: string; clientId: string; clientSecret: string } | null,
    /** Why the form's last save was refused, and the issuer the service's own document names when the daemon could read it. */
    error: null as { form: "github" | "oidc"; text: string; issuer: string | null } | null,
  };
  const mark = <T extends HTMLElement>(el: T, name: string): T => {
    el.dataset["signin"] = name;
    return el;
  };

  const small = (text: string, cls = "muted"): HTMLElement => h("p", { class: `text-xs leading-relaxed ${cls}` }, text);

  /** One way to sign in: its name, a line on it and its state, with what there is to set inside. */
  const row = (name: RowName, title: string, about: string, badge: { tone: RowTone; text: string }, ...body: Child[]): HTMLElement => {
    const el = mark(
      h(
        "details",
        { class: "fs-row" },
        h(
          "summary",
          { data: { focusKey: `signin-${name}` } },
          icon("chevron-left", "fs-row-chevron"),
          icon(ROW_ICONS[name], "fs-row-icon"),
          h("span", { class: "min-w-0 flex-1" }, h("span", { class: "block text-sm font-medium" }, title), h("span", { class: "block text-xs muted break-words" }, about)),
          h("span", { class: "fs-row-state", data: { tone: badge.tone } }, badge.text)
        ),
        h("div", { class: "fs-row-body" }, ...body)
      ),
      `row-${name}`
    );
    // A row with a refused save stays open on what to correct
    el.open = openRows.has(name) || draft.error?.form === name;
    el.addEventListener("toggle", () => (el.open ? openRows.add(name) : openRows.delete(name)));
    return el;
  };
  const accounts = (provider: LinkedIdentitySummary["provider"]): LinkedIdentitySummary[] => state?.identities.filter((identity) => identity.provider === provider) ?? [];
  const accountList = (list: ReadonlyArray<LinkedIdentitySummary>): HTMLElement | null => (list.length > 0 ? h("ul", { class: "space-y-1.5" }, ...list.map(identityRow)) : null);
  /** Who signs in through it, on its row: the names, and whether this session is one of them. */
  const names = (list: ReadonlyArray<LinkedIdentitySummary>): string => list.map((identity) => (identity.current ? `${identity.label} · ${t("signin_current")}` : identity.label)).join(", ");
  const linkedBadge = (list: ReadonlyArray<LinkedIdentitySummary>): { tone: RowTone; text: string } =>
    list.some((identity) => identity.usable) ? { tone: "on", text: t("signin_state_linked", { n: String(list.length) }) } : { tone: "todo", text: t("signin_state_unlinked") };

  /** Why a change was refused: in the owner's language where the daemon named the problem, else its own sentence. */
  const reasonOf = (err: unknown): string => {
    const envelope = err instanceof ApiError ? err.envelope : null;
    if (envelope?.errorCode === "WRONG_PASSWORD") return t("signin_need_password");
    const signIn = envelope?.signIn;
    const named = signIn ? signInProblemKeys(signIn).map((key) => t(key, { endpoint: signIn.endpoint ?? "", issuer: signIn.issuer ?? "" })) : [];
    if (named.length > 0) return named.join("");
    // The daemon's own sentence says exactly why (what would lock the owner out, what Access refused)
    const own = envelope && ["WOULD_LOCK_OUT", "SIGN_IN_PROVIDER_FAILED", "SIGN_IN_METHOD_OFF", "VALIDATION_ERROR", "UNAUTHORIZED"].includes(envelope.errorCode);
    return own ? `${t("signin_refused")}${envelope.message}` : ctx.describeError(err);
  };
  const fail = (err: unknown): void => ctx.toast(reasonOf(err), "error");
  /** An open-access session changes these settings only with the console password. */
  const needsPassword = (): boolean => state !== null && state.sessionVia === "open" && state.password.set;
  const withPassword = (body: object): object => (needsPassword() ? { ...body, password: draft.password } : body);

  /**
   * Make a change; resolves to whether it was saved. A `form`'s refusal is said next to the form, which keeps
   * what was typed; any other refusal is a passing notice.
   */
  const change = async (what: Parameters<AppContext["api"]["signInChange"]>[0], body: object, done: SettingsTextKey, form?: "github" | "oidc"): Promise<boolean> => {
    if (busy) return false;
    busy = true;
    draft.error = null;
    render();
    try {
      state = await ctx.api.signInChange(what, withPassword(body));
      ctx.toast(t(done), "success");
      return true;
    } catch (err) {
      if (form) draft.error = { form, text: reasonOf(err), issuer: (err instanceof ApiError ? err.envelope?.signIn?.issuer : undefined) ?? null };
      else fail(err);
      return false;
    } finally {
      busy = false;
      render();
    }
  };
  /** What a form's last save was refused for, under the form. */
  const formError = (form: "github" | "oidc", useIssuer?: (issuer: string) => void): HTMLElement | null => {
    const error = draft.error;
    if (error?.form !== form) return null;
    const issuer = error.issuer;
    return h(
      "div",
      { class: "space-y-1.5", data: { signin: `${form}-error` } },
      notice(error.text, "danger"),
      issuer !== null && useIssuer ? button(t("signin_problem_use_issuer"), "btn-ghost btn-xs", () => useIssuer(issuer)) : null
    );
  };

  /** Follow a round trip to a provider. The demo has none to go to (an empty address): its account is simply there. */
  const toProvider = (begin: Promise<{ url: string }>): void => {
    if (busy) return;
    busy = true;
    render();
    void begin
      .then(async (begun) => {
        if (begun.url) return window.location.assign(begun.url);
        state = await ctx.api.signInSettings();
        ctx.toast(t("signin_linked"), "success");
      })
      .catch(fail)
      .finally(() => {
        busy = false;
        render();
      });
  };

  const identityRow = (identity: LinkedIdentitySummary): HTMLElement => {
    const now = ctx.now();
    const used = identity.lastUsedAtIso ? t("last_used", { when: formatAgo(Date.parse(identity.lastUsedAtIso), now, ctx.tr.locale) }) : t("never_used");
    const remove = button(t("signin_remove"), "btn-ghost btn-xs text-error", () => {
      void ctx
        .confirm({
          title: t("signin_remove_title", { name: identity.label }),
          body: [t(identity.current ? "signin_remove_body_current" : "signin_remove_body")],
          confirmLabel: t("signin_remove"),
          tone: "warning",
        })
        .then((ok) => {
          if (ok) void change("identities/remove", { id: identity.id }, "signin_removed");
        });
    });
    remove.disabled = busy;
    return h(
      "li",
      { class: "flex items-center gap-2 rounded-lg bg-base-200/40 px-2.5 py-1.5", data: { identity: identity.id } },
      icon(identity.usable ? "key" : "alert", identity.usable ? "text-base-content/50" : "text-warning"),
      h(
        "div",
        { class: "min-w-0 flex-1" },
        h(
          "div",
          { class: "text-sm truncate" },
          identity.label,
          identity.current ? h("span", { class: "badge badge-xs badge-primary ml-1.5 align-middle" }, t("signin_current")) : null
        ),
        h("div", { class: "text-[0.6875rem] faint" }, identity.usable ? used : t("signin_not_usable"))
      ),
      remove
    );
  };

  /** Not set up: said so, unless accounts of an earlier setup are still listed. */
  const none = (list: ReadonlyArray<LinkedIdentitySummary>): { tone: RowTone; text: string } => (list.length > 0 ? { tone: "todo", text: t("signin_state_unusable") } : { tone: "off", text: t("signin_state_none") });

  const githubRow = (s: SignInSettingsResponse): HTMLElement => {
    const list = accounts("github");
    if (s.github.clientId !== null && !draft.editGithub) {
      const link = button(t(list.length > 0 ? "signin_link_another" : "signin_github_link"), list.length > 0 ? "" : "btn-primary", () => toProvider(ctx.api.signInLinkGithub(withPassword({}))));
      link.disabled = busy;
      const edit = button(t("signin_edit"), "btn-ghost", () => {
        draft.editGithub = true;
        draft.clientId = s.github.clientId ?? "";
        render();
      });
      const remove = button(t("signin_setup_remove"), "btn-ghost text-error", () => void change("github", { remove: true }, "signin_saved"));
      remove.disabled = busy;
      return row(
        "github",
        "GitHub",
        list.length > 0 ? names(list) : t("signin_about_unlinked"),
        linkedBadge(list),
        accountList(list),
        h("div", { class: "flex flex-wrap gap-2" }, link, edit, remove),
        small(t("signin_github_ready", { id: s.github.clientId }), "faint")
      );
    }
    const clientId = mark(input("text", draft.clientId, "off", "Ov23li…"), "github-client-id");
    const clientSecret = mark(input("password", draft.clientSecret, "off"), "github-client-secret");
    clientId.addEventListener("input", () => (draft.clientId = clientId.value));
    clientSecret.addEventListener("input", () => (draft.clientSecret = clientSecret.value));
    const save = mark(
      button(t("signin_save"), "btn-primary", () => {
        void change("github", { clientId: clientId.value, clientSecret: clientSecret.value }, "signin_saved", "github").then((saved) => {
          // Only a setup that was saved lets go of what was typed
          if (!saved) return;
          Object.assign(draft, { editGithub: false, manualGithub: false, clientId: "", clientSecret: "" });
          render();
        });
      }),
      "github-save"
    );
    save.disabled = busy;
    const register = h("a", { class: "btn btn-xs rounded-lg btn-ghost", attrs: { href: s.github.registerUrl, target: "_blank", rel: "noopener noreferrer" } }, t("signin_github_open"));
    const manual = [
      small(t("signin_github_manual_note")),
      h("div", { class: "flex items-center gap-2" }, h("code", { class: "font-mono text-[0.6875rem] break-all select-all" }, s.github.callbackUrl), copyButton(s.github.callbackUrl), register),
      field("Client ID", clientId),
      field("Client secret", clientSecret),
      formError("github"),
      h("div", { class: "flex gap-2" }, save, draft.editGithub ? button(t("signin_cancel"), "btn-ghost", () => ((draft.editGithub = false), (draft.error = null), render())) : null),
    ];
    // Editing an existing setup is the by-hand form itself
    if (draft.editGithub) return row("github", "GitHub", names(list) || t("signin_about_github"), linkedBadge(list), ...manual);
    const auto = mark(button(t("signin_github_auto"), "btn-primary", () => toProvider(ctx.api.signInCreateGithub(withPassword({})))), "github-auto");
    auto.disabled = busy;
    // Nothing set up yet: the one click, and the by-hand form folded away under it
    const byHand = mark(h("details", { class: "fs-fold" }, h("summary", { class: "text-xs muted" }, t("signin_github_manual")), h("div", { class: "space-y-2.5 pt-2" }, ...manual)), "github-manual");
    byHand.open = draft.manualGithub || draft.error?.form === "github";
    byHand.addEventListener("toggle", () => (draft.manualGithub = byHand.open));
    return row("github", "GitHub", names(list) || t("signin_about_github"), none(list), accountList(list), small(t("signin_github_auto_note")), auto, byHand);
  };

  const oidcRow = (s: SignInSettingsResponse): HTMLElement => {
    const list = accounts("oidc");
    const { name, issuer, clientId, callbackUrl } = s.oidc;
    if (name !== null && draft.oidc === null) {
      const link = button(t(list.length > 0 ? "signin_link_another" : "signin_oidc_link", { name }), list.length > 0 ? "" : "btn-primary", () => toProvider(ctx.api.signInLinkOidc(withPassword({}))));
      const edit = button(t("signin_edit"), "btn-ghost", () => {
        draft.oidc = { name, issuer: issuer ?? "", clientId: clientId ?? "", clientSecret: "" };
        render();
      });
      const remove = button(t("signin_setup_remove"), "btn-ghost text-error", () => void change("oidc", { remove: true }, "signin_saved"));
      for (const control of [link, remove]) control.disabled = busy;
      return row(
        "oidc",
        t("signin_oidc_named", { name }),
        list.length > 0 ? names(list) : t("signin_about_unlinked"),
        linkedBadge(list),
        accountList(list),
        h("div", { class: "flex flex-wrap gap-2" }, link, edit, remove),
        small(t("signin_oidc_ready", { issuer: issuer ?? "" }), "faint break-all")
      );
    }
    const typed = (draft.oidc ??= { name: "", issuer: "", clientId: "", clientSecret: "" });
    const box = (key: keyof typeof typed, type: "text" | "password", placeholder = ""): HTMLInputElement => {
      const el = mark(input(type, typed[key], "off", placeholder), `oidc-${key}`);
      el.addEventListener("input", () => (typed[key] = el.value));
      return el;
    };
    const save = mark(
      button(t("signin_oidc_save_link"), "btn-primary", () => {
        void change("oidc", { ...typed }, "signin_saved", "oidc").then((saved) => {
          // Only a setup that was saved lets go of what was typed
          if (!saved) return;
          draft.oidc = null;
          render();
          // Saved: straight on to the service to sign in, which links the account (as the one click for GitHub does)
          toProvider(ctx.api.signInLinkOidc(withPassword({})));
        });
      }),
      "oidc-save"
    );
    save.disabled = busy;
    return row(
      "oidc",
      name !== null ? t("signin_oidc_named", { name }) : t("signin_oidc"),
      names(list) || t("signin_about_oidc"),
      name !== null ? linkedBadge(list) : none(list),
      accountList(list),
      h(
        "ol",
        { class: "list-decimal pl-5 space-y-1.5 text-xs leading-relaxed" },
        h("li", null, t("signin_oidc_step1"), h("div", { class: "mt-1 flex items-center gap-2" }, h("code", { class: "font-mono text-[0.6875rem] break-all select-all" }, callbackUrl), copyButton(callbackUrl))),
        h("li", null, t("signin_oidc_step2")),
        h("li", null, `${t("signin_oidc_step3")} ${t("signin_oidc_mismatch")}`)
      ),
      field(t("signin_oidc_name"), box("name", "text", "Authentik")),
      field(t("signin_oidc_issuer"), box("issuer", "text", "https://accounts.google.com")),
      field("Client ID", box("clientId", "text")),
      field("Client secret", box("clientSecret", "password")),
      formError("oidc", (issuer) => {
        typed.issuer = issuer;
        draft.error = null;
        render();
      }),
      h("div", { class: "flex gap-2" }, save, name !== null ? button(t("signin_cancel"), "btn-ghost", () => ((draft.oidc = null), (draft.error = null), render())) : null)
    );
  };

  const accessRow = (s: SignInSettingsResponse): HTMLElement => {
    const list = accounts("cloudflare-access");
    const { detected, teamDomain, audience } = s.access;
    const who = detected?.email ?? "?";
    if (teamDomain === null) {
      const enable = detected
        ? button(t("signin_access_enable", { who }), "btn-primary", () => void change("access", { teamDomain: detected.teamDomain, audience: detected.audience, link: true }, "signin_saved"))
        : null;
      if (enable) enable.disabled = busy;
      return row(
        "access",
        "Cloudflare Access",
        names(list) || t("signin_about_access"),
        detected ? { tone: "todo", text: t("signin_state_ready") } : none(list),
        accountList(list),
        detected ? notice(t("signin_access_detected", { team: detected.teamDomain, who })) : small(t("signin_access_guide")),
        enable
      );
    }
    const linked = s.identities.some((identity) => identity.provider === "cloudflare-access" && identity.label === detected?.email);
    const link = detected && !linked ? button(t("signin_access_link", { who }), "btn-primary", () => void change("access/link", {}, "signin_linked")) : null;
    if (link) link.disabled = busy;
    const remove = button(t("signin_setup_remove"), "btn-ghost text-error", () => void change("access", { remove: true }, "signin_saved"));
    remove.disabled = busy;
    return row(
      "access",
      "Cloudflare Access",
      list.length > 0 ? names(list) : t("signin_about_unlinked"),
      linkedBadge(list),
      accountList(list),
      h("div", { class: "flex flex-wrap gap-2" }, link, remove),
      detected ? null : small(t("signin_access_outside")),
      small(t("signin_access_ready", { team: teamDomain, aud: (audience ?? "").slice(-6) }), "faint")
    );
  };

  const passwordRow = (s: SignInSettingsResponse | null): HTMLElement => {
    const about = password.fromEnv ? t("signin_about_password_env") : password.changed;
    // Not loaded, or an older daemon: the password alone, which is on
    if (!s) return row("password", t("signin_password_title"), about, { tone: password.fromEnv ? "todo" : "on", text: t("signin_state_on") }, password.form);
    const viaLinked = s.sessionVia === "github" || s.sessionVia === "cloudflare-access" || s.sessionVia === "oidc";
    const toggle = h("input", { class: "toggle toggle-sm toggle-primary mt-0.5", attrs: { type: "checkbox", role: "switch" } });
    toggle.checked = s.password.enabled;
    // Off only from a session a linked account signed in: that shows the account really gets the owner in
    toggle.disabled = busy || (s.password.enabled && !viaLinked);
    toggle.addEventListener("change", () => void change("password", { enabled: toggle.checked }, "signin_saved"));
    const allow = h(
      "label",
      { class: "flex items-start gap-3 cursor-pointer border-t border-base-content/10 pt-3" },
      toggle,
      h(
        "span",
        { class: "space-y-1" },
        h("span", { class: "block" }, t("signin_password")),
        h("span", { class: "block text-xs muted" }, t(s.password.enabled && !viaLinked ? "signin_password_note_first" : "signin_password_note"))
      )
    );
    const badge: { tone: RowTone; text: string } = s.password.enabled ? { tone: password.fromEnv ? "todo" : "on", text: t("signin_state_on") } : { tone: "off", text: t("signin_state_off") };
    return row("password", t("signin_password_title"), about, badge, password.form, allow);
  };

  const openRow = (s: SignInSettingsResponse): HTMLElement => {
    const custom = s.open.networks.filter((network) => !TAILSCALE.includes(network) && !LAN.includes(network));
    const tailscale = h("input", { class: "checkbox checkbox-xs", attrs: { type: "checkbox" } });
    const lan = h("input", { class: "checkbox checkbox-xs", attrs: { type: "checkbox" } });
    tailscale.checked = TAILSCALE.every((network) => s.open.networks.includes(network));
    lan.checked = LAN.every((network) => s.open.networks.includes(network));
    const more = input("text", draft.networks ?? custom.join(", "), "off", "192.168.8.0/24");
    more.addEventListener("input", () => (draft.networks = more.value));
    const toggle = h("input", { class: "toggle toggle-sm toggle-warning mt-0.5", attrs: { type: "checkbox", role: "switch" } });
    toggle.checked = s.open.enabled;
    const chosen = (): string[] => [...(tailscale.checked ? ["tailscale"] : []), ...(lan.checked ? ["lan"] : []), ...more.value.split(/[\s,]+/).filter(Boolean)];
    const save = (enabled: boolean): void => {
      const networks = chosen();
      draft.networks = null;
      void change("open", networks.length > 0 ? { enabled, networks } : { enabled }, "signin_saved");
    };
    toggle.addEventListener("change", () => {
      if (!toggle.checked) return save(false);
      void ctx.confirm({ title: t("signin_open_confirm_title"), body: [t("signin_open_confirm_body")], confirmLabel: t("signin_open_confirm"), tone: "warning" }).then((ok) => {
        if (ok) save(true);
        else render();
      });
    });
    const apply = button(t("signin_open_apply"), "btn-ghost", () => save(s.open.enabled));
    for (const control of [toggle, tailscale, lan, more, apply]) control.disabled = busy;
    const covered = [...(tailscale.checked ? ["Tailscale"] : []), ...(lan.checked ? [t("signin_open_lan")] : []), ...custom];
    return row(
      "open",
      t("signin_open_title"),
      s.open.enabled ? covered.join(", ") : t("signin_about_open"),
      s.open.enabled ? { tone: "todo", text: t("signin_state_open") } : { tone: "off", text: t("signin_state_off") },
      h(
        "label",
        { class: "flex items-start gap-3 cursor-pointer" },
        toggle,
        h("span", { class: "space-y-1" }, h("span", { class: "block" }, t("signin_open")), h("span", { class: "block text-xs muted" }, t("signin_open_note")))
      ),
      h(
        "div",
        { class: "space-y-1.5 pl-11" },
        h("label", { class: "flex items-center gap-2 text-xs cursor-pointer" }, tailscale, t("signin_open_tailscale")),
        h("label", { class: "flex items-center gap-2 text-xs cursor-pointer" }, lan, t("signin_open_lan")),
        field(t("signin_open_more"), more),
        h("div", { class: "flex items-center gap-2" }, apply, h("span", { class: `text-xs ${s.open.clientCovered ? "muted" : "text-warning"}` }, t(s.open.clientCovered ? "signin_open_covered" : "signin_open_not_covered", { address: s.open.clientAddress })))
      )
    );
  };

  function render(): void {
    const s = state;
    if (!s) {
      mount(host, h("div", { class: "fs-rows" }, passwordRow(null)), unavailable ? null : spinner());
      return;
    }
    let prove: HTMLElement | null = null;
    if (needsPassword()) {
      const current = input("password", draft.password, "current-password");
      current.addEventListener("input", () => (draft.password = current.value));
      prove = h("div", { class: "space-y-1.5" }, notice(t("signin_open_session"), "pending"), field(t("current_password"), current));
    }
    mount(
      host,
      small(t("signin_intro")),
      prove,
      h("div", { class: "fs-rows", attrs: { role: "group", "aria-label": t("signin_title") } }, passwordRow(s), githubRow(s), oidcRow(s), accessRow(s), openRow(s)),
      small(`${t("signin_recovery")}${s.recovery.telegram ? ` ${t("signin_recovery_telegram")}` : ""}`, "faint")
    );
  }

  render();
  void ctx.api.signInSettings().then(
    (loaded) => {
      state = loaded;
      render();
    },
    // An older daemon, or the demo: nothing to set here
    () => {
      unavailable = true;
      openRows.add("password");
      render();
    }
  );
  return host;
}
