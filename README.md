# hep-protocol

Auditable Hypothesis Evolution Protocol — JS port of arXiv:2607.09195v1 (Takahara & Mizoguchi).

Every hypothesis is a persistent object with a belief `P(H)`, lineage, and an append-only hash-chained log. Belief moves only by validated evidence. Verdicts are threshold-gated. All 7 paper tools are implemented.

## Install

```bash
npx --yes hep-protocol status          # no install, runs 0.1.0
npm i -g hep-protocol && hep status    # or global
npm i hep-protocol                     # as library
```

`@igpauli/hep` is the same package under your scope: `npx --yes @igpauli/hep status`.


## Tree (v0.1.2+)

ASCII DAG of any hash-chained registry — hypotheses *or* model checkpoints:

```bash
hep tree                                            # ./hep/registry.jsonl
hep tree --registry ckpt/registry.jsonl             # auto-detected flavor
hep tree --registry x.jsonl --type hep|ckpt         # force flavor
hep tree --no-color                                 # plain (also automatic when piped or NO_COLOR)
```

Node ids are colored deterministically (same id, same color, every run);
ckpt mode crowns the lowest-bpb node with ★. Shared children (e.g. a soup
with two parents) render once, with `↩ id (see above)` at the other parent.

## CLI

```bash
# propose
hep propose --statement "B-site size drives rock-salt order" --prior 0.45 --mechanism de-novo --testable "predicts ordering for Ba2FeMoO6"

# attach evidence — belief moves only if validated (simulation/experiment/analysis)
hep evidence --hyp hyp_abc123 --kind simulation --direction supports --prior 0.45 --updated 0.83 --rationale "DFT: -0.42eV/f.u." --source run.log

# evolve (paper §4.1 — requires parent has evidence or verdict)
hep refine --parent hyp_abc123 --statement "refined: size + covalency" --prior 0.58
hep merge --parents hyp_abc123,hyp_def456 --statement "merged governing rule" --prior 0.81

# verdict — enforced thresholds
hep transition --hyp hyp_abc123 --state supported   # requires P(H) ≥ 0.8
hep transition --hyp hyp_abc123 --state refuted     # requires P(H) ≤ 0.2
hep transition --hyp hyp_abc123 --state dormant

# read
hep status                 # table: hyp, state, belief, mechanism
hep list --json
hep get --hyp hyp_abc123 [--resolve-commits] [--repo cheesyham]
hep verify                 # checks hash chain: registry ok / BAD at seq N
hep attachments --check [--require-present]

# inspect / audit / time travel
hep inspect --registry hep/registry.jsonl [--hyp hyp_abc123] [--repo cheesyham] [--json]
hep inspect --at-seq 200   # replay the state as of event seq 200
hep inspect --at-time 2026-09-15T00:00:00Z --json
# shows hypotheses, every attachment pointer (recorded sha256/size vs current
# file status ok/changed/missing), attachment versions per path, commits with
# alias resolution, and the selected raw timeline events (--events).

# history rewrite: append-only commit aliases (evidence stays untouched)
hep commit-map --repo cheesyham --from-filter-repo .git/filter-repo/commit-map \
               --reason "git filter-repo (code-only)" --archive cheesyham-archive
hep commit-map --repo cheesyham --map <old>=<new> --map <old2>=pruned
hep commit-map --list [--repo cheesyham] [--json]
hep resolve-commit <sha> [--repo cheesyham] [--json]
hep check-commits

# attachments moved to another repo/path prefix (append-only repo_move)
hep repo-move --from-repo cheesyham --to-repo dissertation-ian-2026 \
              --path-map "docs/tese/exps/=exps/" --path-map "scripts/=scripts/" \
              --reason "split of thesis/code"
hep repo-move --list [--json]
hep resolve-attachment <path> [--repo cheesyham] [--json]
```

History rewrites (`git filter-repo`, split repos, remote changes) must not edit old
evidence: `commit-map` appends a `commit_alias` event inside the same hash chain;
`repo-move` appends a `repo_move` event mapping the old repo (and optional exact or
directory-prefix paths, e.g. `docs/tese/exps/=exps/`) to the new repo/path.
New attachment pointers also record `repo` (remote URL or repo root basename) and
`repo_path` (relative to the repo root). `inspect`/`resolve-attachment` show the
resolved `location` (repo + path + chain of moves). Old SHAs stay as the historical
record; `resolve-commit` / `inspect` / `get --resolve-commits` resolve them forward
(`old -> new` or `old -> pruned`). Pruned commits have `new: null` plus an optional
archive/reason pointer. The format `git filter-repo` writes
(`.git/filter-repo/commit-map`, all-zero `new` = pruned) can be imported directly
with `--from-filter-repo`.

**Strict attachments (Git):** `--file`/`files` only accepts files that are tracked,
committed at `HEAD`, and clean (`git diff HEAD` empty). Untracked, ignored, staged,
dirty, or outside-git files are rejected — stricter than Nix flakes (which include
tracked files with working-tree changes). This guarantees the pointer's `sha256`
is reproducible from a clone.

**Exception per file — `--reproducible-file`:** for generated outputs that cannot
be committed (e.g. large `.h5` files, PNG/PDF figures, logs), pass
`hep evidence ... --file tracked.py --reproducible-file out.h5` (or several of
each, in any order). Only the marked file gets `reproducible: true` and skips the
Git tracking requirement; `--file` entries stay strict. API:
`attachEvidence(..., [tracked, { path: "out.h5", reproducible: true }])`.
The pointer keeps `sha256`/`size` as a checksum for the regenerated output.

`attachments --check` behavior for a reproducible pointer:
- file present and matching -> counted in `verified`;
- file present and different -> `BAD ... (conteudo mudou)` (drift);
- file absent -> NOT a failure by default (clean clone need not contain generated
  outputs), but reported explicitly in `missingReproducible` and as `ABSENT ...
  sha256 NOT checked`; the CLI never claims those files were verified. With
  `--require-present` (API: `checkAttachments({ requirePresent: true })`) an absent
  reproducible file becomes `BAD ... (reproduzivel ausente (sha256 nao verificado))`
  and the check exits 1. `inspect` shows
  `MISSING(absent,reproducible;sha256-not-verified)` and
  `attachments_summary.missing_reproducible`.

`inspect` does not copy file contents: it reports the exact recorded `sha256` and
size for each version, compares them with the file on disk, checks Git state, and
lets you find the right bytes in the repo/git history/archive. It is read-only and
supports JSON.

Mechanisms: `de-novo` | `inspired-by` (provenance-only, gen 0) | `refine` (parent+1) | `merge` (max(parents)+1)  
Kinds: `simulation` `experiment` `literature` `derivation` `analysis`  
Directions: `supports` `refutes` `inconclusive`  
States: `proposed` `under_test` `supported` `refuted` `dormant`

## JS API

```ts
import { HEP } from "hep-protocol"; // or "@igpauli/hep"

const hep = new HEP(); // defaults to ./hep/registry.jsonl
const h1 = hep.propose("B-site size drives order", 0.45, "de-novo", [], "predicts ordering");
hep.attachEvidence(h1, "simulation", "supports", 0.45, 0.83, "DFT -0.42eV", "run.log", true);
hep.transition(h1, "supported");

const h2 = hep.refineHypothesis(h1, "size + covalency", 0.58);
const h3 = hep.mergeHypotheses([h1, h2], "governing rule", 0.81);

console.log(hep.status());
console.log(hep.verify()); // { ok: true }

// history rewrite (append-only)
hep.recordCommitMap("cheesyham", [{ old: oldSha, new: newSha }], { reason: "filter-repo" });
hep.resolveCommit(oldSha, { repo: "cheesyham" }); // { commit: newSha, status: "rewritten", ... }
hep.recordRepoMove("cheesyham", "dissertation-ian-2026", {
  paths: [{ from: "docs/tese/exps/", to: "exps/" }],
  reason: "split",
});
hep.resolveAttachmentLocation("docs/tese/exps/H01/a.md", { repo: "cheesyham" }); // -> exps/H01/a.md
const audit = hep.inspect({ repo: "cheesyham" });  // attachments + versions + git + commits + timeline
const past = hep.inspect({ atSeq: 200, repo: "cheesyham" }); // state as of seq 200
```

Registry is `hep/registry.jsonl` — append-only, `sha256(prev + stableStringify(payload))` with Python `json.dumps(sort_keys=True, ensure_ascii=True)` compat. Existing `hep.py` logs read verbatim.

## Why

Without HEP, hypotheses and belief updates stay buried in chat logs. HEP externalizes the hypothesis–test–evidence–belief cycle so both agent and human can audit how each belief moved and how each hypothesis descends.
