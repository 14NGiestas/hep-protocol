// inspect: visão de auditoria completa e temporal (anexos, versões, commits,
// aliases, hipóteses). O inspect NÃO modifica nada no registry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HEP } from "../dist/index.js";

const sha = (c) => c.repeat(40);
const contentSha = (text) => createHash("sha256").update(text).digest("hex");

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "hep-inspect-"));
  const f1 = join(dir, "f1.txt");
  const f2 = join(dir, "f2.txt");
  const f3 = join(dir, "f3.txt");
  writeFileSync(f1, "v1");
  writeFileSync(f2, "will disappear");
  writeFileSync(f3, "untouched");
  git(dir, "init", "-q");
  git(dir, "add", "f1.txt", "f2.txt", "f3.txt");
  git(dir, "commit", "-q", "-m", "initial");
  const h = new HEP(join(dir, "registry.jsonl"));
  const id = h.propose("hyp under inspection", 0.5, "de-novo", [], undefined, "2026-01-01T00:00:00Z");
  const c1 = sha("a"), c2 = sha("b"), c1new = sha("c");
  h.attachEvidence(id, "analysis", "supports", 0.5, 0.7, "first evidence", "src1.log",
                   true, null, c1, "2026-01-02T00:00:00Z", [f1, f3]);
  writeFileSync(f1, "v2");
  git(dir, "add", "f1.txt");
  git(dir, "commit", "-q", "-m", "f1 v2");
  h.attachEvidence(id, "simulation", "supports", 0.7, 0.9, "second evidence", "src2.log",
                   true, null, c2, "2026-01-03T00:00:00Z", [f1, f2]);
  unlinkSync(f2);
  h.recordCommitMap("r", [{ old: c1, new: c1new }], { reason: "filter", ts: "2026-01-04T00:00:00Z" });
  return { dir, h, id, files: { f1, f2, f3 }, commits: { c1, c2, c1new } };
}

test("inspect reports attachments, versions, integrity and resolved commits", () => {
  const { h, id, files, commits } = setup();
  const r = h.inspect({ repo: "r" });

  assert.equal(r.chain.ok, true);
  assert.equal(r.commit_aliases.ok, true);
  assert.equal(r.cutoff.total_events, 4);
  assert.equal(r.cutoff.selected_events, 4);
  assert.ok(r.hypotheses[id]);
  assert.equal(r.hypotheses[id].evidence.length, 2);

  assert.equal(r.attachments_summary.pointers, 4);
  assert.equal(r.attachments_summary.unique_paths, 3);
  assert.equal(r.attachments_summary.unique_hashes, 4);
  assert.equal(r.attachments_summary.ok, 2, "f1 v2 + f3");
  assert.equal(r.attachments_summary.changed, 1, "f1 v1");
  assert.equal(r.attachments_summary.missing, 1, "f2 deleted");

  const f1v1 = r.attachments.find((a) => a.path === files.f1 && a.recorded.sha256 === contentSha("v1"));
  assert.equal(f1v1.current.status, "changed");
  assert.equal(f1v1.current.sha256, contentSha("v2"));
  assert.equal(r.attachment_versions[files.f1].length, 2);
  assert.deepEqual(r.attachment_versions[files.f1].map((v) => v.size), [2, 2]);

  const f2 = r.attachments.find((a) => a.path === files.f2);
  assert.equal(f2.current.status, "missing");
  assert.equal(f2.current.exists, false);

  const f3 = r.attachments.find((a) => a.path === files.f3);
  assert.equal(f3.current.status, "ok");
  assert.equal(f3.current.git.status, "clean");
  assert.equal(r.attachments_summary.git_clean, 3);
  assert.equal(r.attachments_summary.untracked, 0);
  assert.equal(r.attachments_summary.dirty, 0);

  // commit aliases resolvidos nos anexos e na lista de commits
  const first = r.attachments.find((a) => a.commit === commits.c1);
  assert.equal(first.commit_resolved.status, "rewritten");
  assert.equal(first.commit_resolved.commit, commits.c1new);
  const cref1 = r.commits.find((c) => c.sha === commits.c1);
  assert.equal(cref1.resolved.commit, commits.c1new);
  const cref2 = r.commits.find((c) => c.sha === commits.c2);
  assert.equal(cref2.resolved.status, "unmapped");

  // --hyp filtra hipóteses/anexos/eventos, sem quebrar a visão global da cadeia
  const one = h.inspect({ repo: "r", hyp: id });
  assert.deepEqual(Object.keys(one.hypotheses), [id]);
  assert.equal(one.attachments_summary.pointers, 4);
  assert.equal(one.events.every((e) => e.payload.hyp === id), true);
});

test("inspect --at-seq / --at-time replay the state at an earlier point", () => {
  const { h, files } = setup();

  // seq 2 = só a primeira evidence (f1 v1 + f3); f1 v2 e f2 são seq 3
  const past = h.inspect({ atSeq: 2, repo: "r" });
  assert.equal(past.cutoff.selected_events, 2);
  assert.equal(Object.values(past.hypotheses)[0].evidence.length, 1);
  assert.equal(past.attachments_summary.pointers, 2);
  assert.equal(past.attachment_versions[files.f1].length, 1);
  assert.equal(past.attachment_versions[files.f1][0].sha256, contentSha("v1"));
  assert.equal(past.attachments_summary.changed, 1, "f1 v1 diverge do arquivo atual");
  assert.equal(past.attachments_summary.ok, 1, "f3");
  assert.equal(past.commits.length, 1);
  assert.equal(past.commits[0].resolved.status, "unmapped", "alias é posterior ao corte");
  assert.equal(past.events.length, 2);

  // --at-time anterior à segunda evidence (2026-01-03): mesmo estado do seq 2
  const byTime = h.inspect({ atTime: "2026-01-02T12:00:00Z", repo: "r" });
  assert.equal(byTime.cutoff.selected_events, 2);
  assert.equal(byTime.attachments_summary.pointers, 2);

  // depois do alias (2026-01-04) o commit resolve
  const later = h.inspect({ atTime: "2026-01-04T00:00:00Z", repo: "r" });
  assert.equal(later.commits.find((c) => c.sha === sha("a")).resolved.commit, sha("c"));

  assert.throws(() => h.inspect({ atSeq: 99 }), /exceeds registry max seq/);
  assert.throws(() => h.inspect({ atSeq: 0 }), /positive integer/);
  assert.throws(() => h.inspect({ atTime: "not-a-date" }), /invalid --at-time/);
});

test("inspect report is JSON-serializable and CLI supports --json / human", () => {
  const { h, dir, id } = setup();
  const r = h.inspect({ repo: "r" });
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(r)));

  const reg = join(dir, "registry.jsonl");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, "inspect", ...args, "--registry", reg], { encoding: "utf8" });

  const json = JSON.parse(run("--json", "--repo", "r"));
  assert.equal(json.attachments_summary.pointers, 4);
  assert.equal(json.cutoff.total_events, 4);

  const human = run("--repo", "r");
  assert.match(human, /chain: ok/);
  assert.match(human, /attachments: 4 pointer\(s\).*ok=2 changed=1 missing=1/);
  assert.match(human, /hypotheses: 1/);
  assert.match(human, new RegExp(`seq=2\\s+${id}`));

  const at2 = JSON.parse(run("--json", "--at-seq", "2", "--repo", "r"));
  assert.equal(at2.cutoff.selected_events, 2);
  assert.equal(at2.attachments_summary.pointers, 2);
});
