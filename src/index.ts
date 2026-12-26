import type { DirList, FileEntry, ListOptions } from 'webdirlist';

/** Pass Pixi's Assets singleton or a loader with the same two operations. */
export interface Loader {
	load(url: string): Promise<unknown>;
	unload(url: string): Promise<void>;
}

export interface AssetGroup {
	readonly group: readonly Resource[];
	readonly permanent?: boolean;
}

export type Resource =
	| string
	| { file: string; permanent?: boolean }
	| { folder: string; filter?: ListOptions; permanent?: boolean }
	| AssetGroup;

export type Requirements = AssetGroup | readonly Resource[];

export interface Progress {
	files: number;
	totalFiles: number;
	bytes: number;
	totalBytes: number;
}

type Report = (progress: Progress) => void;
type Plan = Map<string, { file: FileEntry; permanent: boolean }>;
const CONCURRENCY = 8;

class Bucket {
	// Last request for each path. Older entries survive a deferred swap until flush.
	readonly owned = new Map<string, number>();
	requested = 0;
	committed = 0;
	busy = 0;
	transitions = Promise.resolve();
}

/** One owner per set of URLs in the loader's cache. */
export class DirectoryAssets {
	private readonly loaded = new Map<string, unknown>();
	private readonly permanent = new Set<string>();
	private readonly pending = new Map<string, Promise<void>>();
	private readonly releasing = new Map<string, Promise<void>>();
	private readonly buckets = new Map<string, Bucket>();
	// One reference per owning bucket, plus one per in-flight plan using this file.
	private readonly references = new Map<string, number>();
	private slots = CONCURRENCY;
	private readonly waiting = new Set<() => void>();
	private readonly directory: DirList;
	private readonly loader: Loader;
	private readonly url: (path: string) => string;

	constructor(directory: DirList, loader: Loader, url: (path: string) => string) {
		this.directory = directory;
		this.loader = loader;
		this.url = url;
	}

	has(path: string): boolean {
		return this.loaded.has(path);
	}

	get<T = unknown>(path: string): T {
		if (!this.loaded.has(path)) throw new Error('Asset not ready: ' + path);
		return this.loaded.get(path) as T;
	}

	/** Replace the requirements of one bucket, retaining shared and permanent files. */
	swap(name: string, requirements: Requirements, report?: Report): Promise<void> {
		return this.enqueue(name, requirements, false, report);
	}

	/** Prepare the next set while the outgoing scene still uses its old assets. */
	swapDeferred(name: string, requirements: Requirements, report?: Report): Promise<void> {
		return this.enqueue(name, requirements, true, report);
	}

	/** Release only assets superseded by a successful swap. */
	flush(name: string): Promise<void> {
		return this.enqueue(name, undefined, false);
	}

	clear(name: string): Promise<void> {
		return this.swap(name, []);
	}

	/** Start immediately. A swap joins matching downloads without waiting for the rest. */
	async preload(name: string, requirements: Requirements, report?: Report): Promise<void> {
		const bucket = this.acquire(name);
		try {
			await this.prepare(bucket, bucket.requested, requirements, true, report);
		} finally {
			this.finish(name, bucket);
		}
	}

	private acquire(name: string): Bucket {
		let bucket = this.buckets.get(name);
		if (!bucket) {
			bucket = new Bucket();
			this.buckets.set(name, bucket);
		}
		bucket.busy++;
		return bucket;
	}

	private finish(name: string, bucket: Bucket): void {
		if (--bucket.busy === 0 && !bucket.owned.size) this.buckets.delete(name);
	}

	private enqueue(
		name: string,
		requirements: Requirements | undefined,
		defer: boolean,
		report?: Report
	): Promise<void> {
		const bucket = this.acquire(name);
		const step = requirements === undefined ? bucket.requested : ++bucket.requested;
		const run = bucket.transitions
			.then(async () => {
				if (requirements !== undefined) await this.prepare(bucket, step, requirements, false, report);
				if (defer) return;
				const obsolete: string[] = [];
				for (const [path, lastUsed] of bucket.owned) {
					if (lastUsed >= bucket.committed) continue;
					bucket.owned.delete(path);
					obsolete.push(path);
				}
				await this.drop(obsolete);
			})
			.finally(() => this.finish(name, bucket));
		// Errors belong to this caller. The next swap can still retry.
		bucket.transitions = run.catch(() => {});
		return run;
	}

	private async prepare(
		bucket: Bucket,
		step: number,
		requirements: Requirements,
		preload: boolean,
		report?: Report
	): Promise<void> {
		const plan = this.expand(requirements);
		for (const path of plan.keys()) this.references.set(path, (this.references.get(path) ?? 0) + 1);
		try {
			await this.load(plan, report);
		} catch (error) {
			await this.drop(plan.keys());
			throw error;
		}
		if (!preload) bucket.committed = step;
		const redundant: string[] = [];
		for (const [path, entry] of plan) {
			if (entry.permanent) this.permanent.add(path);
			const previous = bucket.owned.get(path);
			// Transfer the reservation to the bucket unless it already owns this path
			// or a newer swap overtook this preload.
			if (previous !== undefined || step < bucket.committed) redundant.push(path);
			if (step >= bucket.committed) bucket.owned.set(path, Math.max(previous ?? 0, step));
		}
		await this.drop(redundant);
	}

	private expand(requirements: Requirements): Plan {
		const plan: Plan = new Map();
		const visiting = new Set<AssetGroup>();
		const expanded = new Map<AssetGroup, boolean>();
		const visit = (resource: Resource, inherited: boolean): void => {
			const spec = typeof resource === 'string' ? { file: resource } : resource;
			const permanent = inherited || !!spec.permanent;
			if ('group' in spec) {
				if (visiting.has(spec)) throw new Error('Cyclic asset group');
				// A shared subtree needs a second visit only to promote it to permanent.
				if (expanded.has(spec) && (!permanent || expanded.get(spec))) return;
				visiting.add(spec);
				for (const child of spec.group) visit(child, permanent);
				visiting.delete(spec);
				expanded.set(spec, permanent);
				return;
			}
			let files: FileEntry[];
			if ('file' in spec) {
				const file = this.directory.get(spec.file);
				if (!file) throw new Error('Missing file: ' + spec.file);
				files = [file];
			} else {
				files = this.directory.files(spec.folder, spec.filter);
				if (!files.length) throw new Error('Empty or missing folder: ' + spec.folder);
			}
			for (const file of files) {
				if (!plan.has(file.path) || permanent) plan.set(file.path, { file, permanent });
			}
		};
		if ('group' in requirements) visit(requirements, false);
		else for (const resource of requirements) visit(resource, false);
		return plan;
	}

	private async load(plan: Plan, report?: Report): Promise<void> {
		const progress = { files: 0, totalFiles: plan.size, bytes: 0, totalBytes: 0 };
		for (const { file } of plan.values()) progress.totalBytes += file.size;
		report?.({ ...progress });
		const entries = plan.entries();
		const worker = async () => {
			for (const [path, { file }] of entries) {
				if (!this.loaded.has(path)) await this.ensure(path);
				progress.files++;
				progress.bytes += file.size;
				report?.({ ...progress });
			}
		};
		await settle(Array.from({ length: Math.min(plan.size, CONCURRENCY) }, worker));
	}

	private async ensure(path: string): Promise<void> {
		const existing = this.pending.get(path);
		if (existing) return existing;
		const task = this.fetch(path);
		this.pending.set(path, task);
		try {
			await task;
		} finally {
			this.pending.delete(path);
		}
	}

	private async fetch(path: string): Promise<void> {
		await this.releasing.get(path);
		// All world regions share the same decoder budget. Hand a slot directly to the oldest waiter.
		if (this.slots > 0) this.slots--;
		else await new Promise<void>((resolve) => this.waiting.add(resolve));
		try {
			const value = await this.loader.load(this.url(path));
			if (value == null) throw new Error('Loader returned no asset: ' + path);
			this.loaded.set(path, value);
		} finally {
			const next = this.waiting.values().next().value;
			if (next) {
				this.waiting.delete(next);
				next();
			} else this.slots++;
		}
	}

	private async drop(paths: Iterable<string>): Promise<void> {
		const jobs: Promise<void>[] = [];
		for (const path of paths) {
			const remaining = this.references.get(path)! - 1;
			if (remaining) {
				this.references.set(path, remaining);
				continue;
			}
			this.references.delete(path);
			if (!this.permanent.has(path) && this.loaded.delete(path)) jobs.push(this.release(path));
		}
		await settle(jobs);
	}

	private async release(path: string): Promise<void> {
		const task = this.loader.unload(this.url(path));
		this.releasing.set(path, task);
		try {
			await task;
		} finally {
			this.releasing.delete(path);
		}
	}
}

async function settle(jobs: Promise<void>[]): Promise<void> {
	const results = await Promise.allSettled(jobs);
	for (const result of results) if (result.status === 'rejected') throw result.reason;
}
