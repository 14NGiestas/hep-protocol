/**
 * HEP — Hypothesis Evolution Protocol registry
 * Paper: arXiv:2607.09195v1 "Toward Auditable AI Scientists" — Takahara & Mizoguchi (2026-07-10)
 * §4 Methods faithful port + backward-compat with hep.py registry.jsonl
 *
 * Registry: append-only, event-sourced, hash-chained JSONL. Current state derived by replay.
 * Tools (paper §4.1): propose_hypothesis, refine_hypothesis, merge_hypotheses,
 *   attach_evidence, transition_hypothesis, list_hypotheses, get_hypothesis
 * Rules (paper §2 + §4.1): belief moves only by validated evidence; verdict thresholds
 *   supported >=0.8, refuted <=0.2; refine/merge require parent has evidence or verdict;
 *   inspired-by is provenance-only (generation 0, not descendant).
 */

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitFileState, gitFileStates, type GitFileState } from "./git.js";

export const VALID_STATES = new Set(["proposed", "under_test", "supported", "refuted", "dormant"] as const);
export const VALID_MECH = new Set(["de-novo", "inspired-by", "refine", "merge"] as const);
export const VALID_DIR = new Set(["supports", "refutes", "inconclusive"] as const);
export const VALID_KIND = new Set(["simulation", "experiment", "literature", "derivation", "analysis"] as const);

export type HEPState = string;
export type HEPMech = string;
export type HEPDir = string;

export interface HEPEvent { seq: number; prev: string; type: string; ts: string; payload: unknown; hash: string; v?: number; }
export interface HypRecord {
  statement: string; prior: number; mechanism: string; parents: string[];
  state: string; belief: number; evidence: unknown[]; generation: number;
  testable_observable?: string;
}

/** Append-only alias for a Git commit whose SHA changed (history rewrite/filter).
 *  The evidence events stay untouched: the alias is a NEW event whose hash is
 *  covered by the same chain, so rewriting history is itself auditable. */
export interface CommitMapping {
  old: string;
  /** Final SHA after the rewrite, or null when the commit was pruned. */
  new: string | null;
  status?: "rewritten" | "pruned";
  /** Where pruned/rewritten history can still be found (repo name, archive URL...). */
  archive?: string;
  reason?: string;
}
export interface CommitAliasPayload {
  repo: string;
  repo_url_before?: string;
  repo_url_after?: string;
  reason?: string;
  map: CommitMapping[];
}
export interface CommitAliasEvent {
  seq: number;
  ts: string;
  payload: CommitAliasPayload;
}
export interface ResolvedCommit {
  original: string;
  /** Resolved SHA, or null if an alias marks the commit as pruned. */
  commit: string | null;
  status: "rewritten" | "pruned" | "unmapped";
  repo?: string;
  /** Path followed through one or more rewrite events (old -> ... -> final). */
  chain: string[];
  archive?: string;
  reason?: string;
}
export interface CommitAliasCheck {
  ok: boolean;
  checked: number;
  errors: string[];
}

/** Append-only move de arquivos/anexos entre repos (ex.: split do CheesyHam para
 *  a dissertação, ou scripts migrados para cheesyham-experiments). */
export interface RepoMovePathRule { from: string; to: string; }
export interface RepoMovePayload {
  from_repo: string;
  to_repo: string;
  from_url?: string;
  to_url?: string;
  /** Remapeamento opcional de paths: exato (`data/x.csv`) ou prefixo de diretório (`scripts/`). */
  paths?: RepoMovePathRule[];
  reason?: string;
}
export interface RepoMoveEvent {
  seq: number;
  ts: string;
  payload: RepoMovePayload;
}
export interface ResolvedAttachmentLocation {
  original_path: string;
  path: string;
  original_repo?: string;
  repo?: string;
  repo_url?: string;
  chain: { repo?: string; path: string }[];
  moved: boolean;
  reason?: string;
}

export interface InspectOptions {
  /** Limit to one hypothesis (id). */
  hyp?: string;
  /** Replay/limit the view to events with seq <= atSeq ("time travel"). */
  atSeq?: number;
  /** Limit the view to events with ts <= atTime (ISO 8601). */
  atTime?: string;
  /** Repo name used to disambiguate commit_alias resolution. For legacy attachment
   *  pointers without an inline `repo`, it is also the initial repo for repo_move. */
  repo?: string;
}
export interface AttachmentCurrentState {
  exists: boolean;
  status: "ok" | "changed" | "missing";
  sha256?: string;
  size?: number;
  /** Git estado do arquivo atual (strict: só tracked+clean reproduz num clone). */
  git?: GitFileState;
}
export interface InspectAttachment {
  seq: number;
  ts: string;
  hyp: string;
  kind?: string;
  direction?: string;
  validated?: boolean;
  prior?: number;
  updated?: number;
  rationale?: string;
  source?: string;
  commit?: string;
  commit_resolved?: ResolvedCommit;
  commit_error?: string;
  path: string;
  repo?: string;
  repo_path?: string;
  reproducible?: boolean;
  location?: ResolvedAttachmentLocation;
  recorded: { sha256: string; size: number };
  current: AttachmentCurrentState;
}
export interface AttachmentVersion {
  sha256: string;
  size: number;
  seqs: number[];
  hyps: string[];
}
export interface InspectCommitRef {
  sha: string;
  evidence_count: number;
  first_seq: number;
  resolved?: ResolvedCommit;
  error?: string;
}
export interface InspectReport {
  registry: string;
  generated_at: string;
  cutoff: { atSeq?: number; atTime?: string; total_events: number; selected_events: number };
  chain: { ok: boolean; badSeq?: number; legacy?: number };
  commit_aliases: CommitAliasCheck;
  hypotheses: Record<string, HypRecord>;
  attachments: InspectAttachment[];
  attachments_summary: {
    pointers: number; unique_paths: number; unique_hashes: number;
    ok: number; changed: number; missing: number; missing_reproducible: number;
    reproducible: number;
    git_clean: number; untracked: number; dirty: number; outside_git: number;
  };
  attachment_versions: Record<string, AttachmentVersion[]>;
  commits: InspectCommitRef[];
  events: HEPEvent[];
}

const COMMIT_SHA_RE = /^[0-9a-f]{7,64}$/;

function normalizeSha(s: string, field: string): string {
  const v = String(s ?? "").trim().toLowerCase();
  if (!COMMIT_SHA_RE.test(v)) throw new Error(`invalid ${field} commit SHA: "${s}"`);
  return v;
}

/** Parse a git-filter-repo `.git/filter-repo/commit-map` file.
 *  Format: header line `old new`, then `old new` where an all-zero `new` means
 *  the commit was pruned (not present in the rewritten history). Unchanged
 *  (old === new) entries are omitted: they need no alias. */
export function parseFilterRepoCommitMap(path: string): CommitMapping[] {
  const out: CommitMapping[] = [];
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("old")) continue;
    const parts = line.split(/\s+/);
    if (parts.length !== 2) throw new Error(`invalid commit-map line: "${raw}"`);
    const old = parts[0].toLowerCase();
    const neu = parts[1].toLowerCase();
    if (!COMMIT_SHA_RE.test(old)) throw new Error(`invalid old SHA in commit-map: "${parts[0]}"`);
    if (/^0+$/.test(neu)) {
      out.push({ old, new: null, status: "pruned" });
      continue;
    }
    if (!COMMIT_SHA_RE.test(neu)) throw new Error(`invalid new SHA in commit-map: "${parts[1]}"`);
    if (old === neu) continue;
    out.push({ old, new: neu, status: "rewritten" });
  }
  return out;
}

function nowIso(): string { return new Date().toISOString(); }

/** Timestamp of an event. `--at`/`ts` exists for IMPORTS and MIGRATIONS: a legacy
 *  corpus has real dates that a registry built today would otherwise flatten to the
 *  migration moment. The value is validated (a typo must not silently corrupt the
 *  timeline) and normalised to ISO. NOTE: the hash covers `prev` + `payload` only --
 *  `ts` is deliberately OUTSIDE the chain -- so an override keeps `verify()` green. */
function resolveTs(ts?: string): string {
  if (ts === undefined || ts === "") return nowIso();
  // JS `new Date(...)` is LENIENT: it happily parses "07/08/2026" (and, in some
  // engines, "2026-13-45"). For a timeline that must be trustworthy, only ISO 8601
  // is accepted -- the shape is checked before the value.
  const iso = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
  if (!iso.test(ts)) {
    throw new Error(`invalid --at timestamp: "${ts}" (expected ISO 8601, e.g. 2026-08-07T05:54:14-03:00)`);
  }
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`invalid --at timestamp: "${ts}" (not a real date)`);
  }
  return d.toISOString();
}
function hid(): string { return `hyp_${randomBytes(3).toString("hex")}`; }

/** Pointer de CONTEUDO para um anexo (mesma ideia dos git-lfs pointers: sha256 + size).
 *  Por que o evento carrega isto INLINE, e nao so' um caminho: um `--source` e' um
 *  ponteiro sem prova de conteudo -- mexer no arquivo nao aparece em lugar nenhum, e a
 *  prosa/anexos ficam fora da cadeia de hashes. Com o pointer dentro do payload, a
 *  propria cadeia cobre o anexo: editar o arquivo passa a ser DETECTAVEL por
 *  [[checkAttachments]], e a tabela ao lado do registry vira so' um indice
 *  reconstruivel (nunca uma fonte de confianca). */
export interface AttachmentPointer {
  path: string;
  sha256: string;
  size: number;
  /** Identidade do repo git onde o arquivo está rastreado (remote.origin.url ou basename do root). */
  repo?: string;
  /** Path relativo à raiz do repo git (POSIX); path continua sendo o path gravado. */
  repo_path?: string;
  /** Arquivo gerado/reproduzível (ex.: h5, log): não exige git tracked/clean;
   *  o sha256 fica registrado para conferir a saída reproduzida. */
  reproducible?: boolean;
}
/** Entrada de anexo na API: string = estrito (git clean); objeto permite marcar
 *  `reproducible` por arquivo (ex.: h5 gerado, imagem). */
export type AttachmentInput = string | { path: string; reproducible?: boolean };

function pointerOf(path: string): AttachmentPointer {
  const bytes = readFileSync(path);
  return { path, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
}

function attachmentsPathOf(registry: string): string {
  return join(dirname(registry), "attachments.jsonl");
}

/** Chain version of NEW events. v1 (0.1.2 and earlier, and the Python `hep.py`) hashed
 *  `prev + payload` only, which left `ts` and `type` OUTSIDE the chain: the timeline
 *  (and the kind of an event) could be rewritten without `verify` noticing. v2 hashes
 *  the whole event, minus the hash itself. */
const CHAIN_V2 = 2;

/** Canonical hash input. Version-aware so registries written by v1 stay verifiable:
 *  a legacy event is checked with the weaker rule it was written under, and `verify`
 *  reports how many those were (a weaker guarantee is reported, not hidden). */
function eventHash(e: { seq: number; prev: string; type: string; ts: string; payload: unknown; v?: number }): string {
  const body = (e.v ?? 1) >= CHAIN_V2
    ? stableStringify({ v: e.v, seq: e.seq, type: e.type, ts: e.ts, payload: e.payload })
    : stableStringify(e.payload);
  return createHash("sha256").update(`${e.prev}${body}`).digest("hex");
}

function stableStringify(v: unknown): string {
  // `undefined` must be handled EXPLICITLY: JSON.stringify(undefined) returns the
  // VALUE undefined (not a string), which used to make `.replace` below throw. That
  // crashed the most common CLI invocation -- `hep propose` without `--testable`,
  // since arg() yields undefined -- so a hypothesis could not be proposed without a
  // testable observable. The semantics here now MATCH JSON: object keys whose value
  // is undefined are dropped, and undefined inside an array becomes null. That is
  // also what the stored line contains, so hash and payload stay consistent.
  const raw = (() => {
    if (v === undefined) return "null";
    if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
    if (Array.isArray(v)) return `[${v.map(stableStringify).join(", ")}]`;
    const rec = v as Record<string, unknown>;
    const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}: ${stableStringify(rec[k])}`).join(", ")}}`;
  })();
  // Python json.dumps(..., ensure_ascii=True) escapes non-ASCII as \uXXXX — match it for hash compat
  return raw.replace(/[\u0080-\uFFFF]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export class HEP {
  path: string;
  private seq: number;
  private prev: string;

  constructor(path?: string) {
    this.path = path ?? join(process.cwd(), "hep", "registry.jsonl");
    mkdirSync(dirname(this.path), { recursive: true });
    const t = this.tail();
    this.seq = t.seq; this.prev = t.prev;
  }

  private tail(): { seq: number; prev: string } {
    let seq = 0; let prev = "0".repeat(64);
    if (!existsSync(this.path)) return { seq, prev };
    const raw = readFileSync(this.path, "utf8");
    for (const line of raw.split("\n")) {
      const s = line.trim(); if (!s) continue;
      try {
        const e = JSON.parse(s) as HEPEvent;
        seq = e.seq; prev = e.hash;
      } catch { continue; }
    }
    return { seq, prev };
  }

  private append(etype: string, payload: unknown, ts?: string): HEPEvent {
    this.seq += 1;
    const base = { seq: this.seq, prev: this.prev, type: etype, ts: resolveTs(ts), payload, v: CHAIN_V2 };
    const h = eventHash(base);
    const ev: HEPEvent = { ...base, hash: h };
    appendFileSync(this.path, `${JSON.stringify(ev)}\n`);
    this.prev = h;
    return ev;
  }

  /** paper: propose_hypothesis — every hypothesis records statement, prior P(H) with rationale, testable observable, lineage */
  propose(statement: string, prior: number, mechanism = "de-novo", parents: string[] = [], testable?: string, ts?: string): string {
    if (!VALID_MECH.has(mechanism as never)) throw new Error(`mechanism must be one of ${[...VALID_MECH].join(", ")}`);
    const id = hid();
    this.append("propose", { hyp: id, statement, prior: Number(prior), mechanism, parents, testable_observable: testable ?? "", state: "proposed" }, ts);
    // alias for paper name
    return id;
  }
  proposeHypothesis = this.propose;

  /** paper §4.1: refine_hypothesis — child of single parent; only if parent has evidence or is terminal */
  refineHypothesis(parentHyp: string, statement: string, prior: number, _rationale = "", testable?: string, ts?: string): string {
    const st = this.status();
    const p = st[parentHyp];
    if (!p) throw new Error(`parent not found: ${parentHyp}`);
    if (p.evidence.length === 0 && p.state !== "supported" && p.state !== "refuted" && p.state !== "dormant") {
      throw new Error(`refine rejected: parent ${parentHyp} has no evidence and no verdict (paper §4.1)`);
    }
    const id = hid();
    this.append("refine", { hyp: id, parent: parentHyp, statement, prior: Number(prior), mechanism: "refine", parents: [parentHyp], testable_observable: testable ?? "", state: "proposed" }, ts);
    return id;
  }
  refine_hypothesis = this.refineHypothesis;

  /** paper §4.1: merge_hypotheses — combines 2+ parents; parents must have evidence/verdict; unresolved parents become dormant (subsumed) */
  mergeHypotheses(parentHyps: string[], statement: string, prior: number, _rationale = "", testable?: string, ts?: string): string {
    if (parentHyps.length < 2) throw new Error("merge requires >=2 parents");
    const st = this.status();
    for (const ph of parentHyps) {
      const p = st[ph];
      if (!p) throw new Error(`parent not found: ${ph}`);
      if (p.evidence.length === 0 && p.state !== "supported" && p.state !== "refuted" && p.state !== "dormant") {
        throw new Error(`merge rejected: parent ${ph} has no evidence and no verdict`);
      }
    }
    const id = hid();
    this.append("merge", { hyp: id, parents: parentHyps, statement, prior: Number(prior), mechanism: "merge", testable_observable: testable, state: "proposed" }, ts);
    // paper: unresolved parents transition to dormant as subsumed (recorded as separate events)
    for (const ph of parentHyps) {
      const p = st[ph];
      if (p.state === "proposed" || p.state === "under_test") {
        try { this.append("transition", { hyp: ph, state: "dormant", reason: `subsumed by ${id}` }, ts); } catch { /* ignore */ }
      }
    }
    return id;
  }
  merge_hypotheses = this.mergeHypotheses;

  /**
   * paper §4.1: attach_evidence — kind in {simulation,experiment,literature,derivation,analysis},
   * direction in {supports,refutes,inconclusive}, belief moves only if validated.
   * For computational/analytical evidence, agent must certify trustworthy (diagnostic);
   * uncertified is recorded as insufficient and leaves belief unchanged.
   */
  attachEvidence(hyp: string, kind: string, direction: string, prior: number, updated: number, rationale: string, source = "", validated = true, bpb: number | null = null, commit = "", ts?: string, files: AttachmentInput[] = []): HEPEvent {
    if (!VALID_DIR.has(direction as never)) throw new Error(`direction must be one of ${[...VALID_DIR].join(", ")}`);
    const needsValidation = kind === "simulation" || kind === "experiment" || kind === "analysis";
    const effectiveUpdated = needsValidation && !validated ? Number(prior) : Number(updated);
    const payload: Record<string, unknown> = { hyp, kind, direction, prior: Number(prior), updated: effectiveUpdated, bpb, commit, rationale, source, validated, insufficient: needsValidation && !validated };
    // keep alias "evidence" for backward compat with hep.py logs
    if (files.length) {
      // STRICT por arquivo: anexo precisa estar versionado no Git e limpo no HEAD.
      // Arquivo untracked/modificado não sobrevive a um clone; é mais estrito que o
      // Nix (que ainda aceita working tree dirty de arquivo rastreado).
      // EXCEÇÃO por arquivo: {path, reproducible:true} aceita saída gerada (ex.: h5,
      // imagem) sem git; o sha256 fica registrado para conferir a reprodução.
      const ap = files.map((input) => {
        const file = typeof input === "string" ? input : input.path;
        const reproducible = typeof input === "object" && input !== null && input.reproducible === true;
        const gs = gitFileState(file);
        if (!reproducible && gs.status !== "clean") {
          throw new Error(`attachment must be committed and clean in git: ${file} [${gs.status}]${gs.error ? ` — ${gs.error}` : ""}`);
        }
        const ptr = pointerOf(file);
        if (gs.repoId) ptr.repo = gs.repoId;
        if (gs.repoPath) ptr.repo_path = gs.repoPath;
        if (reproducible) ptr.reproducible = true;
        return ptr;
      });
      (payload as Record<string, unknown>).attachments = ap;
      // indice ao lado do registry: conveniencia reconstruivel, nao fonte de confianca
      appendFileSync(attachmentsPathOf(this.path),
        ap.map((a) => JSON.stringify({ hyp, ...a })).join("\n") + "\n");
    }
    return this.append("evidence", payload, ts);
  }
  attach_evidence = this.attachEvidence;

  /** backward-compat alias used by hep.py CLI (evidence without kind) */
  evidence(hyp: string, kind: string, direction: string, prior: number, updated: number, rationale: string, source = "", bpb: number | null = null, commit = ""): HEPEvent {
    return this.attachEvidence(hyp, kind, direction, prior, updated, rationale, source, true, bpb, commit);
  }

  /** paper §2 + §4.1: verdict thresholds — supported >=0.8, refuted <=0.2; any out-of-order transition rejected */
  transition(hyp: string, state: string, ts?: string): HEPEvent {
    if (!VALID_STATES.has(state as never)) throw new Error(`state must be one of ${[...VALID_STATES].join(", ")}`);
    const st = this.status()[hyp];
    if (st) {
      if (state === "supported" && st.belief < 0.8) throw new Error(`transition rejected: supported requires belief >=0.8 (got ${st.belief})`);
      if (state === "refuted" && st.belief > 0.2) throw new Error(`transition rejected: refuted requires belief <=0.2 (got ${st.belief})`);
    }
    return this.append("transition", { hyp, state }, ts);
  }
  transitionHypothesis = this.transition;

  listHypotheses(): Record<string, HypRecord> { return this.status(); }
  list_hypotheses = this.listHypotheses;

  getHypothesis(hyp: string, opts?: { resolveCommits?: boolean; repo?: string }): HypRecord | undefined {
    const rec = this.status()[hyp];
    if (!rec || !opts?.resolveCommits) return rec;
    // Keep the recorded payload (including the original `commit`) intact; the
    // resolution is an added view computed from append-only commit_alias events.
    return {
      ...rec,
      evidence: rec.evidence.map((ev) => {
        const p = ev as Record<string, unknown>;
        if (typeof p.commit !== "string" || !p.commit) return ev;
        return { ...p, commit_resolved: this.resolveCommit(p.commit, { repo: opts.repo }) };
      }),
    };
  }
  get_hypothesis = this.getHypothesis;

  status(): Record<string, HypRecord> { return this.replayStatus(this.events()); }

  private replayStatus(events: HEPEvent[]): Record<string, HypRecord> {
    const hyps: Record<string, HypRecord> = {};
    for (const e of events) {
      const p = e.payload as Record<string, unknown>;
      const t = e.type;
      if (t === "propose" || t === "propose_hypothesis") {
        const hyp = p["hyp"] as string;
        hyps[hyp] = {
          statement: p["statement"] as string,
          prior: p["prior"] as number,
          mechanism: (p["mechanism"] as string) ?? "de-novo",
          parents: (p["parents"] as string[]) ?? [],
          state: (p["state"] as string) ?? "proposed",
          belief: p["prior"] as number,
          evidence: [],
          generation: 0,
          testable_observable: p["testable_observable"] as string | undefined,
        };
        // generation: 0 for de-novo and inspired-by per paper Fig2a
        const mech = hyps[hyp].mechanism;
        if (mech === "refine" && hyps[hyp].parents.length === 1) {
          const par = hyps[hyp].parents[0];
          hyps[hyp].generation = (hyps[par]?.generation ?? 0) + 1;
        } else if (mech === "merge") {
          let mx = 0; for (const ph of hyps[hyp].parents) mx = Math.max(mx, hyps[ph]?.generation ?? 0);
          hyps[hyp].generation = mx + 1;
        }
      } else if (t === "refine") {
        const hyp = p["hyp"] as string;
        const par = p["parent"] as string;
        hyps[hyp] = {
          statement: p["statement"] as string, prior: p["prior"] as number, mechanism: "refine",
          parents: [par], state: "proposed", belief: p["prior"] as number, evidence: [],
          generation: (hyps[par]?.generation ?? 0) + 1, testable_observable: p["testable_observable"] as string | undefined,
        };
      } else if (t === "merge") {
        const hyp = p["hyp"] as string;
        const pars = (p["parents"] as string[]) ?? [];
        let mx = 0; for (const ph of pars) mx = Math.max(mx, hyps[ph]?.generation ?? 0);
        hyps[hyp] = {
          statement: p["statement"] as string, prior: p["prior"] as number, mechanism: "merge",
          parents: pars, state: "proposed", belief: p["prior"] as number, evidence: [],
          generation: mx + 1, testable_observable: p["testable_observable"] as string | undefined,
        };
      } else if ((t === "evidence" || t === "attach_evidence") && hyps[p["hyp"] as string]) {
        const h = hyps[p["hyp"] as string];
        // paper: belief moves only if validated; payload.updated already reflects gate
        h.belief = p["updated"] as number;
        h.evidence.push(p);
      } else if (t === "transition" && hyps[p["hyp"] as string]) {
        hyps[p["hyp"] as string].state = p["state"] as string;
      }
    }
    return hyps;
  }

  /** Lê os eventos do registry em ordem, ignorando linhas inválidas (como verify). */
  private events(): HEPEvent[] {
    const out: HEPEvent[] = [];
    if (!existsSync(this.path)) return out;
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      const s = line.trim(); if (!s) continue;
      try { out.push(JSON.parse(s) as HEPEvent); } catch { /* linha corrompida: verify acusa */ }
    }
    return out;
  }

  /**
   * Registra (append-only) um mapa de aliases de commits de um repositório cuja
   * história foi reescrita (ex.: git filter-repo). Os eventos de evidence antigos
   * permanecem intactos: este evento novo entra na cadeia de hashes e é a única
   * fonte de verdade para a resolução old -> new.
   *
   * `new === null` (ou SHA todo-zero) marca o commit como podado (pruned).
   */
  recordCommitMap(repo: string, map: CommitMapping[], opts: { repoUrlBefore?: string; repoUrlAfter?: string; reason?: string; archive?: string; ts?: string } = {}): HEPEvent {
    const repoName = String(repo ?? "").trim();
    if (!repoName) throw new Error("commit alias requires --repo");
    if (!Array.isArray(map) || map.length === 0) throw new Error("commit alias requires at least one mapping");

    const existing = new Set<string>();
    for (const ev of this.events()) {
      if (ev.type !== "commit_alias") continue;
      const p = ev.payload as CommitAliasPayload;
      if (p.repo === repoName) for (const m of p.map ?? []) existing.add(String(m.old).toLowerCase());
    }

    const seen = new Set<string>();
    const normalized: CommitMapping[] = map.map((m) => {
      const old = normalizeSha(m.old, "old");
      if (seen.has(old)) throw new Error(`duplicate old commit in mapping: ${old}`);
      if (existing.has(old)) throw new Error(`commit ${old} is already mapped in repo ${repoName}`);
      seen.add(old);

      const rawNew = m.new;
      const pruned = rawNew === null || (typeof rawNew === "string" && /^0+$/.test(rawNew.trim()));
      const neu = pruned ? null : normalizeSha(String(rawNew), "new");
      if (neu !== null && neu === old) throw new Error(`refusing identity mapping ${old} -> ${old}`);
      if (m.status && m.status !== "rewritten" && m.status !== "pruned") throw new Error(`invalid alias status: ${m.status}`);
      if (pruned && m.status && m.status !== "pruned") throw new Error(`pruned mapping ${old} cannot have status ${m.status}`);
      if (!pruned && m.status === "pruned") throw new Error(`mapping ${old} -> ${neu} cannot have status pruned`);
      const entry: CommitMapping = { old, new: neu, status: pruned ? "pruned" : "rewritten" };
      const arch = m.archive ?? (pruned ? opts.archive : undefined);
      if (arch) entry.archive = arch;
      const why = m.reason ?? opts.reason;
      if (why) entry.reason = why;
      return entry;
    });

    const payload: CommitAliasPayload = { repo: repoName, map: normalized };
    if (opts.repoUrlBefore) payload.repo_url_before = opts.repoUrlBefore;
    if (opts.repoUrlAfter) payload.repo_url_after = opts.repoUrlAfter;
    if (opts.reason) payload.reason = opts.reason;
    return this.append("commit_alias", payload, opts.ts);
  }
  record_commit_map = this.recordCommitMap;

  /** Lista os eventos commit_alias, opcionalmente filtrados por repo. */
  listCommitMaps(repo?: string): CommitAliasEvent[] {
    const out: CommitAliasEvent[] = [];
    for (const ev of this.events()) {
      if (ev.type !== "commit_alias") continue;
      const p = ev.payload as CommitAliasPayload;
      if (repo && p.repo !== repo) continue;
      out.push({ seq: ev.seq, ts: ev.ts, payload: p });
    }
    return out;
  }
  list_commit_maps = this.listCommitMaps;

  /** Move append-only de anexos/repos: registra que arquivos de `from_repo` agora
   *  vivem em `to_repo` (similar ao commit_alias, para localização de anexos).
   *  `paths` permite remapear paths exatos ou prefixos de diretório (`scripts/`). */
  recordRepoMove(fromRepo: string, toRepo: string, opts: { fromUrl?: string; toUrl?: string; paths?: RepoMovePathRule[]; reason?: string; ts?: string } = {}): HEPEvent {
    const from = String(fromRepo ?? "").trim();
    const to = String(toRepo ?? "").trim();
    if (!from || !to) throw new Error("repo move requires --from-repo and --to-repo");
    if (from === to) throw new Error(`refusing identity repo move: ${from}`);
    const paths = (opts.paths ?? []).map((r) => {
      const f = String(r.from ?? "").trim();
      const t = String(r.to ?? "").trim();
      if (!f || !t) throw new Error("repo move --path-map requires non-empty FROM=TO");
      return { from: f, to: t };
    });
    const payload: RepoMovePayload = { from_repo: from, to_repo: to };
    if (opts.fromUrl) payload.from_url = opts.fromUrl;
    if (opts.toUrl) payload.to_url = opts.toUrl;
    if (paths.length) payload.paths = paths;
    if (opts.reason) payload.reason = opts.reason;
    return this.append("repo_move", payload, opts.ts);
  }
  record_repo_move = this.recordRepoMove;

  listRepoMoves(): RepoMoveEvent[] {
    const out: RepoMoveEvent[] = [];
    for (const ev of this.events()) {
      if (ev.type !== "repo_move") continue;
      out.push({ seq: ev.seq, ts: ev.ts, payload: ev.payload as RepoMovePayload });
    }
    return out;
  }
  list_repo_moves = this.listRepoMoves;

  /** Resolve a localização atual de um anexo através dos eventos `repo_move`. */
  resolveAttachmentLocation(pathOrPointer: string | { path: string; repo?: string }, opts: { repo?: string } = {}): ResolvedAttachmentLocation {
    return this.resolveAttachmentLocationFrom(pathOrPointer, this.events(), opts);
  }
  resolve_attachment_location = this.resolveAttachmentLocation;

  private resolveAttachmentLocationFrom(
    pathOrPointer: string | { path: string; repo?: string },
    events: HEPEvent[],
    opts: { repo?: string } = {},
  ): ResolvedAttachmentLocation {
    const pointer = typeof pathOrPointer === "string" ? { path: pathOrPointer } : pathOrPointer;
    const original_path = pointer.path;
    let path = pointer.path;
    let repo: string | undefined = pointer.repo ?? opts.repo;
    const original_repo = repo;
    const chain: { repo?: string; path: string }[] = [{ ...(repo ? { repo } : {}), path }];
    let moved = false;
    let repo_url: string | undefined;
    let reason: string | undefined;

    for (const ev of events) {
      if (ev.type !== "repo_move") continue;
      const mv = ev.payload as RepoMovePayload;
      if (repo === undefined) break;
      const matches = repo === mv.from_repo || (mv.from_url !== undefined && repo === mv.from_url);
      if (!matches) continue;
      // apply the most specific path rule (exact match or directory prefix ending in '/')
      let next = path;
      if (Array.isArray(mv.paths) && mv.paths.length) {
        const rules = mv.paths
          .filter((r) => path === r.from || (r.from.endsWith("/") && path.startsWith(r.from)))
          .sort((a, b) => b.from.length - a.from.length);
        if (rules.length) {
          const r = rules[0];
          next = r.from.endsWith("/") ? r.to + path.slice(r.from.length) : r.to;
        }
      }
      path = next;
      repo = mv.to_repo;
      repo_url = mv.to_url;
      if (mv.reason) reason = mv.reason;
      moved = true;
      chain.push({ repo, path });
    }
    return {
      original_path, path,
      ...(original_repo ? { original_repo } : {}),
      ...(repo ? { repo } : {}),
      ...(repo_url ? { repo_url } : {}),
      chain, moved,
      ...(reason ? { reason } : {}),
    };
  }

  /** Resolve um SHA gravado em evidence pelos aliases commit_alias (em cadeia).
   *  Sem `repo`, exige que o SHA não apareça em mais de um repo (senão ambíguo). */
  resolveCommit(commit: string, opts: { repo?: string } = {}): ResolvedCommit {
    return this.resolveCommitFrom(commit, this.events(), opts);
  }
  resolve_commit = this.resolveCommit;

  private resolveCommitFrom(commit: string, events: HEPEvent[], opts: { repo?: string } = {}): ResolvedCommit {
    const original = String(commit ?? "");
    const byRepo = new Map<string, Map<string, CommitMapping>>();
    for (const ev of events) {
      if (ev.type !== "commit_alias") continue;
      const payload = ev.payload as CommitAliasPayload;
      const repo = payload.repo;
      let m = byRepo.get(repo);
      if (!m) { m = new Map(); byRepo.set(repo, m); }
      for (const entry of payload.map ?? []) {
        const old = String(entry.old).toLowerCase();
        if (m.has(old)) throw new Error(`duplicate commit alias for ${repo}@${old}`);
        m.set(old, entry);
      }
    }

    const key0 = original.trim().toLowerCase();
    if (!COMMIT_SHA_RE.test(key0)) return { original, commit: original, status: "unmapped", chain: [original] };

    let current = key0;
    const chain = [current];
    const visited = new Set<string>([current]);
    let repoUsed: string | undefined;
    let last: CommitMapping | undefined;

    for (;;) {
      const candidates: { repo: string; entry: CommitMapping }[] = [];
      if (opts.repo) {
        const entry = byRepo.get(opts.repo)?.get(current);
        if (entry) candidates.push({ repo: opts.repo, entry });
      } else {
        for (const [repo, m] of byRepo) {
          const entry = m.get(current);
          if (entry) candidates.push({ repo, entry });
        }
      }
      if (candidates.length === 0) break;
      if (candidates.length > 1) {
        throw new Error(`ambiguous commit alias for ${current}: repos ${candidates.map((c) => c.repo).join(", ")}`);
      }
      const { repo, entry } = candidates[0];
      if (repoUsed && repoUsed !== repo) {
        throw new Error(`commit alias chain crosses repos: ${repoUsed} -> ${repo}`);
      }
      repoUsed = repo;
      last = entry;
      const neu = entry.new === null || entry.new === undefined ? null : String(entry.new).toLowerCase();
      if (neu === null) {
        return {
          original, commit: null, status: "pruned", repo, chain,
          ...(entry.archive ? { archive: entry.archive } : {}),
          ...(entry.reason ? { reason: entry.reason } : {}),
        };
      }
      if (visited.has(neu)) throw new Error(`commit alias cycle: ${[...chain, neu].join(" -> ")}`);
      visited.add(neu);
      chain.push(neu);
      current = neu;
    }

    if (!last) return { original, commit: original, status: "unmapped", chain: [original] };
    return {
      original, commit: current, status: "rewritten", repo: repoUsed, chain,
      ...(last.archive ? { archive: last.archive } : {}),
      ...(last.reason ? { reason: last.reason } : {}),
    };
  }

  /** Valida a forma dos eventos commit_alias (SHAs, duplicatas por repo, ciclos). */
  checkCommitAliases(): CommitAliasCheck {
    const errors: string[] = [];
    let checked = 0;
    const perRepo = new Map<string, Map<string, { seq: number; entry: CommitMapping }>>();

    for (const ev of this.events()) {
      if (ev.type !== "commit_alias") continue;
      const p = ev.payload as Partial<CommitAliasPayload> | null;
      if (!p || typeof p.repo !== "string" || !p.repo.trim()) {
        errors.push(`seq ${ev.seq}: missing repo`);
        continue;
      }
      if (!Array.isArray(p.map) || p.map.length === 0) {
        errors.push(`seq ${ev.seq}: empty or missing map`);
        continue;
      }
      let m = perRepo.get(p.repo);
      if (!m) { m = new Map(); perRepo.set(p.repo, m); }
      const seenHere = new Set<string>();
      for (const raw of p.map) {
        checked += 1;
        const rec = raw as Partial<CommitMapping>;
        const oldRaw = typeof rec.old === "string" ? rec.old.trim().toLowerCase() : "";
        if (!COMMIT_SHA_RE.test(oldRaw)) { errors.push(`seq ${ev.seq}: invalid old SHA "${String(rec.old)}"`); continue; }
        if (seenHere.has(oldRaw)) { errors.push(`seq ${ev.seq}: duplicate old ${oldRaw} in event`); continue; }
        seenHere.add(oldRaw);
        if (m.has(oldRaw)) { errors.push(`seq ${ev.seq}: ${p.repo}@${oldRaw} already mapped at seq ${m.get(oldRaw)!.seq}`); continue; }
        const nRaw = rec.new;
        let neu: string | null;
        if (nRaw === null || (typeof nRaw === "string" && /^0+$/.test(nRaw.trim()))) neu = null;
        else {
          const cand = typeof nRaw === "string" ? nRaw.trim().toLowerCase() : "";
          if (!COMMIT_SHA_RE.test(cand)) { errors.push(`seq ${ev.seq}: invalid new SHA "${String(nRaw)}"`); continue; }
          neu = cand;
        }
        if (neu !== null && neu === oldRaw) { errors.push(`seq ${ev.seq}: identity mapping ${oldRaw}`); continue; }
        if (neu === null && rec.status && rec.status !== "pruned") { errors.push(`seq ${ev.seq}: pruned mapping ${oldRaw} has status ${rec.status}`); continue; }
        if (neu !== null && rec.status === "pruned") { errors.push(`seq ${ev.seq}: live mapping ${oldRaw} has status pruned`); continue; }
        m.set(oldRaw, { seq: ev.seq, entry: { ...rec, old: oldRaw, new: neu, status: neu === null ? "pruned" : "rewritten" } });
      }
    }

    for (const [repo, m] of perRepo) {
      const reported = new Set<string>();
      for (const start of m.keys()) {
        const seen = new Set<string>();
        const chain: string[] = [];
        let cur = start;
        while (true) {
          if (seen.has(cur)) {
            const msg = `cycle in ${repo}: ${[...chain, cur].join(" -> ")}`;
            if (!reported.has(msg)) { errors.push(msg); reported.add(msg); }
            break;
          }
          seen.add(cur);
          chain.push(cur);
          const entry = m.get(cur)?.entry;
          if (!entry || entry.new === null) break;
          cur = entry.new;
        }
      }
    }

    return { ok: errors.length === 0, checked, errors };
  }
  check_commit_aliases = this.checkCommitAliases;

  /**
   * Visão de auditoria completa/temporal do registry: estado das hipóteses,
   * TODOS os pointers de anexo (sha256/size gravados vs. arquivo atual),
   * versões históricas por path, commits referenciados (com aliases) e a
   * timeline selecionada. `atSeq`/`atTime` permite "voltar no tempo" (replay
   * até aquele evento/data). O conteúdo dos arquivos NÃO é copiado: o inspect
   * informa o sha256 exato de cada versão para conferência/recuperação externa.
   */
  inspect(opts: InspectOptions = {}): InspectReport {
    const all = this.events();
    const maxSeq = all.length ? all[all.length - 1].seq : 0;
    let cutoffEvents = all;
    if (opts.atSeq !== undefined) {
      if (!Number.isInteger(opts.atSeq) || opts.atSeq < 1) throw new Error("--at-seq must be a positive integer");
      if (opts.atSeq > maxSeq) throw new Error(`--at-seq ${opts.atSeq} exceeds registry max seq ${maxSeq}`);
      cutoffEvents = cutoffEvents.filter((e) => e.seq <= opts.atSeq!);
    }
    if (opts.atTime !== undefined) {
      const ms = Date.parse(opts.atTime);
      if (Number.isNaN(ms)) throw new Error(`invalid --at-time: "${opts.atTime}"`);
      cutoffEvents = cutoffEvents.filter((e) => Date.parse(e.ts) <= ms);
    }

    const hypsAll = this.replayStatus(cutoffEvents);
    const hypotheses: Record<string, HypRecord> = opts.hyp
      ? (hypsAll[opts.hyp] ? { [opts.hyp]: hypsAll[opts.hyp] } : {})
      : hypsAll;

    const viewEvents = opts.hyp
      ? cutoffEvents.filter((e) => (e.payload as Record<string, unknown> | null)?.hyp === opts.hyp)
      : cutoffEvents;

    const statCache = new Map<string, { exists: boolean; sha256?: string; size?: number }>();
    const rawCurrent = (path: string): { exists: boolean; sha256?: string; size?: number } => {
      const cached = statCache.get(path);
      if (cached) return cached;
      let out: { exists: boolean; sha256?: string; size?: number };
      if (!existsSync(path)) out = { exists: false };
      else {
        try { const p = pointerOf(path); out = { exists: true, sha256: p.sha256, size: p.size }; }
        catch { out = { exists: true }; }
      }
      statCache.set(path, out);
      return out;
    };
    const currentOf = (rec: AttachmentPointer, checkPath: string): AttachmentCurrentState => {
      const cur = rawCurrent(checkPath);
      if (!cur.exists) return { exists: false, status: "missing" };
      if (cur.sha256 === rec.sha256 && cur.size === rec.size) {
        return { exists: true, status: "ok", sha256: cur.sha256, size: cur.size };
      }
      return { exists: true, status: "changed", ...(cur.sha256 ? { sha256: cur.sha256 } : {}), ...(cur.size !== undefined ? { size: cur.size } : {}) };
    };

    const attachments: InspectAttachment[] = [];
    const versionAcc = new Map<string, Map<string, { sha256: string; size: number; seqs: number[]; hyps: string[] }>>();
    const commitAcc = new Map<string, { evidence_count: number; first_seq: number }>();
    const pathOfEntry: string[] = [];

    for (const e of viewEvents) {
      if (e.type !== "evidence" && e.type !== "attach_evidence") continue;
      const p = e.payload as Record<string, unknown>;
      const hyp = String(p.hyp ?? "?");
      const commit = typeof p.commit === "string" && p.commit ? p.commit : undefined;
      let resolved: ResolvedCommit | undefined;
      let resolveError: string | undefined;
      if (commit) {
        const cs = commitAcc.get(commit) ?? { evidence_count: 0, first_seq: e.seq };
        cs.evidence_count += 1;
        commitAcc.set(commit, cs);
        try { resolved = this.resolveCommitFrom(commit, cutoffEvents, { repo: opts.repo }); }
        catch (err) { resolveError = (err as Error).message; }
      }
      const ats = Array.isArray(p.attachments) ? (p.attachments as AttachmentPointer[]) : [];
      for (const a of ats) {
        if (!a || typeof a.path !== "string" || typeof a.sha256 !== "string" || typeof a.size !== "number") continue;
        const location = this.resolveAttachmentLocationFrom(a, cutoffEvents, { repo: opts.repo });
        const entry: InspectAttachment = {
          seq: e.seq, ts: e.ts, hyp, path: a.path,
          recorded: { sha256: a.sha256, size: a.size },
          current: currentOf(a, location.path),
          location,
        };
        if (typeof a.repo === "string") entry.repo = a.repo;
        if (typeof a.repo_path === "string") entry.repo_path = a.repo_path;
        if (a.reproducible) entry.reproducible = true;
        if (typeof p.kind === "string") entry.kind = p.kind;
        if (typeof p.direction === "string") entry.direction = p.direction;
        if (typeof p.validated === "boolean") entry.validated = p.validated;
        if (typeof p.prior === "number") entry.prior = p.prior;
        if (typeof p.updated === "number") entry.updated = p.updated;
        if (typeof p.rationale === "string") entry.rationale = p.rationale;
        if (typeof p.source === "string") entry.source = p.source;
        if (commit) {
          entry.commit = commit;
          if (resolved) entry.commit_resolved = resolved;
          if (resolveError) entry.commit_error = resolveError;
        }
        attachments.push(entry);
        pathOfEntry.push(location.path);

        let bySha = versionAcc.get(location.path);
        if (!bySha) { bySha = new Map(); versionAcc.set(location.path, bySha); }
        let v = bySha.get(a.sha256);
        if (!v) { v = { sha256: a.sha256, size: a.size, seqs: [], hyps: [] }; bySha.set(a.sha256, v); }
        if (!v.seqs.includes(e.seq)) v.seqs.push(e.seq);
        if (!v.hyps.includes(hyp)) v.hyps.push(hyp);
      }
    }

    // Git estado em batch (agrupa por repo root; 1 spawn por comando por repo).
    const existing = [...new Set(pathOfEntry.filter((p) => existsSync(p)))];
    const gitStates = gitFileStates(existing);
    const gitByPath = new Map(existing.map((p, i) => [p, gitStates[i]]));
    attachments.forEach((entry, i) => {
      const p = pathOfEntry[i];
      if (entry.current.exists) {
        const gs = gitByPath.get(p);
        if (gs) entry.current.git = gs;
      }
    });

    const attachment_versions: Record<string, AttachmentVersion[]> = {};
    for (const path of [...versionAcc.keys()].sort()) {
      attachment_versions[path] = [...versionAcc.get(path)!.values()]
        .sort((a, b) => a.seqs[0] - b.seqs[0]);
    }

    const attachments_summary = {
      pointers: attachments.length,
      unique_paths: new Set(attachments.map((a) => a.path)).size,
      unique_hashes: new Set(attachments.map((a) => a.recorded.sha256)).size,
      ok: attachments.filter((a) => a.current.status === "ok").length,
      changed: attachments.filter((a) => a.current.status === "changed").length,
      missing: attachments.filter((a) => a.current.status === "missing").length,
      missing_reproducible: attachments.filter((a) => a.reproducible && a.current.status === "missing").length,
      reproducible: attachments.filter((a) => a.reproducible).length,
      git_clean: attachments.filter((a) => a.current.git?.status === "clean").length,
      untracked: attachments.filter((a) => a.current.git?.status === "untracked").length,
      dirty: attachments.filter((a) => a.current.git?.status === "dirty").length,
      outside_git: attachments.filter((a) => a.current.git?.status === "outside-git").length,
    };

    const commits: InspectCommitRef[] = [...commitAcc.entries()]
      .sort((a, b) => a[1].first_seq - b[1].first_seq || a[0].localeCompare(b[0]))
      .map(([sha, st]) => {
        const ref: InspectCommitRef = { sha, evidence_count: st.evidence_count, first_seq: st.first_seq };
        try { ref.resolved = this.resolveCommitFrom(sha, cutoffEvents, { repo: opts.repo }); }
        catch (err) { ref.error = (err as Error).message; }
        return ref;
      });

    const cutoff: InspectReport["cutoff"] = { total_events: all.length, selected_events: cutoffEvents.length };
    if (opts.atSeq !== undefined) cutoff.atSeq = opts.atSeq;
    if (opts.atTime !== undefined) cutoff.atTime = opts.atTime;

    return {
      registry: this.path,
      generated_at: nowIso(),
      cutoff,
      chain: this.verify(),
      commit_aliases: this.checkCommitAliases(),
      hypotheses,
      attachments,
      attachments_summary,
      attachment_versions,
      commits,
      events: viewEvents,
    };
  }
  inspectReport = this.inspect;

  /** Reconfere TODO pointer de anexo do registry contra os arquivos em disco.
   *  E' a guarda que faltava: a prosa e os anexos nao estao na cadeia, mas os seus
   *  sha256 estao -- entao editar um anexo (ou um documento) passa a ser detectavel. */
  checkAttachments(opts: { requirePresent?: boolean } = {}): {
    ok: boolean;
    checked: number;
    /** Pointers cujo arquivo existe e cujo sha256/size foi conferido com sucesso. */
    verified: number;
    /** Anexos reproduzíveis ausentes: não são falha, mas o hash NÃO foi conferido. */
    missingReproducible: { hyp: string; path: string }[];
    bad: { hyp: string; path: string; why: string }[];
  } {
    const bad: { hyp: string; path: string; why: string }[] = [];
    const missingReproducible: { hyp: string; path: string }[] = [];
    let checked = 0;
    let verified = 0;
    if (!existsSync(this.path)) return { ok: true, checked: 0, verified: 0, missingReproducible, bad };
    const events = this.events();
    const pendingGit: { hyp: string; path: string }[] = [];
    for (const e of events) {
      if (e.type !== "evidence" && e.type !== "attach_evidence") continue;
      const at = (e.payload as { attachments?: AttachmentPointer[] })?.attachments;
      const hyp = (e.payload as { hyp?: string })?.hyp ?? "?";
      for (const a of at ?? []) {
        checked += 1;
        const loc = this.resolveAttachmentLocationFrom(a, events);
        const path = loc.path;
        if (!existsSync(path)) {
          if (a.reproducible) {
            missingReproducible.push({ hyp, path });
            if (opts.requirePresent) bad.push({ hyp, path, why: "reproduzivel ausente (sha256 nao verificado)" });
          } else {
            bad.push({ hyp, path, why: "sumiu" });
          }
          continue;
        }
        const now = pointerOf(path);
        if (now.sha256 !== a.sha256) { bad.push({ hyp, path, why: "conteudo mudou" }); continue; }
        if (now.size !== a.size) { bad.push({ hyp, path, why: "tamanho diferente" }); continue; }
        verified += 1;
        if (a.reproducible) continue;
        pendingGit.push({ hyp, path });
      }
    }
    // STRICT: além de bater o conteúdo, o arquivo precisa estar commitado e
    // limpo no Git, senão um clone não reproduz esta evidence.
    const uniquePaths = [...new Set(pendingGit.map((p) => p.path))];
    const gitStates = gitFileStates(uniquePaths);
    const gitMap = new Map(uniquePaths.map((p, i) => [p, gitStates[i]]));
    for (const { hyp, path } of pendingGit) {
      const gs = gitMap.get(path)!;
      if (gs.status === "clean") continue;
      const why = gs.status === "untracked" ? "untracked (fora do git)"
        : gs.status === "dirty" ? "dirty (difere do HEAD)"
        : gs.status === "outside-git" ? "fora de um repo git"
        : `git: ${gs.status}`;
      bad.push({ hyp, path, why });
    }
    return { ok: bad.length === 0, checked, verified, missingReproducible, bad };
  }

  /** Regenera o indice de anexos a partir dos EVENTOS (a tabela e' derivada, entao
   *  adulterar a tabela nao adianta: a verdade esta' no payload, dentro da cadeia). */
  rebuildAttachmentsIndex(): number {
    const out: string[] = [];
    if (existsSync(this.path)) {
      for (const line of readFileSync(this.path, "utf8").split("\n")) {
        const s = line.trim(); if (!s) continue;
        let e: HEPEvent; try { e = JSON.parse(s) as HEPEvent; } catch { continue; }
        const at = (e.payload as { attachments?: AttachmentPointer[] })?.attachments ?? [];
        const hyp = (e.payload as { hyp?: string })?.hyp ?? "?";
        for (const a of at) out.push(JSON.stringify({ hyp, ...a }));
      }
    }
    writeFileSync(attachmentsPathOf(this.path), out.length ? out.join("\n") + "\n" : "");
    return out.length;
  }

  verify(): { ok: boolean; badSeq?: number; legacy?: number } {
    if (!existsSync(this.path)) return { ok: true, legacy: 0 };
    let prev = "0".repeat(64);
    const raw = readFileSync(this.path, "utf8");
    let seq = 0;
    let legacy = 0;
    for (const line of raw.split("\n")) {
      const s = line.trim(); if (!s) continue;
      let e: HEPEvent; try { e = JSON.parse(s) as HEPEvent; } catch { return { ok: false, badSeq: seq + 1 }; }
      seq += 1;
      if (e.seq !== seq || e.prev !== prev) return { ok: false, badSeq: e.seq };
      const exp = eventHash(e);
      if ((e.v ?? 1) < CHAIN_V2) legacy += 1;
      if (e.hash !== exp) return { ok: false, badSeq: e.seq };
      prev = e.hash;
    }
    return { ok: true, legacy };
  }
}
