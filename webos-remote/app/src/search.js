// Per-app "jump to search". Each strategy either launches the app with a deep link / launch params
// (kind 'launch') or opens the app and presses a key sequence (kind 'macro', experimental: menu
// layouts change with app updates). When the app's search field gets focus, the TV raises the
// remote-keyboard event and the phone keyboard pops up by itself.
//
// status: 'deeplink' = documented/widely used launch parameter, 'experimental' = best effort,
// needs checking on the TV. See README "Search per app".

const wait = (ms) => ({ wait: ms });

export const SEARCH_STRATEGIES = {
  'youtube.leanback.v4': {
    name: 'YouTube',
    kind: 'launch',
    status: 'experimental',
    // LG voice search launches YouTube with contentTarget {intent:'SearchContent', intentParam}
    // (seen by webosbrew/youtube-webos). Without a query we open the search page via the TV URL
    // form youtube-webos rebuilds from that intent. Verify on the CX.
    build: (query) => ({
      params: {
        contentTarget: query
          ? { intent: 'SearchContent', intentParam: query }
          : 'https://www.youtube.com/tv#/?launch=search&va=search&inApp=true',
      },
    }),
  },
  netflix: {
    name: 'Netflix',
    kind: 'macro',
    status: 'experimental',
    // No public search deep link. Netflix opens on the profile picker or home; from home the
    // left menu has Search at the top: BACK opens the menu, UP x6 reaches the top item.
    steps: [{ launch: true }, wait(4500), 'LEFT', wait(400), 'UP', 'UP', 'UP', 'UP', 'UP', 'UP', wait(300), 'ENTER'],
  },
  'com.disney.disneyplus-prod': {
    name: 'Disney+',
    kind: 'macro',
    status: 'experimental',
    // Left menu: Search is the 2nd item (Profile/Search/Home/...)
    steps: [{ launch: true }, wait(5000), 'LEFT', wait(400), 'UP', 'UP', 'UP', 'UP', 'UP', 'DOWN', wait(300), 'ENTER'],
  },
  amazon: {
    name: 'Prime Video',
    kind: 'macro',
    status: 'experimental',
    // Left/top menu: Search is the first item (magnifier)
    steps: [{ launch: true }, wait(5000), 'LEFT', wait(400), 'UP', 'UP', 'UP', 'UP', 'UP', 'UP', wait(300), 'ENTER'],
  },
  'spotify-beehive': {
    name: 'Spotify',
    kind: 'macro',
    status: 'experimental',
    // Left rail: Search is the first item
    steps: [{ launch: true }, wait(4000), 'LEFT', wait(400), 'UP', 'UP', 'UP', 'UP', wait(300), 'ENTER'],
  },
  // NPO Start's webOS app id isn't published: matched on its title ('NPO Start') instead.
  'title:npo start': {
    name: 'NPO Start',
    kind: 'macro',
    status: 'experimental',
    steps: [{ launch: true }, wait(4500), 'LEFT', wait(400), 'UP', 'UP', 'UP', 'UP', wait(300), 'ENTER'],
  },
};

export function strategyFor(tv, appId) {
  if (!appId) return null;
  if (SEARCH_STRATEGIES[appId]) return SEARCH_STRATEGIES[appId];
  const title = (tv.appTitles?.get(appId) || '').toLowerCase();
  return SEARCH_STRATEGIES[`title:${title}`] || null;
}

export function searchInfo() {
  return Object.fromEntries(
    Object.entries(SEARCH_STRATEGIES).map(([id, s]) => [id, { name: s.name, kind: s.kind, status: s.status, query: !!s.build }]),
  );
}

/**
 * Run search for an app (default: the app in the foreground). `query` is used only when the
 * strategy can take it directly; otherwise the UI types it once the keyboard pops up.
 */
export async function runSearch(tv, { appId, query, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const id = appId || tv.state.appId;
  const s = strategyFor(tv, id);
  if (!s) {
    // No app-specific route: the SEARCH key opens webOS's own search (experimental on the CX)
    await tv.button('SEARCH');
    return { appId: id || null, kind: 'global', status: 'experimental', queryApplied: false };
  }
  if (s.kind === 'launch') {
    const { contentId, params } = s.build(query);
    await tv.launch(id, { contentId, params });
    return { appId: id, kind: s.kind, status: s.status, queryApplied: !!query };
  }
  const alreadyOpen = tv.state.appId === id;
  for (const step of s.steps) {
    if (typeof step === 'string') await tv.button(step);
    else if (step.launch) {
      if (!alreadyOpen) await tv.launch(id);
    } else if (step.wait) {
      if (alreadyOpen && step.wait > 1000) continue; // app already running: no splash to wait for
      await sleep(step.wait);
    }
  }
  return { appId: id, kind: s.kind, status: s.status, queryApplied: false };
}
