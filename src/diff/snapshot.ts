// SPDX-License-Identifier: Apache-2.0
// A `Git` for hosts that cannot clone: built from source tarballs of the
// three commits a review needs (merge base, base, head), for example ones
// fetched through an API that hands out GitHub tarballs and nothing else.
//
// How: each tarball is unpacked by our own tar reader into a private folder
// (regular files, folders and symlinks only; no absolute paths, no "..", and
// nothing is ever written through a symlink), then committed into a private
// bare repository with a fixed identity. The merge base is the parent of both
// the base and the head commit, so `git merge-base` and `git diff` behave as
// on a clone. Blob ids are content hashes and match GitHub's; commit ids do
// not, so this Git maps the real commit ids it was given to its local ones and
// back. Everything else is the ordinary createGit over that repository.
import { execFile } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";
import { gunzipSync } from "node:zlib";
import { createGit, type Git } from "./git.js";

/** Limits for one tarball (after gunzip). */
export const SNAPSHOT_LIMITS = {
  maxBytes: 512 * 1024 * 1024,
  maxEntries: 200_000,
  maxPathBytes: 4096,
};

const SHA_RE = /^[0-9a-f]{40}$/;

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotError";
  }
}

interface TarEntry {
  path: string;
  type: "file" | "dir" | "symlink";
  mode: number;
  data: Buffer;
  linkTarget: string;
}

function cstr(b: Buffer, off: number, len: number): string {
  const s = b.subarray(off, off + len);
  const z = s.indexOf(0);
  return (z < 0 ? s : s.subarray(0, z)).toString("utf8");
}

function octal(b: Buffer, off: number, len: number): number {
  const s = cstr(b, off, len).trim();
  if (s === "") return 0;
  if (!/^[0-7]+$/.test(s)) throw new SnapshotError("tar: bad number field");
  return parseInt(s, 8);
}

function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const sp = data.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(data.subarray(i, sp).toString("ascii"), 10);
    if (!Number.isInteger(len) || len <= 0 || i + len > data.length)
      throw new SnapshotError("tar: bad pax record");
    const rec = data.subarray(sp + 1, i + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Read a (gunzipped) ustar/pax/GNU tar stream. Exported for tests. */
export function readTar(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let off = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: Record<string, string> = {};
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const size = octal(h, 124, 12);
    const typeflag = String.fromCharCode(h[156] ?? 0x30);
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new SnapshotError("tar: truncated");
    const data = tar.subarray(dataStart, dataEnd);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (typeflag === "g") continue; // global pax header (git archive's commit id)
    if (typeflag === "x") {
      pax = paxRecords(data);
      continue;
    }
    if (typeflag === "L") {
      longName = cstr(data, 0, data.length);
      continue;
    }
    if (typeflag === "K") {
      longLink = cstr(data, 0, data.length);
      continue;
    }
    const prefix = cstr(h, 345, 155);
    const name = cstr(h, 0, 100);
    const path =
      pax["path"] ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    const linkTarget = pax["linkpath"] ?? longLink ?? cstr(h, 157, 100);
    pax = {};
    longName = null;
    longLink = null;
    let type: TarEntry["type"] | null = null;
    if (typeflag === "0" || typeflag === "\0" || typeflag === "7")
      type = "file";
    else if (typeflag === "5") type = "dir";
    else if (typeflag === "2") type = "symlink";
    if (!type) continue; // hard links, devices, fifos: never written
    entries.push({ path, type, mode: octal(h, 100, 8), data, linkTarget });
    if (entries.length > SNAPSHOT_LIMITS.maxEntries)
      throw new SnapshotError("tar: too many entries");
  }
  return entries;
}

/** The entry's path inside the snapshot, after dropping `strip` leading parts; null to skip. */
function safeRelPath(raw: string, strip: number): string | null {
  if (Buffer.byteLength(raw) > SNAPSHOT_LIMITS.maxPathBytes)
    throw new SnapshotError("tar: path too long");
  if (raw.includes("\0") || raw.includes("\\"))
    throw new SnapshotError("tar: bad path");
  if (raw.startsWith("/")) throw new SnapshotError("tar: absolute path");
  const parts = raw.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.some((p) => p === ".."))
    throw new SnapshotError("tar: path with ..");
  const rest = parts.slice(strip);
  if (rest.length === 0) return null;
  if (rest[0] === ".git") return null; // never a repository inside the snapshot
  return rest.join("/");
}

/** Refuse when any existing parent component of `rel` under `root` is not a real folder. */
function assertNoSymlinkParent(root: string, rel: string): void {
  const parts = rel.split("/");
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return; // the rest does not exist yet; mkdir creates real folders
    }
    if (!st.isDirectory() || st.isSymbolicLink())
      throw new SnapshotError("tar: a path runs through a symlink or file");
  }
}

/**
 * Unpack a GitHub source tarball (gzip) into `dest`, dropping its single top
 * folder. Exported for tests.
 */
export function unpackTarball(gz: Buffer, dest: string): number {
  const tar = gunzipSync(gz, { maxOutputLength: SNAPSHOT_LIMITS.maxBytes });
  let n = 0;
  for (const e of readTar(tar)) {
    const rel = safeRelPath(e.path, 1);
    if (rel === null) continue;
    assertNoSymlinkParent(dest, rel);
    const target = join(dest, rel);
    if (e.type === "dir") {
      mkdirSync(target, { recursive: true, mode: 0o700 });
      continue;
    }
    mkdirSync(posix.dirname(target), { recursive: true, mode: 0o700 });
    try {
      lstatSync(target);
      throw new SnapshotError("tar: duplicate entry");
    } catch (err) {
      if (err instanceof SnapshotError) throw err;
    }
    if (e.type === "symlink") {
      // Kept as a symlink so git records it as one; never followed here.
      symlinkSync(e.linkTarget, target);
    } else {
      writeFileSync(target, e.data, { mode: 0o600, flag: "wx" });
      chmodSync(target, e.mode & 0o111 ? 0o700 : 0o600);
    }
    n++;
  }
  return n;
}

function git(
  gitDir: string,
  args: string[],
  env: Record<string, string>,
  cwd?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [`--git-dir=${gitDir}`, ...args],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "sic-code-reviewer",
          GIT_AUTHOR_EMAIL: "snapshot@invalid",
          GIT_COMMITTER_NAME: "sic-code-reviewer",
          GIT_COMMITTER_EMAIL: "snapshot@invalid",
          GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
          GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
          ...env,
        },
        ...(cwd ? { cwd } : {}),
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new SnapshotError(
              `git ${args[0]} failed: ${String(stderr).trim().slice(0, 300)}`,
            ),
          );
        else resolve(String(stdout).trim());
      },
    );
  });
}

export interface SnapshotInput {
  /** Real commit ids. `base` may equal `mergeBase` (a PR on an unmoved base). */
  mergeBase: string;
  base: string;
  head: string;
  /** gzip tarball bytes for each distinct commit id above. */
  tarballs: Record<string, Buffer>;
}

export interface SnapshotGit extends Git {
  /** The private folder holding the repository and the unpacked trees. */
  root: string;
  dispose(): void;
}

/** Build the snapshot repository under a fresh private folder in `workRoot`. */
export async function createSnapshotGit(
  input: SnapshotInput,
  workRoot: string,
): Promise<SnapshotGit> {
  for (const s of [input.mergeBase, input.base, input.head])
    if (!SHA_RE.test(s))
      throw new SnapshotError("snapshot: commit ids must be 40-hex");
  const root = mkdtempSync(join(workRoot, "sic-snapshot-"));
  try {
    const gitDir = join(root, "repo.git");
    await git(gitDir, ["init", "--bare", "--quiet"], {});
    const local = new Map<string, string>();
    const commit = async (real: string, parent: string | null) => {
      const known = local.get(real);
      if (known) return known;
      const gz = input.tarballs[real];
      if (!gz) throw new SnapshotError(`snapshot: no tarball for ${real}`);
      const tree = join(root, `tree-${real}`);
      mkdirSync(tree, { mode: 0o700 });
      unpackTarball(gz, tree);
      const env = {
        GIT_INDEX_FILE: join(root, `index-${real}`),
        GIT_WORK_TREE: tree,
      };
      await git(gitDir, ["add", "--all", "--force", "."], env, tree);
      const treeId = await git(gitDir, ["write-tree"], env);
      const args = ["commit-tree", treeId, "-m", `snapshot of ${real}`];
      if (parent) args.splice(2, 0, "-p", parent);
      const id = await git(gitDir, args, {});
      local.set(real, id);
      rmSync(tree, { recursive: true, force: true });
      return id;
    };
    const mb = await commit(input.mergeBase, null);
    await commit(input.base, mb);
    await commit(input.head, mb);
    const back = new Map([...local].map(([r, l]) => [l, r]));
    const toLocal = (sha: string): string => {
      const l = local.get(sha);
      if (!l) throw new SnapshotError("snapshot: unknown commit id");
      return l;
    };
    const inner = createGit(gitDir);
    return {
      root,
      dispose: () => rmSync(root, { recursive: true, force: true }),
      async mergeBase(a, b) {
        const l = await inner.mergeBase(toLocal(a), toLocal(b));
        const r = back.get(l);
        if (!r)
          throw new SnapshotError("snapshot: merge base outside the snapshot");
        return r;
      },
      diff: async (a, b) => inner.diff(toLocal(a), toLocal(b)),
      show: async (sha, path) => {
        const l = local.get(sha);
        return l ? inner.show(l, path) : null;
      },
      grep: async (sha, pattern, opts) => inner.grep(toLocal(sha), pattern, opts),
      lsTree: async (sha) => inner.lsTree(toLocal(sha)),
    };
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
}
