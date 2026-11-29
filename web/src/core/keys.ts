/**
 * An Enter or Tab that confirms text in an input method (pinyin, zhuyin, kana) belongs to the input method:
 * a handler that picks a suggestion or follows a result on Enter must leave it alone. Safari hands the page
 * compositionend before the confirming keydown, so `isComposing` is already false there and only the legacy
 * keyCode 229 gives it away (WebKit bug 165004).
 */
export function isImeConfirm(event: { isComposing: boolean; keyCode: number }): boolean {
  return event.isComposing || event.keyCode === 229;
}
