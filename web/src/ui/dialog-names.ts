/**
 * Gives each dialog the name of its own title. The dialogs fill themselves from code, each with an
 * h2 or h3 title, and nothing tied that title to the dialog, so a screen reader opening one heard
 * only "dialog". Contents are rebuilt while a dialog is open (live data), so the tie is made again
 * whenever they change. A dialog whose aria-labelledby already points at an element of its own, or
 * that has an aria-label, is left alone.
 */
export function nameDialogs(root: ParentNode = document): void {
  for (const dialog of root.querySelectorAll<HTMLDialogElement>("dialog")) {
    const name = (): void => {
      if (dialog.hasAttribute("aria-label")) return;
      const current = dialog.getAttribute("aria-labelledby");
      if (current && dialog.querySelector(`[id="${CSS.escape(current)}"]`)) return;
      const heading = dialog.querySelector<HTMLElement>("h2, h3");
      if (!heading) {
        dialog.removeAttribute("aria-labelledby");
        return;
      }
      heading.id ||= `${dialog.id || "dialog"}Title`;
      dialog.setAttribute("aria-labelledby", heading.id);
    };
    new MutationObserver(name).observe(dialog, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
    name();
  }
}
