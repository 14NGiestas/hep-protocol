// commit_alias: histórico Git reescrito (filter-repo) sem editar os evidence
// antigos. O evento novo entra na hash chain; o payload original fica intocado.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HEP, parseFilterRepoCommitMap } from "../dist/index.js";

const sha = (c) => c.repeat(40);
const lines = (h) => readFileSync(h.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const fresh = () => new HEP(join(mkdtempSync(join(tmpdir(), "hep-alias-")), "registry.jsonl"));

test("commit_alias resolves old -> new and pruned commits, keeping evidence untouched", () => {
  const h = fresh();
  const old = sha("a");
  const oldPruned = sha("b");
  const neu = sha("c");
  const id = h.propose("h", 0.5);
  h.attachEvidence(id, "analysis", "supports", 0.5, 0.85, "evidence", "doc.md", true, null, old);

  const ev = h.recordCommitMap("cheesyham", [
    { old, new: neu },
    { old: oldPruned, new: null },
  ], { reason: "filter-repo", archive: "cheesyham-archive" });

  assert.equal(ev.type, "commit_alias");
  assert.equal(h.verify().ok, true);
  // o evento de evidence continua com o SHA original, byte a byte
  const evs = lines(h);
  assert.equal(evs[1].payload.commit, old);
  assert.equal(evs[2].type, "commit_alias");

  const r1 = h.resolveCommit(old);
  assert.equal(r1.status, "rewritten");
  assert.equal(r1.commit, neu);
  assert.deepEqual(r1.chain, [old, neu]);

  const r2 = h.resolveCommit(oldPruned);
  assert.equal(r2.status, "pruned");
  assert.equal(r2.commit, null);
  assert.equal(r2.archive, "cheesyham-archive");

  const r3 = h.resolveCommit(sha("d"));
  assert.equal(r3.status, "unmapped");
  assert.equal(r3.commit, sha("d"));
});

test("tampering with the alias event breaks the chain like any other event", () => {
  const h = fresh();
  const old = sha("a");
  const neu = sha("b");
  h.recordCommitMap("r", [{ old, new: neu }]);
  assert.equal(h.verify().ok, true);

  const evs = lines(h);
  evs[0].payload.map[0].new = sha("c");
  writeFileSync(h.path, evs.map((e) => JSON.stringify(e)).join("\n") + "\n");
  assert.equal(h.verify().ok, false, "mudar o mapa tem de quebrar o hash");
  assert.equal(h.verify().badSeq, 1);
});

test("aliases chain across rewrites; duplicates and cycles are rejected/detected", () => {
  const h = fresh();
  const a = sha("a"), b = sha("b"), c = sha("c");
  h.recordCommitMap("r", [{ old: a, new: b }]);
  h.recordCommitMap("r", [{ old: b, new: c }]);
  const r = h.resolveCommit(a);
  assert.equal(r.status, "rewritten");
  assert.equal(r.commit, c);
  assert.deepEqual(r.chain, [a, b, c]);
  assert.equal(h.checkCommitAliases().ok, true);

  assert.throws(() => h.recordCommitMap("r", [{ old: a, new: c }]), /already mapped/);
  assert.throws(() => h.recordCommitMap("fresh-repo", [{ old: a, new: b }, { old: a, new: c }]), /duplicate old/);

  // ciclo: a -> b ja existe; b -> a num repo separado? no mesmo repo criando x<->y
  const x = sha("1"), y = sha("2");
  h.recordCommitMap("r", [{ old: x, new: y }, { old: y, new: x }]);
  assert.throws(() => h.resolveCommit(x), /cycle/);
  const chk = h.checkCommitAliases();
  assert.equal(chk.ok, false);
  assert.ok(chk.errors.some((e) => /cycle/.test(e)));
});

test("repo scoping: same old SHA can map differently per repo; no repo is ambiguous", () => {
  const h = fresh();
  const old = sha("a");
  const n1 = sha("b"), n2 = sha("c");
  h.recordCommitMap("repo1", [{ old, new: n1 }]);
  h.recordCommitMap("repo2", [{ old, new: n2 }]);
  assert.equal(h.resolveCommit(old, { repo: "repo1" }).commit, n1);
  assert.equal(h.resolveCommit(old, { repo: "repo2" }).commit, n2);
  assert.throws(() => h.resolveCommit(old), /ambiguous/);
  assert.equal(h.checkCommitAliases().ok, true);
});

test("validation rejects malformed mappings", () => {
  const h = fresh();
  const a = sha("a"), b = sha("b");
  assert.throws(() => h.recordCommitMap("", [{ old: a, new: b }]), /--repo/);
  assert.throws(() => h.recordCommitMap("r", []), /at least one/);
  assert.throws(() => h.recordCommitMap("r", [{ old: "xyz", new: b }]), /invalid old/);
  assert.throws(() => h.recordCommitMap("r", [{ old: a, new: "xyz" }]), /invalid new/);
  assert.throws(() => h.recordCommitMap("r", [{ old: a, new: a }]), /identity/);
  assert.throws(() => h.recordCommitMap("r", [{ old: a, new: null, status: "rewritten" }]), /cannot have status/);
  assert.throws(() => h.recordCommitMap("r", [{ old: a, new: b, status: "pruned" }]), /cannot have status/);
});

test("parseFilterRepoCommitMap reads filter-repo format, including pruned zeros and unchanged", () => {
  const dir = mkdtempSync(join(tmpdir(), "hep-fr-"));
  const file = join(dir, "commit-map");
  const a = sha("a"), b = sha("b"), c = sha("c"), d = sha("d");
  writeFileSync(file, [
    "old                                      new",
    `${a} ${b}`,
    `${c} ${"0".repeat(40)}`,
    `${d} ${d}`,
  ].join("\n") + "\n");
  const map = parseFilterRepoCommitMap(file);
  assert.equal(map.length, 2);
  assert.deepEqual(map[0], { old: a, new: b, status: "rewritten" });
  assert.deepEqual(map[1], { old: c, new: null, status: "pruned" });

  const h = fresh();
  h.recordCommitMap("r", map);
  assert.equal(h.resolveCommit(a).commit, b);
  assert.equal(h.resolveCommit(c).status, "pruned");
  assert.equal(h.resolveCommit(d).status, "unmapped", "unchanged mapping is unnecessary");
});

test("getHypothesis --resolve-commits adds commit_resolved without touching recorded commit", () => {
  const h = fresh();
  const old = sha("a"), neu = sha("b");
  const id = h.propose("h", 0.5);
  h.attachEvidence(id, "analysis", "supports", 0.5, 0.85, "e", "doc.md", true, null, old);
  h.recordCommitMap("r", [{ old, new: neu }]);

  const raw = h.getHypothesis(id);
  assert.equal(raw.evidence[0].commit, old);
  assert.equal(raw.evidence[0].commit_resolved, undefined);

  const res = h.getHypothesis(id, { resolveCommits: true, repo: "r" });
  assert.equal(res.evidence[0].commit, old);
  assert.equal(res.evidence[0].commit_resolved.commit, neu);
  assert.equal(res.evidence[0].commit_resolved.status, "rewritten");
});

test("CLI: commit-map, resolve-commit, check-commits, get --resolve-commits", () => {
  const dir = mkdtempSync(join(tmpdir(), "hep-cli-alias-"));
  const reg = join(dir, "registry.jsonl");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const old = sha("a"), neu = sha("b");
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" });

  const out = run("commit-map", "--registry", reg, "--repo", "r", "--map", `${old}=${neu}`, "--reason", "rewrite");
  assert.match(out, /recorded 1 commit mapping/);
  assert.match(run("resolve-commit", old, "--registry", reg), new RegExp(`${old} -> ${neu}`));
  assert.match(run("check-commits", "--registry", reg), /checked 1 commit mapping\(s\)[\s\S]*commit aliases ok/);
  assert.match(run("commit-map", "--list", "--registry", reg), /repo=r mappings=1/);
  assert.match(run("commit-map", "--list", "--json", "--registry", reg), new RegExp(old));
});
