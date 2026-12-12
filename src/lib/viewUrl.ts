/**
 * Query parameters that open one view. Once the user leaves that view they must
 * not stay in the address: a reload or a copied link would reopen the old page.
 */
const VIEW_PARAMS: Record<string, readonly string[]> = {
  kb: ['knowledge-base'], anchor: ['knowledge-base'], knowledge: ['knowledge-base'],
  qa: ['qa', 'my-qa'], qaCreate: ['qa', 'my-qa'],
  release: ['releases'],
};

// A task can cover a QA issue, knowledge page or release. Keep the underlying
// view in this history entry, never in a link copied from the address bar.
export function viewParams(): URLSearchParams {
  const params = new URLSearchParams(window.location.search);
  const state = window.history.state;
  if (state?.livoTask && state.livoTask === params.get('task') && typeof state.livoBackground === 'string'
      && !Object.keys(VIEW_PARAMS).some(key => params.has(key))) {
    return new URLSearchParams(state.livoBackground);
  }
  return params;
}

export function taskBackgroundSearch(): string {
  const current = viewParams(), background = new URLSearchParams();
  // Do not replay one-time navigation intents such as qaCreate or knowledge.
  for (const key of ['qa', 'kb', 'anchor', 'release']) {
    const value = current.get(key);
    if (value && value.length <= 200 && (key !== 'anchor' || background.has('kb'))) background.set(key, value);
  }
  return background.toString();
}

export function clearOtherViewParams(view: string): void {
  const url = new URL(window.location.href);
  const state = window.history.state;
  const background = new URLSearchParams(state?.livoBackground);
  let changed = false;
  for (const [param, views] of Object.entries(VIEW_PARAMS)) {
    if (views.includes(view)) continue;
    if (url.searchParams.has(param)) { url.searchParams.delete(param); changed = true; }
    if (background.has(param)) { background.delete(param); changed = true; }
  }
  if (changed) window.history.replaceState(state?.livoTask ? { ...state, livoBackground: background.toString() } : state, '', url.toString());
}
