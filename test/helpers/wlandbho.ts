/**
 * `POST /api/wlan/wlandbho` as the H168-383's own page writes it (captured 2026-12-24): one switch
 * inside `data`, and the two headers its page sends. In any other form the router still answers
 * success and changes nothing, which is what FengSui's earlier form ran into. The capture shows only
 * the page's form: that both switches at once, or the body without the headers, change nothing is
 * this mock's choice, so that a test notices either.
 */

export interface WlandbhoState {
  MloEnable: boolean;
  DbhoEnable: boolean;
}

/** Every write is answered so, whether it changed anything or not. */
export const WLANDBHO_ACCEPTED = '{"errcode":0}';

/** The switch a write changes, or `null` when its form changes nothing. */
export function wlandbhoChange(body: string, headers: Headers): Partial<WlandbhoState> | null {
  if (headers.get("content-type") !== "application/json;charset=UTF-8" || headers.get("_responseformat") !== "JSON") return null;
  const sent = /^\{"data":\{"(MloEnable|DbhoEnable)":(true|false)\}\}$/.exec(body);
  return sent ? { [sent[1] ?? ""]: sent[2] === "true" } : null;
}

/** The two switches behind `/api/wlan/wlandbho` for the hand-written mock routers: what each request is answered with. */
export function wlandbhoEndpoint(state: WlandbhoState = { MloEnable: true, DbhoEnable: true }) {
  return {
    state,
    /** Every POST, with the two headers that matter. */
    posts: [] as Array<{ body: string; contentType: string | null; responseFormat: string | null }>,
    answer(method: string, init: RequestInit | undefined): string {
      if (method !== "POST") return JSON.stringify(state);
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      this.posts.push({ body, contentType: headers.get("content-type"), responseFormat: headers.get("_responseformat") });
      Object.assign(state, wlandbhoChange(body, headers));
      return WLANDBHO_ACCEPTED;
    },
  };
}

/** What `posts` holds after a write of this switch in the page's form. */
export function wlandbhoPost(field: keyof WlandbhoState, on: boolean) {
  return { body: `{"data":{"${field}":${on}}}`, contentType: "application/json;charset=UTF-8", responseFormat: "JSON" };
}
