/** Keep the mouse hint and accessible name identical on icon-only actions. */
export const iconLabel = (title: string) => ({ title, "aria-label": title });
