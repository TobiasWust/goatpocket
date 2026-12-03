import assert from 'node:assert/strict';
import { test } from 'node:test';

import { demoApi } from '../app/js/demo.js';
import { groupKey, indexPaths, memberLabel, sections, segments, sortMembers } from '../app/js/paths.js';
import { period } from '../app/js/period.js';

test('segments ignore slashes, query and fragment', () => {
  assert.deepEqual(segments('/blog/a?x=1#top'), ['blog', 'a']);
  assert.deepEqual(segments('ret/game/web/d0'), ['ret', 'game', 'web', 'd0']);
  assert.deepEqual(segments('/'), []);
});

test('groupKey keeps the leading slash and leaves the root alone', () => {
  assert.equal(groupKey('/thermikdoku/app'), '/thermikdoku');
  assert.equal(groupKey('/thermikdoku?v=7'), '/thermikdoku');
  assert.equal(groupKey('ret/game/web/d0'), 'ret');
  assert.equal(groupKey('/'), null);
});

test('indexPaths splits pages from events and groups by first segment', () => {
  const info = indexPaths([
    { id: 1, path: '/' },
    { id: 2, path: '/blog' },
    { id: 3, path: '/blog/a' },
    { id: 4, path: 'ret/x/web/d0', event: true },
    { id: 5, path: 'ret/x/web/d1', event: true },
    { id: 6, path: 'kofi/x/footer', event: true },
  ]);
  assert.deepEqual(info.pageIds, [1, 2, 3]);
  assert.deepEqual(info.eventIds, [4, 5, 6]);
  assert.equal(info.pageGroups.get('/blog').length, 2);
  assert.equal(info.eventGroups.get('ret').length, 2);
  assert.equal(info.eventGroups.get('kofi').length, 1);
});

test('numbered paths sort as a sequence, others by count', () => {
  const steps = sortMembers([
    { path: 'time/g/web/10', count: 1 },
    { path: 'time/g/web/1', count: 9 },
    { path: 'time/g/web/3', count: 4 },
  ]);
  assert.deepEqual(
    steps.map((x) => x.path),
    ['time/g/web/1', 'time/g/web/3', 'time/g/web/10'],
  );
  const pages = sortMembers([
    { path: '/blog/a', count: 1 },
    { path: '/blog/b', count: 5 },
  ]);
  assert.equal(pages[0].path, '/blog/b');
});

test('deep groups get headings by sub-path', () => {
  const list = sortMembers([
    { path: 'ret/a/web/d0', count: 3 },
    { path: 'ret/a/web/d1', count: 1 },
    { path: 'ret/b/app/d0', count: 2 },
  ]);
  const parts = sections(list);
  assert.deepEqual(
    parts.map((s) => [s.heading, s.items.length]),
    [
      ['a/web', 2],
      ['b/app', 1],
    ],
  );
  assert.equal(memberLabel('ret/a/web/d1', true), 'd1');
  assert.deepEqual(sections([{ path: '/blog/a' }, { path: '/blog/b' }]), [
    { heading: '', items: [{ path: '/blog/a' }, { path: '/blog/b' }] },
  ]);
});

test('demo: total is pages plus events, include_paths filters', async () => {
  const q = period(7, new Date('2026-03-31T12:00:00Z')).q;
  const call = (path, params = {}) => demoApi(path, { ...q, ...params }, 'demo:acme', { delay: false });
  const info = indexPaths((await call('/paths')).paths);
  const all = await call('/stats/total');
  const pages = await call('/stats/total', { include_paths: info.pageIds.join(',') });
  assert.ok(all.total_events > 0);
  assert.equal(pages.total_events, 0);
  assert.ok(Math.abs(all.total - all.total_events - pages.total) <= pages.stats.length * 24);
  const hits = await call('/stats/hits', { limit: 100, include_paths: info.eventIds.join(',') });
  assert.ok(hits.hits.every((h) => h.event));
});
