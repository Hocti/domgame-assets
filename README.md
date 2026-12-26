# @hocti/domgame-assets

Give one manager exclusive ownership of its URLs in Pixi's cache. It accepts a refreshed
Webdirlist directory, Pixi's Assets singleton (or a compatible loader), and a URL resolver.

```ts
import { Assets } from 'pixi.js';
import { DirectoryAssets, type AssetGroup } from '@hocti/domgame-assets';

const media = new DirectoryAssets(directory, Assets, path => new URL(path, baseUrl).href);
const weather: AssetGroup = { group: ['rain.png', 'cloud.png'] };
const forest: AssetGroup = {
    group: [weather, { folder: 'forest', filter: { includeExt: ['png', 'json'] } }],
};
const village: AssetGroup = {
    group: [weather, { folder: 'houses' }, { file: 'names.json', permanent: true }],
};

await media.swap('world', forest);
await media.swap('story', [weather, 'hero.png']);
await media.swapDeferred('world', village, ({ files, totalFiles, bytes, totalBytes }) => {
    console.log(files, totalFiles, bytes, totalBytes);
});
// Both scenes are usable during the transition. Detach the forest before flushing.
await media.flush('world');
await media.clear('world'); // story still owns weather, names.json stays resident
await media.clear('story');
```

- `swap` accepts a group or a list mixing groups, folders and files. Strings are file paths.
  Folders recurse by default. Missing files, empty folder selections and group cycles reject.
  Repeated paths count once. A permanent flag anywhere along a path wins for the session.
- One bucket represents one lifetime. For streaming, swap a region's requirements into
  `region/${id}` and clear that bucket on departure. Regions can load in parallel.
  The manager shares in-flight loads and limits simultaneous loader calls to eight.
- Each successful swap replaces the complete requirements of one bucket. Ordinary swaps
  also release previous deferred leftovers. `swapDeferred` delays that cleanup until
  `flush`, a regular swap, or `clear`. Reusing a file cancels its pending removal.
  Other buckets keep their references. A failed load preserves the previous requirements.
  A cleanup error rejects after commit. Transitions in a bucket run in request order.
- `preload(bucket, plan)` starts immediately without replacing the current requirements.
  Temporary preloads expire on that bucket's next successful swap unless included or
  deferred. Handle its promise rejection even when running in the background.
- `has(path)` and `get<T>(path)` read ready assets synchronously. Progress counts unique
  ready files and their indexed sizes, including cache hits. A loader must reject on failure.
