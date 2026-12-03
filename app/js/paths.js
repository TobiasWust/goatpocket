// Pages and events of a site, and how GoatPocket sorts them.
//
// GoatCounter stores events as paths like any other, only flagged `event: true`, and
// counts them as visitors too (`/stats/total` → total "including events"). The way to
// leave them out is `include_paths`: pass the IDs of all real pages to a stats call and
// only those count. The IDs come from GET /api/v0/paths, which lists every path of the
// site (all time) with its event flag, and is small because it carries no statistics.
//
// Paths that share their first segment are grouped: "/blog", "/blog/a", "/blog/b" become
// one row "/blog"; events "video/intro/25", "video/intro/50" become "video".

/** Path segments without query string and fragment: "/blog/a?x=1" → ["blog", "a"]. */
export const segments = (path) =>
  String(path ?? '')
    .replace(/[?#].*$/, '')
    .split('/')
    .filter(Boolean);

/** Group key of a path: its first segment, with the leading slash if it had one. Null for "/". */
export function groupKey(path) {
  const first = segments(path)[0];
  if (!first) return null;
  return (String(path).startsWith('/') ? '/' : '') + first;
}

/**
 * Index of all paths of a site, from the (paginated) /paths responses.
 * `groups` maps a group key to the paths in it, separately for pages and events;
 * only keys with at least two paths form a group.
 */
export function indexPaths(paths) {
  const pages = paths.filter((p) => !p.event);
  const events = paths.filter((p) => p.event);
  const groupsOf = (list) => {
    const map = new Map();
    for (const p of list) {
      const key = groupKey(p.path) ?? `#${p.id}`; // "/" stays on its own
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(p);
    }
    return map;
  };
  return {
    pages,
    events,
    pageIds: pages.map((p) => p.id),
    eventIds: events.map((p) => p.id),
    pageGroups: groupsOf(pages),
    eventGroups: groupsOf(events),
  };
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/**
 * Order of the paths inside a group. When every path ends in a number ("d0", "d7",
 * "1.0.2", "25"), they read best as a sequence (thresholds, versions, steps), so sort
 * by path with numbers compared as numbers. Otherwise the biggest first.
 */
export function sortMembers(items) {
  const numeric = items.length > 1 && items.every((x) => /\d/.test(segments(x.path).at(-1) || ''));
  return [...items].sort(numeric ? (a, b) => collator.compare(a.path, b.path) : (a, b) => b.count - a.count);
}

/**
 * Split a sorted member list into sections by everything but the last segment, when
 * that adds information: "ret/game-a/web/d0", "ret/game-a/web/d1", "ret/game-b/app/d0"
 * → sections "game-a/web" and "game-b/app" (without the group key itself).
 * Returns [{ heading, items }]; heading is '' when there is only one section.
 */
export function sections(items) {
  if (!items.every((x) => segments(x.path).length >= 3)) return [{ heading: '', items }];
  const byParent = new Map();
  for (const x of items) {
    const heading = segments(x.path).slice(1, -1).join('/');
    if (!byParent.has(heading)) byParent.set(heading, []);
    byParent.get(heading).push(x);
  }
  if (byParent.size < 2) return [{ heading: '', items }];
  return [...byParent].map(([heading, list]) => ({ heading, items: list }));
}

/** Label of a member inside its group: the last segment for sectioned lists, else the path. */
export const memberLabel = (path, sectioned) => (sectioned ? segments(path).at(-1) || path : path);
