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
    // The webOS YouTube app is youtube.com/tv (leanback) and takes params.contentTarget: a string
    // starting with the YouTube origin is loaded as the URL (webosbrew/youtube-webos handleLaunch
    // mirrors the stock app). The leanback search page is the #/search route. v0.2's hash form
    // (#/?launch=search&va=search) did nothing on Just's CX. A query uses the same route with q=.
    // Launching a running app relaunches it with the new target.
    build: (query) => ({
      params: {
        contentTarget: query
          ? `https://www.youtube.com/tv#/search?q=${encodeURIComponent(query)}`
          : 'https://www.youtube.com/tv#/search',
      },
    }),
  },
  netflix: {
    name: 'Netflix',
    kind: 'macro',
    status: 'experimental',
    // No public search deep link. In v0.2 the macro started with LEFT/UP/ENTER while a title was
    // playing: in the player those seek/show controls/play, so it opened the current title.
    // Now: if Netflix is already open, one BACK first to leave the player (on the browse rows
    // BACK moves focus to the left menu; a second BACK could ask to exit, so only one). Then
    // LEFT x2 into the menu, UP x8 to its top item (Search), ENTER.
    steps: [
      { launch: true },
      wait(6000),
      { ifOpen: ['BACK', wait(1500)] },
      'LEFT',
      wait(500),
      'LEFT',
      wait(500),
      'UP', 'UP', 'UP', 'UP', 'UP', 'UP', 'UP', 'UP',
      wait(400),
      'ENTER',
    ],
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
  const run = async (steps) => {
    for (const step of steps) {
      if (typeof step === 'string') await tv.button(step);
      else if (step.launch) {
        if (!alreadyOpen) await tv.launch(id);
      } else if (step.ifOpen) {
        if (alreadyOpen) await run(step.ifOpen);
      } else if (step.wait) {
        if (alreadyOpen && step.wait > 3000) continue; // app already running: no splash to wait for
        await sleep(step.wait);
      }
    }
  };
  await run(s.steps);
  return { appId: id, kind: s.kind, status: s.status, queryApplied: false };
}
