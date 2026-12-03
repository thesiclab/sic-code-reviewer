// SPDX-License-Identifier: Apache-2.0
// The snapshot Git: built from GitHub-style tarballs, it must answer like a
// clone (same merge base, byte-identical diff, same file text), and the tar
// reader must never write outside its folder.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSnapshotGit,
  readTar,
  SnapshotError,
  unpackTarball,
} from "../../src/diff/snapshot.js";
import { createGit } from "../../src/diff/git.js";
import { makeRepo, type FixtureRepo } from "../fixtures/repo.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function archive(repo: FixtureRepo, sha: string): Buffer {
  // GitHub's tarball endpoint serves `git archive` output with one top folder.
  const tar = execFileSync(
    "git",
    ["archive", "--format=tar", `--prefix=owner-repo-${sha.slice(0, 7)}/`, sha],
    { cwd: repo.dir, maxBuffer: 64 * 1024 * 1024 },
  );
  return gzipSync(tar);
}

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "sic-snap-test-"));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** A minimal tar writer for hostile archives. */
function tarOf(
  entries: {
    name: string;
    type?: string;
    body?: string;
    link?: string;
    mode?: number;
  }[],
): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100, "utf8");
    h.write(
      (e.mode ?? 0o644).toString(8).padStart(7, "0") + "\0",
      100,
      "ascii",
    );
    h.write("0000000\0", 108, "ascii");
    h.write("0000000\0", 116, "ascii");
    const body = Buffer.from(e.body ?? "", "utf8");
    h.write(body.length.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    h.write("00000000000\0", 136, "ascii");
    h.write(e.type ?? "0", 156, "ascii");
    if (e.link) h.write(e.link, 157, 100, "utf8");
    h.write("ustar\0" + "00", 257, "ascii");
    h.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

describe("snapshot Git answers like a clone", () => {
  it("merge base, diff, show, lsTree and grep match the real repository", async () => {
    const repo = makeRepo();
    cleanups.push(() => repo.cleanup());
    repo.write("src/a.ts", "export const a = 1;\n");
    repo.write("src/b.ts", "export function b() {\n  return 2;\n}\n");
    repo.write("run.sh", "#!/bin/sh\necho hi\n");
    repo.chmod("run.sh", 0o755);
    const mb = repo.commit("base");
    repo.git("checkout", "-q", "-b", "feature");
    repo.write("src/a.ts", "export const a = 3;\n");
    repo.git("mv", "src/b.ts", "src/b2.ts");
    repo.write("src/c.ts", "import { a } from './a';\nexport const c = a;\n");
    const head = repo.commit("feature");
    repo.git("checkout", "-q", "main");
    repo.write("README.md", "moved on\n");
    repo.write(".sic-code-reviewer.yml", "max-inline: 5\n");
    const base = repo.commit("main moves");

    const real = createGit(repo.dir);
    const snap = await createSnapshotGit(
      {
        mergeBase: mb,
        base,
        head,
        tarballs: {
          [mb]: archive(repo, mb),
          [base]: archive(repo, base),
          [head]: archive(repo, head),
        },
      },
      scratch(),
    );
    cleanups.push(() => snap.dispose());

    expect(await snap.mergeBase(base, head)).toBe(mb);
    expect(await snap.diff(mb, head)).toBe(await real.diff(mb, head));
    expect(await snap.show(base, ".sic-code-reviewer.yml")).toBe(
      "max-inline: 5\n",
    );
    expect(await snap.show(head, "src/c.ts")).toBe(
      await real.show(head, "src/c.ts"),
    );
    expect(await snap.show(head, "missing.ts")).toBeNull();
    expect(await snap.show("f".repeat(40), "src/a.ts")).toBeNull();
    expect((await snap.lsTree(head)).sort()).toEqual(
      (await real.lsTree(head)).sort(),
    );
    const opts = { word: true, fixed: true, maxCount: 10 };
    expect(await snap.grep(head, "a", opts)).toEqual(
      await real.grep(head, "a", opts),
    );
  });

  it("base may equal the merge base", async () => {
    const repo = makeRepo();
    cleanups.push(() => repo.cleanup());
    repo.write("x.txt", "1\n");
    const mb = repo.commit("one");
    repo.write("x.txt", "2\n");
    const head = repo.commit("two");
    const snap = await createSnapshotGit(
      {
        mergeBase: mb,
        base: mb,
        head,
        tarballs: { [mb]: archive(repo, mb), [head]: archive(repo, head) },
      },
      scratch(),
    );
    cleanups.push(() => snap.dispose());
    expect(await snap.mergeBase(mb, head)).toBe(mb);
    expect(await snap.diff(mb, head)).toContain("+2");
  });

  it("an unknown commit id (an earlier round) throws, so the newest-hunks hint is skipped", async () => {
    const repo = makeRepo();
    cleanups.push(() => repo.cleanup());
    repo.write("x.txt", "1\n");
    const mb = repo.commit("one");
    const snap = await createSnapshotGit(
      {
        mergeBase: mb,
        base: mb,
        head: mb,
        tarballs: { [mb]: archive(repo, mb) },
      },
      scratch(),
    );
    cleanups.push(() => snap.dispose());
    await expect(snap.diff("e".repeat(40), mb)).rejects.toThrow(SnapshotError);
  });

  it("refuses bad commit ids and a missing tarball", async () => {
    await expect(
      createSnapshotGit(
        {
          mergeBase: "HEAD",
          base: "a".repeat(40),
          head: "a".repeat(40),
          tarballs: {},
        },
        scratch(),
      ),
    ).rejects.toThrow(SnapshotError);
    await expect(
      createSnapshotGit(
        {
          mergeBase: "a".repeat(40),
          base: "a".repeat(40),
          head: "a".repeat(40),
          tarballs: {},
        },
        scratch(),
      ),
    ).rejects.toThrow(/no tarball/);
  });
});

describe("tar reader safety", () => {
  const unpack = (tar: Buffer) => {
    const d = scratch();
    const dest = join(d, "tree");
    execFileSync("mkdir", [dest]);
    return { d, dest, run: () => unpackTarball(gzipSync(tar), dest) };
  };

  it("refuses .. and absolute paths", () => {
    for (const name of [
      "top/../../evil.txt",
      "/etc/evil",
      "top/a/../../../x",
    ]) {
      const { run } = unpack(tarOf([{ name, body: "x" }]));
      expect(run).toThrow(SnapshotError);
    }
  });

  it("never writes through a symlink in the archive", () => {
    const { d, dest, run } = unpack(
      tarOf([
        { name: "top/link", type: "2", link: ".." },
        { name: "top/link/escaped.txt", body: "owned" },
      ]),
    );
    expect(run).toThrow(SnapshotError);
    expect(existsSync(join(d, "escaped.txt"))).toBe(false);
    expect(existsSync(join(dest, "..", "escaped.txt"))).toBe(false);
  });

  it("refuses a duplicate entry (a file replacing a symlink)", () => {
    const { run } = unpack(
      tarOf([
        { name: "top/f", type: "2", link: "/etc/passwd" },
        { name: "top/f", body: "x" },
      ]),
    );
    expect(run).toThrow(SnapshotError);
  });

  it("skips hard links, devices and a .git folder; keeps the exec bit", () => {
    const { dest, run } = unpack(
      tarOf([
        { name: "top/ok.txt", body: "fine" },
        { name: "top/run.sh", body: "#!/bin/sh\n", mode: 0o755 },
        { name: "top/hard", type: "1", link: "top/ok.txt" },
        { name: "top/dev", type: "3" },
        { name: "top/.git/config", body: "[core]\n" },
      ]),
    );
    expect(run()).toBe(2);
    expect(readFileSync(join(dest, "ok.txt"), "utf8")).toBe("fine");
    expect(existsSync(join(dest, "hard"))).toBe(false);
    expect(existsSync(join(dest, ".git"))).toBe(false);
    expect(
      execFileSync("stat", ["-c", "%a", join(dest, "run.sh")], {
        encoding: "utf8",
      }).trim(),
    ).toBe("700");
  });

  it("reads pax long paths", () => {
    const long = "top/" + "d/".repeat(70) + "file.txt";
    const pax = `${(long.length + 7 + String(long.length + 7).length).toString()} path=${long}\n`;
    // fix the length prefix to count itself
    let rec = pax;
    for (let i = 0; i < 3; i++) {
      const body = ` path=${long}\n`;
      let n = body.length + 1;
      while (String(n).length + body.length !== n)
        n = String(n).length + body.length;
      rec = `${n}${body}`;
    }
    const tar = tarOf([
      { name: "pax", type: "x", body: rec },
      { name: "short-name-ignored", body: "deep" },
    ]);
    const entries = readTar(tar);
    expect(entries[0]!.path).toBe(long);
  });
});
