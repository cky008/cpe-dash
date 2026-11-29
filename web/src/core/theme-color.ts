/**
 * The browser's toolbar colour (and an installed console's title bar) as the page's background. index.html starts
 * both `theme-color` metas, one per system scheme, at the default themes' backgrounds; once a theme is applied, both
 * take its `--page-bg`, so a dark theme on a light system gets a dark toolbar.
 */
export function syncThemeColor(metas: Iterable<{ content: string }>, pageBackground: string): void {
  const colour = pageBackground.trim();
  if (colour === "") return;
  for (const meta of metas) meta.content = colour;
}
