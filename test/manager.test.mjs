import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SnapshotDirList, makeEntry } from 'webdirlist';
import { DirectoryAssets } from '../src/index.ts';

async function fixture(load = async (url) => ({ url })) {
	class Directory extends SnapshotDirList {
		async scan() {
			return ['a', 'b', 'c', 'next/e.svg', 'next/sub/f.svg', 'next/other.txt'].map((path, i) =>
				makeEntry(path, i + 1, 0)
			);
		}
	}
	const directory = new Directory('assets');
	await directory.refresh();
	const loads = [],
		releases = [];
	const assets = new DirectoryAssets(
		directory,
		{
			async load(url) {
				loads.push(url);
				return load(url);
			},
			async unload(url) {
				releases.push(url);
			},
		},
		(path) => '/' + path
	);
	return { assets, loads, releases };
}

test('steps diff, folder filters recurse, duplicates count once and permanent wins', async () => {
	const { assets, loads, releases } = await fixture();
	await assets.swap('stage', ['a', 'b', 'c']);
	const a = assets.get('a');
	const reports = [];
	await assets.swap(
		'stage',
		['a', { folder: 'next', filter: { includeExt: ['svg'] } }, { file: 'next/e.svg', permanent: true }],
		(p) => reports.push(p)
	);
	assert.deepEqual(reports.at(-1), { files: 3, totalFiles: 3, bytes: 10, totalBytes: 10 });
	assert.deepEqual(
		reports.map((p) => p.files),
		[0, 1, 2, 3]
	);
	assert.equal(assets.get('a'), a);
	assert.deepEqual(loads.sort(), ['/a', '/b', '/c', '/next/e.svg', '/next/sub/f.svg']);
	assert.deepEqual(releases.sort(), ['/b', '/c']);
	await assets.swap('stage', []);
	assert.equal(assets.has('next/e.svg'), true);
	assert.throws(() => assets.get('next/sub/f.svg'));
});

test('foreground joins only the preload it needs, then drops obsolete late results', async () => {
	const slow = Promise.withResolvers();
	const { assets, loads, releases } = await fixture((url) => (url === '/b' ? slow.promise : Promise.resolve(url)));
	const pending = assets.preload('stage', ['a', 'b']);
	await assets.swap('stage', ['a']);
	assert.equal(assets.get('a'), '/a');
	slow.resolve('b');
	await pending;
	assert.deepEqual(loads.sort(), ['/a', '/b']);
	assert.deepEqual(releases, ['/b']);
});

test('failed step preserves the last scene, frees partial loads, and can retry', async () => {
	let fail = true;
	const { assets, releases } = await fixture(async (url) => {
		if (url === '/b' && fail) throw new Error('offline');
		return url;
	});
	await assets.swap('stage', ['a']);
	await assert.rejects(assets.swap('stage', ['b', 'c']), /offline/);
	assert.deepEqual(releases, ['/c']);
	assert.equal(assets.get('a'), '/a');
	await assert.rejects(assets.swap('stage', ['missing']), /Missing/);
	await assert.rejects(assets.swap('stage', [{ folder: 'missing' }]), /folder/);
	fail = false;
	await Promise.all([assets.swap('stage', ['b']), assets.swap('stage', ['c'])]);
	assert.equal(assets.has('b'), false);
	assert.equal(assets.get('c'), '/c');
});

test('preload requested after a queued swap survives until the following step', async () => {
	const { assets, loads } = await fixture();
	await Promise.all([assets.swap('stage', ['a']), assets.preload('stage', ['b'])]);
	assert.equal(assets.has('b'), true);
	await assets.swap('stage', ['b']);
	assert.deepEqual(loads.sort(), ['/a', '/b']);
});

test('buckets share one load and retain assets until their last owner clears', async () => {
	const { assets, loads, releases } = await fixture();
	await Promise.all([assets.swap('stage', ['a', 'b']), assets.swap('story', ['a', 'c'])]);
	assert.deepEqual(loads.sort(), ['/a', '/b', '/c']);
	const a = assets.get('a');
	await assets.swap('stage', ['c']);
	assert.deepEqual(releases, ['/b']);
	assert.equal(assets.get('a'), a);
	await assets.clear('story');
	assert.deepEqual(releases, ['/b', '/a']);
	assert.equal(assets.has('c'), true);
	await assets.clear('stage');
	await assets.clear('stage');
	assert.deepEqual(releases, ['/b', '/a', '/c']);
});

test('a slow story cannot delay a stage change or lose its preload', async () => {
	const slow = Promise.withResolvers();
	const { assets } = await fixture((url) => (url === '/b' ? slow.promise : Promise.resolve(url)));
	await assets.preload('story', ['c']);
	const story = assets.swap('story', ['b', 'c']);
	await assets.swap('stage', ['a']);
	await assets.clear('stage');
	assert.equal(assets.has('c'), true);
	slow.resolve('b');
	await story;
	assert.equal(assets.get('b'), 'b');
});

test('swapping A+B+folder+D for B+E only releases the folder when E includes A and D', async () => {
	const { assets, loads, releases } = await fixture();
	const a = { group: ['a'] };
	const b = { group: ['b'] };
	const e = { group: [a, { file: 'c' }, a] };
	await assets.swap('stage', [a, b, { folder: 'next' }, 'c']);
	const reports = [];
	await assets.swap('stage', [b, e], (p) => reports.push(p));
	assert.equal(reports.at(-1).totalFiles, 3);
	assert.equal(loads.length, 6);
	assert.deepEqual(releases.sort(), ['/next/e.svg', '/next/other.txt', '/next/sub/f.svg']);
});

test('deferred swaps retain old scenes, cancel stale removals and respect other buckets', async () => {
	const { assets, loads, releases } = await fixture();
	await assets.swap('stage', ['a', 'b']);
	await assets.swap('story', ['b']);
	await assets.swapDeferred('stage', ['c']);
	assert.equal(assets.has('a'), true);
	await assets.swapDeferred('stage', ['a']);
	await assert.rejects(assets.swapDeferred('stage', ['missing']));
	assert.deepEqual(releases, []);
	await assets.flush('stage');
	await assets.flush('stage');
	assert.deepEqual(releases, ['/c']);
	assert.equal(assets.has('b'), true);
	assert.equal(loads.length, 3);
	await assets.clear('story');
	assert.deepEqual(releases, ['/c', '/b']);
	await assets.swapDeferred('stage', ['c']);
	await assets.clear('stage');
	assert.deepEqual(releases.sort(), ['/a', '/b', '/c', '/c']);
});

test('nested permanence wins on shared groups and cycles fail before I/O', async () => {
	const { assets, loads, releases } = await fixture();
	const shared = { group: ['a', 'b'] };
	const cycle = { group: [shared] };
	cycle.group.push(cycle);
	await assert.rejects(assets.swap('zone', cycle), /Cyclic/);
	assert.deepEqual(loads, []);
	await assets.swap('zone', { group: [shared, { group: [shared], permanent: true }, 'c'] });
	await assets.clear('zone');
	assert.deepEqual(releases, ['/c']);
});

test('streaming concurrent regions bounds loader concurrency and shares common assets', async () => {
	let active = 0,
		peak = 0;
	const dir = new SnapshotDirList('assets');
	dir.replace(Array.from({ length: 101 }, (_, i) => makeEntry(String(i), 1, 0)));
	const released = [];
	const assets = new DirectoryAssets(
		dir,
		{
			async load(path) {
				active++;
				peak = Math.max(active, peak);
				await new Promise((resolve) => setImmediate(resolve));
				active--;
				return path;
			},
			async unload(path) {
				released.push(path);
			},
		},
		(path) => path
	);
	const zones = Array.from({ length: 100 }, (_, i) => String(i + 1));
	await Promise.all(zones.map((name) => assets.swap(name, ['0', name])));
	assert.equal(peak, 8);
	await Promise.all(zones.slice(1).map((name) => assets.clear(name)));
	assert.equal(released.length, 99);
	assert.equal(assets.has('0'), true);
	await assets.clear('1');
	assert.equal(released.length, 101);
});
