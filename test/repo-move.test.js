// repo_move: localização de anexos quando um repo/arquivos mudam de lugar.
// append-only como commit_alias; não altera pointers antigos.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HEP } from "../dist/index.js";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" });
}

test("repo_move resolve paths por prefixo/exato, from_url e em cadeia", () => {
  const h = new HEP(join(mkdtempSync(join(tmpdir(), "hep-move-")), "registry.jsonl"));
  h.recordRepoMove("cheesyham", "dissertation", {
    fromUrl: "git@example:org/cheesyham.git",
    toUrl: "git@example:org/dissertation.git",
    paths: [
      { from: "scripts/", to: "scripts/" },
      { from: "docs/tese/exps/", to: "exps/" },
      { from: "data/x.csv", to: "moved/x.csv" },
    ],
    reason: "split do repo",
  });
  h.recordRepoMove("dissertation", "archive", {
    paths: [{ from: "exps/", to: "old_exps/" }],
    reason: "arquivamento",
  });

  const a = h.resolveAttachmentLocation("scripts/fig.py", { repo: "cheesyham" });
  assert.equal(a.moved, true);
  assert.equal(a.original_repo, "cheesyham");
  assert.equal(a.repo, "archive");
  assert.equal(a.path, "scripts/fig.py");
  assert.equal(a.chain.length, 3);
  assert.equal(a.repo_url, undefined, "último move não tem url");

  const b = h.resolveAttachmentLocation("docs/tese/exps/hyp/H01/HYPOTHESIS.md", { repo: "cheesyham" });
  assert.equal(b.path, "old_exps/hyp/H01/HYPOTHESIS.md");

  const c = h.resolveAttachmentLocation({ path: "data/x.csv", repo: "cheesyham" });
  assert.equal(c.path, "moved/x.csv");
  assert.equal(c.repo, "archive");

  // repo recognizado pela URL antiga também entra no move
  const d = h.resolveAttachmentLocation({ path: "scripts/z.py", repo: "git@example:org/cheesyham.git" });
  assert.equal(d.path, "scripts/z.py");
  assert.equal(d.repo, "archive");

  // sem repo inicial não há como aplicar o move
  const u = h.resolveAttachmentLocation("scripts/fig.py");
  assert.equal(u.moved, false);
  assert.equal(u.path, "scripts/fig.py");

  assert.equal(h.listRepoMoves().length, 2);
  assert.equal(h.verify().ok, true);
  assert.throws(() => h.recordRepoMove("x", "x"), /identity/);
  assert.throws(() => h.recordRepoMove("", "y"), /requires/);
});

test("inspect mostra a localização resolvida do anexo (location) e o estado git", () => {
  const dir = mkdtempSync(join(tmpdir(), "hep-move-insp-"));
  const f = join(dir, "data.txt");
  writeFileSync(f, "data");
  git(dir, "init", "-q");
  git(dir, "add", "data.txt");
  git(dir, "commit", "-q", "-m", "data");

  const h = new HEP(join(dir, "registry.jsonl"));
  const id = h.propose("h", 0.5);
  h.attachEvidence(id, "analysis", "supports", 0.5, 0.8, "r", "s", true, null, "", undefined, [f]);

  const repoId = h.inspect().attachments[0].repo;
  assert.ok(repoId, "pointer novo carrega repo");
  assert.equal(h.inspect().attachments[0].location.moved, false);

  h.recordRepoMove(repoId, "new-repo", { paths: [{ from: f, to: f }], toUrl: "git@example:org/new.git" });
  const r = h.inspect();
  assert.equal(r.attachments[0].location.moved, true);
  assert.equal(r.attachments[0].location.repo, "new-repo");
  assert.equal(r.attachments[0].location.repo_url, "git@example:org/new.git");
  assert.equal(r.attachments[0].current.status, "ok");
  assert.equal(r.attachments[0].current.git.status, "clean");
  assert.equal(h.resolveAttachmentLocation(f, { repo: repoId }).repo, "new-repo");
  assert.equal(h.checkAttachments().ok, true);
});

test("CLI repo-move, list e resolve-attachment", () => {
  const reg = join(mkdtempSync(join(tmpdir(), "hep-move-cli-")), "registry.jsonl");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, "repo-move", ...args, "--registry", reg], { encoding: "utf8" });
  const out = run("--from-repo", "a", "--to-repo", "b", "--path-map", "scripts/=src/");
  assert.match(out, /recorded repo move a -> b/);
  assert.match(run("--list"), /a -> b paths=scripts\/=>src\//);
  const res = execFileSync(process.execPath, [cli, "resolve-attachment", "scripts/x.py", "--repo", "a", "--registry", reg], { encoding: "utf8" });
  assert.match(res, /scripts\/x\.py \[a\] -> src\/x\.py \[b\]/);
});
