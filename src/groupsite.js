// Which site a group's page lives on, and the words that page uses.
//
// Cruises, packages, tours and everything else are on GROUP_HOST, cruisegrouppage.com. A resort or hotel group (group_type
// "lodging") is on RESORT_HOST, mygrouppage.com, and talks about rooms and stays. A portal with no RESORT_HOST keeps every
// group on the one domain and still words a resort group as rooms.
//
// Names are one set across both sites, so a link typed on the wrong one is sent to the right one.

export const isResort = (g) => Boolean(g && (g.group_type === 'lodging' || g.group_type === 'allinclusive'));

export const resortHost = (env) => String(env.RESORT_HOST || '').trim().toLowerCase();

/** The domain this group's page is shared on. */
export function hostFor(env, g) {
  return (isResort(g) && resortHost(env)) || String(env.GROUP_HOST || '').trim();
}

/** The same settings seen from the resort site: its links, logo and name are the resort site's. */
export function resortSite(env) {
  return { ...env, GROUP_HOST: resortHost(env), RESORT_SITE: true };
}

/** The settings a group's own page is drawn with. */
export function siteFor(env, g) {
  return isResort(g) && resortHost(env) ? resortSite(env) : env;
}

/** What the service calls itself on the site being served. */
export const siteName = (env) => (env && env.RESORT_SITE ? 'My Group Page' : 'Cruise Group Page');

/** The words that differ between a cruise and a resort stay. */
export function wordsFor(g) {
  return isResort(g)
    ? { unit: 'room', Unit: 'Room', Units: 'Rooms', starts: 'arriving', Starts: 'Arriving', past: 'These dates have passed',
      next: 'See the next dates', askNext: 'Ask about future dates', nextIs: 'The next one is', grade: 'room type' }
    : { unit: 'cabin', Unit: 'Cabin', Units: 'Cabins', starts: 'sailing', Starts: 'Sailing', past: 'This sailing has departed',
      next: 'See the next sailing', askNext: 'Ask about the next sailing', nextIs: 'The next one is', grade: 'cabin grade' };
}
