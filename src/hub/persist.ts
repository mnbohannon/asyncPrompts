/**
 * One project's state on disk: `<home>/projects/<key>/state.json` plus its
 * attachment blobs in `blobs/`. The folders are made on the first write (a
 * save or an image), not when a session merely attaches. Directories are 0700
 * and files 0600, enforced with chmod because mkdir's mode is masked by umask
 * and ignores existing dirs. Writes are debounced, then atomic: temp file,
 * fsync, rename.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { formSchema, submissionSchema, validateSubmission } from '../core/decisions.js';
import { type AttachmentRef, ITEM_KINDS, type PersistedState } from '../core/types.js';

export type SavedProject = PersistedState & {
  path: string;
  attachments: AttachmentRef[];
  /** The human's name for the project, when they renamed it. */
  name?: string;
  /** Pinned to the top of the project list. */
  pinned?: boolean;
  /** Its place in its group (pinned or not), once the human ordered the list. */
  order?: number;
};

/** Stable short id for a project's real path. */
export function projectKey(realPath: string): string {
  return createHash('sha256').update(realPath).digest('hex').slice(0, 16);
}

function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

const RETRY_MS = [1000, 5000] as const;

/**
 * The shape the hub relies on when it loads cards: anything that doesn't
 * fit makes the file unreadable (kept as is) rather than half-loaded.
 * Loose: fields it doesn't check are kept.
 */
const savedThread = z.array(
  z.looseObject({
    id: z.string(),
    seq: z.number(),
    author: z.enum(['agent', 'human']),
    event: z.string(),
    at: z.number(),
    delivery: z.enum(['pending', 'pushed', 'delivered']).optional(),
    submission: submissionSchema.optional(),
  }),
);

const savedShape = z.looseObject({
  schema: z.union([z.literal(1), z.literal(2)]),
  seq: z.number(),
  path: z.string(),
  name: z.string().optional(),
  pinned: z.boolean().optional(),
  order: z.number().int().optional(),
  items: z.array(
    z
      .looseObject({
        id: z.string(),
        kind: z.enum(ITEM_KINDS),
        title: z.string(),
        thread: savedThread,
        form: formSchema.optional(),
        revisions: z
          .array(
            z.object({
              revision: z.string(),
              form: formSchema,
              replacedAt: z.number(),
              thread: savedThread,
            }),
          )
          .optional(),
        resolution: z.looseObject({ state: z.enum(['open', 'proposed', 'resolved']) }),
        optionsVersion: z.number(),
        createdAt: z.number(),
        updatedAt: z.number(),
        version: z.number(),
        owner: z.string().optional(),
      })
      .superRefine((item, ctx) => {
        if (!item.form) {
          if (item.revisions || item.thread.some((m) => m.submission)) {
            ctx.addIssue({ code: 'custom', message: 'Missing form.' });
          }
          return;
        }
        if (!item.owner?.match(/^omp_[a-f0-9]{48}$/) || !item.thread[0]) {
          ctx.addIssue({ code: 'custom', message: 'Missing decision route or revision.' });
        }
        for (const m of item.thread) {
          if (!m.submission) continue;
          if (
            m.submission.revision !== item.thread[0]?.id ||
            m.author !== 'human' ||
            !m.delivery ||
            item.resolution.state !== 'resolved'
          ) {
            ctx.addIssue({ code: 'custom', message: 'Invalid stored decision.' });
            continue;
          }
          try {
            validateSubmission(item.form, m.submission);
          } catch {
            ctx.addIssue({ code: 'custom', message: 'Invalid stored answer.' });
          }
        }
      }),
  ),
  attachments: z
    .array(z.looseObject({ id: z.string(), name: z.string(), mime: z.string(), size: z.number() }))
    .optional(),
});

/** Keys of the projects saved under `<home>/projects` (folders with a state.json). */
export function listSavedKeys(home: string): string[] {
  const dir = join(home, 'projects');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, 'state.json')))
    .map((e) => e.name)
    .sort();
}

export class ProjectFiles {
  readonly blobDir: string;
  readonly #dir: string;
  readonly #file: string;
  #timer: NodeJS.Timeout | undefined;
  #get: (() => SavedProject) | undefined;
  #failures = 0;
  readonly #onError: (err: unknown) => void;

  readonly #home: string;
  #dirsMade = false;

  constructor(home: string, key: string, opts: { onError?: (err: unknown) => void } = {}) {
    this.#onError =
      opts.onError ?? ((err) => console.error('[asyncPrompts] could not save project state:', err));
    this.#home = home;
    this.#dir = join(home, 'projects', key);
    this.blobDir = join(this.#dir, 'blobs');
    this.#file = join(this.#dir, 'state.json');
    // Leftovers of a crashed writer; ours is reused (and overwritten) by pid.
    const mine = `state.json.tmp-${process.pid}`;
    for (const f of existsSync(this.#dir) ? readdirSync(this.#dir) : []) {
      if (f.startsWith('state.json.tmp-') && f !== mine)
        rmSync(join(this.#dir, f), { force: true });
    }
  }

  /** Make the project's folders (0700), once, before the first write into them. */
  ensureDirs(): void {
    if (this.#dirsMade && existsSync(this.blobDir)) return;
    privateDir(this.#home);
    privateDir(join(this.#home, 'projects'));
    privateDir(this.#dir);
    privateDir(this.blobDir);
    this.#dirsMade = true;
  }

  /** Never throws and never modifies the file: a bad file is reported, kept as is. */
  load(): { state?: SavedProject; error?: string } {
    let text: string;
    try {
      text = readFileSync(this.#file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
      return { error: `Cannot read ${this.#file}: ${(err as Error).message}` };
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (err) {
      return { error: `${this.#file} is not valid JSON: ${(err as Error).message}` };
    }
    const d = data as Partial<Omit<SavedProject, 'schema'> & { schema: number }> | null;
    if (!d || typeof d !== 'object' || (d.schema !== 1 && d.schema !== 2)) {
      return { error: `${this.#file} has unsupported schema ${JSON.stringify(d?.schema)}` };
    }
    if (!Array.isArray(d.items) || typeof d.seq !== 'number' || typeof d.path !== 'string') {
      return { error: `${this.#file} is missing items, seq or path` };
    }
    const shape = savedShape.safeParse(d);
    if (!shape.success) {
      const issue = shape.error.issues[0];
      const where = issue ? ` at ${issue.path.join('.') || '(top)'}: ${issue.message}` : '';
      return { error: `${this.#file} has malformed cards${where}` };
    }
    return { state: { ...d, schema: 1, attachments: d.attachments ?? [] } as SavedProject };
  }

  /**
   * Writes `get()` after `delayMs` of quiet; each call restarts the wait.
   * A failed write is reported to `onError` and retried with backoff; the
   * pending state is kept until a write succeeds.
   */
  scheduleSave(get: () => SavedProject, delayMs = 200): void {
    this.#get = get;
    this.#arm(delayMs);
  }

  #arm(delayMs: number): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      try {
        this.flush();
      } catch (err) {
        this.#onError(err);
      }
    }, delayMs);
    this.#timer.unref();
  }

  /** Writes now if a save is pending. Synchronous, for exit paths; throws on failure and keeps the pending state. */
  flush(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#get) return;
    try {
      this.#write(this.#get());
    } catch (err) {
      this.#arm(RETRY_MS[Math.min(this.#failures++, RETRY_MS.length - 1)] as number);
      throw err;
    }
    this.#get = undefined;
    this.#failures = 0;
  }

  /** Delete the project's folder, cards and images, for good. A pending save is dropped. */
  remove(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#get = undefined;
    rmSync(this.#dir, { recursive: true, force: true });
    this.#dirsMade = false;
  }

  #write(state: SavedProject): void {
    const tmp = `${this.#file}.tmp-${process.pid}`;
    try {
      this.ensureDirs();
      const fd = openSync(tmp, 'w', 0o600);
      try {
        // Older hubs must refuse files with structured forms instead of adopting their cards.
        const disk = state.items.some((item) => item.form) ? { ...state, schema: 2 } : state;
        writeFileSync(fd, JSON.stringify(disk));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.#file);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // keep the original error
      }
      throw err;
    }
  }
}
