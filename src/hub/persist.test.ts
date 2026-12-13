import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttachmentStore } from '../core/attachments.js';
import { listSavedKeys, ProjectFiles, projectKey, type SavedProject } from './persist.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const mode = (p: string) => statSync(p).mode & 0o777;
const project = (over: Partial<SavedProject> = {}): SavedProject => ({
  schema: 1,
  seq: 3,
  items: [],
  path: '/work/demo',
  attachments: [],
  ...over,
});

/** A minimal well-formed saved card. */
const card = () => ({
  id: 'c',
  kind: 'question',
  title: 'Q?',
  thread: [{ id: 'm', seq: 1, author: 'agent', event: 'post', at: 1 }],
  resolution: { state: 'open' },
  optionsVersion: 1,
  createdAt: 1,
  updatedAt: 1,
  version: 1,
});

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ap-persist-'));
});
afterEach(() => vi.useRealTimers());

describe('projectKey', () => {
  it('is the first 16 hex chars of sha256', () => {
    expect(projectKey('/work/demo')).toMatch(/^[0-9a-f]{16}$/);
    expect(projectKey('/work/demo')).toBe(projectKey('/work/demo'));
    expect(projectKey('/work/demo')).not.toBe(projectKey('/work/other'));
  });
});

describe('ProjectFiles', () => {
  it('round-trips a project, dir 0700 and files 0600', () => {
    // A permissive pre-existing home must be tightened, not trusted.
    mkdirSync(join(home, 'x'), { mode: 0o755 });
    const files = new ProjectFiles(join(home, 'x'), 'abc');
    const saved = project();
    files.scheduleSave(() => saved);
    files.flush();
    expect(new ProjectFiles(join(home, 'x'), 'abc').load()).toEqual({ state: saved });
    const projectDir = join(home, 'x', 'projects', 'abc');
    expect(mode(join(home, 'x'))).toBe(0o700);
    expect(mode(projectDir)).toBe(0o700);
    expect(mode(files.blobDir)).toBe(0o700);
    expect(mode(join(projectDir, 'state.json'))).toBe(0o600);
  });

  it('loads nothing, without error, for a new project, and makes no folder for it', () => {
    expect(new ProjectFiles(home, 'new').load()).toEqual({});
    expect(existsSync(join(home, 'projects'))).toBe(false);
  });

  it('schema 1 with malformed cards is refused and untouched', () => {
    const files = new ProjectFiles(home, 'abc');
    files.ensureDirs();
    const file = join(home, 'projects', 'abc', 'state.json');
    for (const items of [
      [{ id: 'x' }], // no kind, title, thread…
      [{ ...card(), thread: 'nope' }],
      [{ ...card(), thread: [{ id: 'm', seq: 'one', author: 'agent', event: 'post', at: 1 }] }],
      [{ ...card(), kind: 'poem' }],
      ['not an item'],
    ]) {
      writeFileSync(file, JSON.stringify({ ...project(), items }));
      const before = readFileSync(file);
      const r = new ProjectFiles(home, 'abc').load();
      expect(r.state).toBeUndefined();
      expect(r.error).toMatch(/malformed cards/);
      expect(readFileSync(file).equals(before)).toBe(true);
    }
    // The same card, well formed, loads (fields it doesn't check are kept).
    writeFileSync(file, JSON.stringify({ ...project(), items: [{ ...card(), extra: 1 }] }));
    expect(new ProjectFiles(home, 'abc').load().state?.items[0]).toMatchObject({ extra: 1 });
  });

  it('a summarized card and a pending request survive save and restore', () => {
    const summarized = {
      ...card(),
      thread: [
        { id: 'm1', seq: 1, author: 'agent', event: 'post', at: 1 },
        {
          id: 'm2',
          seq: 2,
          author: 'human',
          event: 'summarize_request',
          at: 2,
          summaryMode: 'delete',
          delivery: 'delivered',
        },
        {
          id: 'm3',
          seq: 3,
          author: 'agent',
          event: 'summary',
          at: 3,
          text: 'S',
          summaryMode: 'delete',
          throughSeq: 2,
        },
        {
          id: 'm4',
          seq: 4,
          author: 'human',
          event: 'summarize_request',
          at: 4,
          summaryMode: 'fold',
          delivery: 'pending',
        },
      ],
    };
    const saved = project({ seq: 4, items: [summarized as never] });
    const files = new ProjectFiles(home, 'sum');
    files.scheduleSave(() => saved);
    files.flush();
    expect(new ProjectFiles(home, 'sum').load()).toEqual({ state: saved });
  });

  it('a crash between temp write and rename leaves the old state.json readable', () => {
    const files = new ProjectFiles(home, 'abc');
    const saved = project();
    files.scheduleSave(() => saved);
    files.flush();
    writeFileSync(join(home, 'projects', 'abc', 'state.json.tmp-999'), '{"half');
    expect(new ProjectFiles(home, 'abc').load()).toEqual({ state: saved });
  });

  it('corrupt JSON returns error and leaves the file byte-identical', () => {
    const files = new ProjectFiles(home, 'abc');
    files.ensureDirs();
    const file = join(home, 'projects', 'abc', 'state.json');
    writeFileSync(file, '{"schema":1,');
    const before = readFileSync(file);
    const r = new ProjectFiles(home, 'abc').load();
    expect(r.state).toBeUndefined();
    expect(r.error).toMatch(/./);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('refuses an unknown schema and leaves the file untouched', () => {
    const files = new ProjectFiles(home, 'abc');
    files.ensureDirs();
    const file = join(home, 'projects', 'abc', 'state.json');
    writeFileSync(file, JSON.stringify({ ...project(), schema: 999 }));
    const before = readFileSync(file);
    const r = new ProjectFiles(home, 'abc').load();
    expect(r.state).toBeUndefined();
    expect(r.error).toMatch(/schema/);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('scheduleSave debounces: 5 calls within 200 ms produce 1 write', () => {
    vi.useFakeTimers();
    const files = new ProjectFiles(home, 'abc');
    const get = vi.fn(() => project());
    for (let i = 0; i < 5; i++) {
      files.scheduleSave(get);
      vi.advanceTimersByTime(40);
    }
    expect(get).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(get).toHaveBeenCalledTimes(1);
    expect(
      readdirSync(join(home, 'projects', 'abc')).filter((f) => f === 'state.json'),
    ).toHaveLength(1);
  });

  it('flush with nothing pending writes nothing; leaves no temp files', () => {
    const files = new ProjectFiles(home, 'abc');
    files.scheduleSave(() => project());
    files.flush();
    files.flush();
    expect(readdirSync(join(home, 'projects', 'abc')).sort()).toEqual(['blobs', 'state.json']);
  });

  it('attachment bytes survive a restart', async () => {
    const files = new ProjectFiles(home, 'abc');
    const store = new AttachmentStore({ dir: files.blobDir });
    const ref = store.add('shot.png', PNG);
    files.scheduleSave(() => project({ attachments: store.refs() }));
    files.flush();

    const again = new ProjectFiles(home, 'abc');
    const { state } = again.load();
    const restored = AttachmentStore.restore(again.blobDir, state!.attachments);
    expect([...(await restored.get(ref.id)!.read())]).toEqual([...PNG]);
  });

  it('a failed save is reported, not thrown; the pending state survives to a later flush', () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const files = new ProjectFiles(home, 'abc', { onError });
    // A file where the project's folder should be: every write fails.
    const dir = join(home, 'projects', 'abc');
    mkdirSync(join(home, 'projects'), { recursive: true });
    writeFileSync(dir, 'in the way');
    const saved = project({ seq: 9 });
    files.scheduleSave(() => saved);
    expect(() => vi.advanceTimersByTime(200)).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(() => files.flush()).toThrow();
    rmSync(dir);
    vi.advanceTimersByTime(5000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(new ProjectFiles(home, 'abc').load().state).toEqual(saved);
  });

  it('removes stale temp files from other pids on open, leaves state.json', () => {
    const files = new ProjectFiles(home, 'abc');
    files.scheduleSave(() => project());
    files.flush();
    const dir = join(home, 'projects', 'abc');
    writeFileSync(join(dir, 'state.json.tmp-1'), 'junk');
    new ProjectFiles(home, 'abc');
    expect(readdirSync(dir).sort()).toEqual(['blobs', 'state.json']);
  });

  it('a file missing items, seq or path is refused and untouched', () => {
    new ProjectFiles(home, 'abc').ensureDirs();
    const file = join(home, 'projects', 'abc', 'state.json');
    writeFileSync(file, JSON.stringify({ schema: 1, seq: 1 }));
    const r = new ProjectFiles(home, 'abc').load();
    expect(r.state).toBeUndefined();
    expect(r.error).toMatch(/missing/);
    expect(readFileSync(file, 'utf8')).toBe('{"schema":1,"seq":1}');
  });
});

describe('listSavedKeys and remove', () => {
  it('lists project dirs that have a state.json, nothing else', () => {
    const files = new ProjectFiles(home, 'aaaa');
    files.scheduleSave(() => project());
    files.flush();
    mkdirSync(join(home, 'projects', 'bbbb'), { recursive: true }); // no state.json
    writeFileSync(join(home, 'projects', 'stray.txt'), 'x');
    expect(listSavedKeys(home)).toEqual(['aaaa']);
    expect(listSavedKeys(join(home, 'nowhere'))).toEqual([]);
  });

  it('remove() deletes the project dir and cancels a pending save', () => {
    vi.useFakeTimers();
    const files = new ProjectFiles(home, 'aaaa');
    files.scheduleSave(() => project());
    files.flush();
    files.scheduleSave(() => project({ seq: 9 }));
    files.remove();
    vi.advanceTimersByTime(10_000);
    expect(existsSync(join(home, 'projects', 'aaaa'))).toBe(false);
  });
});
