import type { LinkedIdentitySummary, SignInSettingsResponse } from "../../../src/api-contract.ts";
import { ApiError } from "../core/api.ts";
import { formatAgo } from "../core/format.ts";
import type { MessageParams } from "../core/i18n.ts";
import type { SettingsTextKey } from "../i18n/settings.ts";
import type { AppContext } from "./context.ts";
import { h, icon } from "./dom.ts";

/**
 * Settings → Sign-in, below the password: the accounts linked to the console (GitHub, Cloudflare
 * Access), the guided setup of each, password sign-in on or off, and open access for chosen networks.
 * It reads `/api/console/sign-in` and redraws itself after each change; the daemon decides what is
 * allowed (it never leaves the owner without a sign-in), this only says so in advance where it can.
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

const PROVIDER_NAMES = { github: "GitHub", "cloudflare-access": "Cloudflare Access", oidc: "OpenID Connect" } as const;
const TAILSCALE = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];
const LAN = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7", "fe80::/10"];

export function signInPanel(ctx: AppContext, tools: SignInPanelTools): HTMLElement {
  const { t, notice, input, field, button, copyButton, spinner } = tools;
  const host = h("section", { class: "space-y-4 border-t border-base-content/10 pt-4", data: { role: "sign-in" } });
  let state: SignInSettingsResponse | null = null;
  let busy = false;
  /** What the owner typed and has not saved yet: kept across redraws. */
  const draft = { clientId: "", clientSecret: "", editGithub: false, password: "", networks: null as string | null, oidc: null as { name: string; issuer: string; clientId: string; clientSecret: string } | null };

  const heading = (text: string): HTMLElement => h("div", { class: "fs-label" }, text);
  const small = (text: string, cls = "muted"): HTMLElement => h("p", { class: `text-xs leading-relaxed ${cls}` }, text);

  const fail = (err: unknown): void => {
    // The daemon's own sentence says exactly why (what would lock the owner out, what Access refused)
    const envelope = err instanceof ApiError ? err.envelope : null;
    const own = envelope && ["WOULD_LOCK_OUT", "SIGN_IN_PROVIDER_FAILED", "SIGN_IN_METHOD_OFF", "VALIDATION_ERROR", "UNAUTHORIZED"].includes(envelope.errorCode);
    ctx.toast(envelope?.errorCode === "WRONG_PASSWORD" ? t("signin_need_password") : own ? `${t("signin_refused")}${envelope.message}` : ctx.describeError(err), "error");
  };
  /** An open-access session changes these settings only with the console password. */
  const needsPassword = (): boolean => state !== null && state.sessionVia === "open" && state.password.set;
  const withPassword = (body: object): object => (needsPassword() ? { ...body, password: draft.password } : body);

  const change = (what: Parameters<AppContext["api"]["signInChange"]>[0], body: object, done: SettingsTextKey): void => {
    if (busy) return;
    busy = true;
    render();
    void ctx.api
      .signInChange(what, withPassword(body))
      .then((next) => {
        state = next;
        ctx.toast(t(done), "success");
      }, fail)
      .finally(() => {
        busy = false;
        render();
      });
  };

  /** Follow a round trip to GitHub. The demo has no GitHub to go to (an empty address): its account is simply there. */
  const toGithub = (begin: Promise<{ url: string }>): void => {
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
          if (ok) change("identities/remove", { id: identity.id }, "signin_removed");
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
          `${identity.provider === "oidc" ? (state?.oidc.name ?? PROVIDER_NAMES.oidc) : PROVIDER_NAMES[identity.provider]} · ${identity.label}`,
          identity.current ? h("span", { class: "badge badge-xs badge-primary ml-1.5 align-middle" }, t("signin_current")) : null
        ),
        h("div", { class: "text-[0.6875rem] faint" }, identity.usable ? used : t("signin_not_usable"))
      ),
      remove
    );
  };

  const githubBlock = (s: SignInSettingsResponse): HTMLElement => {
    if (s.github.clientId !== null && !draft.editGithub) {
      const link = button(t("signin_github_link"), "btn-primary", () => toGithub(ctx.api.signInLinkGithub(withPassword({}))));
      link.disabled = busy;
      const edit = button(t("signin_edit"), "btn-ghost", () => {
        draft.editGithub = true;
        draft.clientId = s.github.clientId ?? "";
        render();
      });
      const remove = button(t("signin_setup_remove"), "btn-ghost text-error", () => change("github", { remove: true }, "signin_saved"));
      remove.disabled = busy;
      return h(
        "div",
        { class: "space-y-2" },
        heading("GitHub"),
        small(t("signin_github_ready", { id: s.github.clientId })),
        h("div", { class: "flex flex-wrap gap-2" }, link, edit, remove)
      );
    }
    const clientId = input("text", draft.clientId, "off", "Ov23li…");
    const clientSecret = input("password", draft.clientSecret, "off");
    clientId.addEventListener("input", () => (draft.clientId = clientId.value));
    clientSecret.addEventListener("input", () => (draft.clientSecret = clientSecret.value));
    const save = button(t("signin_save"), "btn-primary", () => {
      change("github", { clientId: clientId.value.trim(), clientSecret: clientSecret.value.trim() }, "signin_saved");
      draft.editGithub = false;
      draft.clientSecret = "";
    });
    save.disabled = busy;
    const register = h("a", { class: "btn btn-xs rounded-lg btn-ghost", attrs: { href: s.github.registerUrl, target: "_blank", rel: "noopener noreferrer" } }, t("signin_github_open"));
    const auto = button(t("signin_github_auto"), "btn-primary", () => toGithub(ctx.api.signInCreateGithub(withPassword({}))));
    auto.disabled = busy;
    return h(
      "div",
      { class: "space-y-2" },
      heading("GitHub"),
      // One click when nothing is set up yet; editing an existing setup is the manual form
      ...(draft.editGithub ? [] : [small(t("signin_github_auto_note")), auto]),
      small(t("signin_github_manual_note")),
      h("div", { class: "flex items-center gap-2" }, h("code", { class: "font-mono text-[0.6875rem] break-all select-all" }, s.github.callbackUrl), copyButton(s.github.callbackUrl), register),
      field("Client ID", clientId),
      field("Client secret", clientSecret),
      h("div", { class: "flex gap-2" }, save, draft.editGithub ? button(t("signin_cancel"), "btn-ghost", () => ((draft.editGithub = false), render())) : null)
    );
  };

  const oidcBlock = (s: SignInSettingsResponse): HTMLElement => {
    const { name, issuer, clientId, callbackUrl } = s.oidc;
    if (name !== null && draft.oidc === null) {
      const link = button(t("signin_oidc_link", { name }), "btn-primary", () => toGithub(ctx.api.signInLinkOidc(withPassword({}))));
      const edit = button(t("signin_edit"), "btn-ghost", () => {
        draft.oidc = { name, issuer: issuer ?? "", clientId: clientId ?? "", clientSecret: "" };
        render();
      });
      const remove = button(t("signin_setup_remove"), "btn-ghost text-error", () => change("oidc", { remove: true }, "signin_saved"));
      for (const control of [link, remove]) control.disabled = busy;
      return h("div", { class: "space-y-2" }, heading(t("signin_oidc")), small(t("signin_oidc_ready", { name, issuer: issuer ?? "" })), h("div", { class: "flex flex-wrap gap-2" }, link, edit, remove));
    }
    const typed = (draft.oidc ??= { name: "", issuer: "", clientId: "", clientSecret: "" });
    const box = (key: keyof typeof typed, type: "text" | "password", placeholder = ""): HTMLInputElement => {
      const el = input(type, typed[key], "off", placeholder);
      el.addEventListener("input", () => (typed[key] = el.value));
      return el;
    };
    const save = button(t("signin_save"), "btn-primary", () => {
      change("oidc", { name: typed.name.trim(), issuer: typed.issuer.trim(), clientId: typed.clientId.trim(), clientSecret: typed.clientSecret.trim() }, "signin_saved");
      draft.oidc = null;
    });
    save.disabled = busy;
    return h(
      "div",
      { class: "space-y-2" },
      heading(t("signin_oidc")),
      small(t("signin_oidc_note")),
      h("div", { class: "flex items-center gap-2" }, h("code", { class: "font-mono text-[0.6875rem] break-all select-all" }, callbackUrl), copyButton(callbackUrl)),
      field(t("signin_oidc_name"), box("name", "text", "Authentik")),
      field(t("signin_oidc_issuer"), box("issuer", "text", "https://accounts.google.com")),
      field("Client ID", box("clientId", "text")),
      field("Client secret", box("clientSecret", "password")),
      h("div", { class: "flex gap-2" }, save, name !== null ? button(t("signin_cancel"), "btn-ghost", () => ((draft.oidc = null), render())) : null)
    );
  };

  const accessBlock = (s: SignInSettingsResponse): HTMLElement => {
    const { detected, teamDomain, audience } = s.access;
    const who = detected?.email ?? "?";
    if (teamDomain === null) {
      const enable = detected
        ? button(t("signin_access_enable", { who }), "btn-primary", () => change("access", { teamDomain: detected.teamDomain, audience: detected.audience, link: true }, "signin_saved"))
        : null;
      if (enable) enable.disabled = busy;
      return h(
        "div",
        { class: "space-y-2" },
        heading("Cloudflare Access"),
        detected ? notice(t("signin_access_detected", { team: detected.teamDomain, who })) : small(t("signin_access_guide")),
        enable
      );
    }
    const linked = s.identities.some((identity) => identity.provider === "cloudflare-access" && identity.label === detected?.email);
    const link = detected && !linked ? button(t("signin_access_link", { who }), "btn-primary", () => change("access/link", {}, "signin_linked")) : null;
    if (link) link.disabled = busy;
    const remove = button(t("signin_setup_remove"), "btn-ghost text-error", () => change("access", { remove: true }, "signin_saved"));
    remove.disabled = busy;
    return h(
      "div",
      { class: "space-y-2" },
      heading("Cloudflare Access"),
      small(t("signin_access_ready", { team: teamDomain, aud: (audience ?? "").slice(-6) })),
      detected ? null : small(t("signin_access_outside"), "faint"),
      h("div", { class: "flex flex-wrap gap-2" }, link, remove)
    );
  };

  const passwordBlock = (s: SignInSettingsResponse): HTMLElement => {
    const viaLinked = s.sessionVia === "github" || s.sessionVia === "cloudflare-access" || s.sessionVia === "oidc";
    const toggle = h("input", { class: "toggle toggle-sm toggle-primary mt-0.5", attrs: { type: "checkbox", role: "switch" } });
    toggle.checked = s.password.enabled;
    // Off only from a session a linked account signed in: that shows the account really gets the owner in
    toggle.disabled = busy || (s.password.enabled && !viaLinked);
    toggle.addEventListener("change", () => change("password", { enabled: toggle.checked }, "signin_saved"));
    return h(
      "label",
      { class: "flex items-start gap-3 cursor-pointer" },
      toggle,
      h(
        "span",
        { class: "space-y-1" },
        h("span", { class: "block" }, t("signin_password")),
        h("span", { class: "block text-xs muted" }, t(s.password.enabled && !viaLinked ? "signin_password_note_first" : "signin_password_note"))
      )
    );
  };

  const openBlock = (s: SignInSettingsResponse): HTMLElement => {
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
      change("open", networks.length > 0 ? { enabled, networks } : { enabled }, "signin_saved");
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
    return h(
      "div",
      { class: "space-y-2" },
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
      host.replaceChildren(heading(t("signin_title")), spinner());
      return;
    }
    let passwordRow: HTMLElement | null = null;
    if (needsPassword()) {
      const password = input("password", draft.password, "current-password");
      password.addEventListener("input", () => (draft.password = password.value));
      passwordRow = h("div", { class: "space-y-1.5" }, notice(t("signin_open_session"), "pending"), field(t("current_password"), password));
    }
    host.replaceChildren(
      heading(t("signin_title")),
      small(t("signin_intro")),
      ...(passwordRow ? [passwordRow] : []),
      s.identities.length > 0 ? h("ul", { class: "space-y-1.5" }, ...s.identities.map(identityRow)) : small(t("signin_none"), "faint"),
      githubBlock(s),
      accessBlock(s),
      oidcBlock(s),
      passwordBlock(s),
      openBlock(s),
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
    () => host.replaceChildren()
  );
  return host;
}
