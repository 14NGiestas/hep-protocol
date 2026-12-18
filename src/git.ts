import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

/** Estado de um arquivo em relação ao Git. Para anexos HEP, "clean" é o único
 *  estado aceito: o arquivo precisa estar commitado no HEAD e sem modificações
 *  (mais estrito que a inclusão de arquivos rastreados do Nix: dirty/uncommitted
 *  também reproduz diferente num clone). */
export interface GitFileState {
  status: "clean" | "dirty" | "untracked" | "outside-git" | "missing" | "git-error";
  tracked: boolean;
  clean: boolean;
  repoRoot?: string;
  /** Identidade do repo: remote.origin.url, ou basename do root se não houver remote. */
  repoId?: string;
  /** Caminho relativo à raiz do repo (formato POSIX). */
  repoPath?: string;
  error?: string;
}

function runGit(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return {
    status: typeof r.status === "number" ? r.status : null,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

function findRepoRoot(absPath: string): string | undefined {
  let dir = dirname(absPath);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function repoIdOf(root: string): string {
  const r = runGit(root, ["config", "--get", "remote.origin.url"]);
  return (r.status === 0 ? r.stdout.trim() : "") || basename(root);
}

/** Batch version: groups paths by repo root and runs git once per root
 *  (ls-files + diff HEAD + config), instead of 3-4 spawns per file. */
export function gitFileStates(paths: string[]): GitFileState[] {
  const results: GitFileState[] = new Array(paths.length);
  const groups = new Map<string, { root: string; items: { i: number; abs: string }[] }>();
  for (let i = 0; i < paths.length; i++) {
    const abs = resolve(paths[i]);
    if (!existsSync(abs)) {
      results[i] = { status: "missing", tracked: false, clean: false, error: "file does not exist" };
      continue;
    }
    const root = findRepoRoot(abs);
    if (!root) {
      results[i] = { status: "outside-git", tracked: false, clean: false, error: "not a git repository" };
      continue;
    }
    const rel = relative(root, abs).split(sep).join("/");
    if (!rel || rel.startsWith("..")) {
      results[i] = { status: "outside-git", tracked: false, clean: false, error: "path is outside repository root" };
      continue;
    }
    let g = groups.get(root);
    if (!g) { g = { root, items: [] }; groups.set(root, g); }
    g.items.push({ i, abs });
  }

  for (const { root, items } of groups.values()) {
    const repoId = repoIdOf(root);
    const ls = runGit(root, ["ls-files", "-z"]);
    const tracked = new Set((ls.status === 0 ? ls.stdout : "").split("\0").filter(Boolean));
    const diff = runGit(root, ["diff", "--no-ext-diff", "--name-only", "-z", "HEAD", "--"]);
    const noHead = diff.status !== 0;
    const dirty = new Set(noHead ? [] : diff.stdout.split("\0").filter(Boolean));
    for (const { i, abs } of items) {
      const repoPath = relative(root, abs).split(sep).join("/");
      const base = { repoRoot: root, repoId, repoPath };
      if (!tracked.has(repoPath)) {
        results[i] = { ...base, status: "untracked", tracked: false, clean: false };
      } else if (noHead || dirty.has(repoPath)) {
        results[i] = { ...base, status: "dirty", tracked: true, clean: false, error: noHead ? "not committed in HEAD" : "differs from HEAD (staged or working tree)" };
      } else {
        results[i] = { ...base, status: "clean", tracked: true, clean: true };
      }
    }
  }
  return results;
}

export function gitFileState(path: string): GitFileState {
  return gitFileStates([path])[0];
}
