#!/usr/bin/env node
import { HEP, parseFilterRepoCommitMap } from "./index.js";
import type { AttachmentInput, CommitMapping } from "./index.js";
import { bestCkpt, colorsEnabled, loadNodes } from "./tree.js";
import { renderTree } from "./tree.js";

function help() {
  console.log(`hep — Hypothesis Evolution Protocol (arXiv:2607.09195v1)

Usage:
  hep propose  --statement "..." --prior 0.5 [--mechanism de-novo|inspired-by|refine|merge] [--parents hyp_a,hyp_b] [--testable "..."]
  hep evidence --hyp hyp_XXXX --kind simulation --direction supports --prior 0.5 --updated 0.65 --rationale "..." [--source run.log] [--bpb 1.2] [--commit abc] [--file PATH ...] [--reproducible-file PATH ...] [--no-validate]
  hep refine   --parent hyp_XXXX --statement "..." --prior 0.6 --rationale "..."
  hep merge    --parents hyp_a,hyp_b --statement "..." --prior 0.7 --rationale "..."
  hep transition --hyp hyp_XXXX --state supported|refuted|dormant|under_test|proposed
  hep list [--json]
  hep get --hyp hyp_XXXX [--resolve-commits] [--repo NAME]
  hep attachments [--check] [--require-present]  # regenera/confere o indice de anexos; --require-present transforma reproduzivel ausente em erro
  hep inspect [--hyp ID] [--at-seq N] [--at-time ISO] [--repo NAME] [--events] [--json]
      Visao completa: estado das hipoteses, anexos (sha256/size gravado vs. atual),
      versoes historicas por path, commits referenciados/aliases e timeline.
      --at-seq/--at-time fazem replay do estado naquele evento/data.
  hep commit-map --repo NAME (--map OLD=NEW|pruned ... | --from-filter-repo FILE)
                 [--repo-url-before URL] [--repo-url-after URL] [--archive NAME] [--reason "..."]
  hep commit-map --list [--repo NAME]
  hep resolve-commit <sha> [--repo NAME] [--json]
  hep check-commits          # valida o grafo de aliases de commit
  hep repo-move --from-repo NAME --to-repo NAME [--from-url URL] [--to-url URL]
                [--path-map FROM=TO ...] [--reason "..."]
  hep repo-move --list [--json]   # move de anexos entre repos (append-only)
  hep resolve-attachment <path> [--repo NAME] [--json]
  hep verify
  hep status
  hep tree [--registry PATH] [--type auto|hep|ckpt] [--no-color]
      ASCII DAG of the registry (works for hep/ AND ckpt/ registries).
      Ids are colored deterministically; colors off when piped or NO_COLOR.
`);
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function flag(name: string): boolean { return process.argv.includes(`--${name}`); }
/** Todas as ocorrencias de `--name v` (para flags repetiveis, como `--file`). */
function argAll(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => { if (a === `--${name}` && process.argv[i + 1]) out.push(process.argv[i + 1]); });
  return out;
}
/** Anexos preservando a ordem: --file (estrito git) e --reproducible-file
 *  (gerado/reproduzível) podem se misturar no mesmo comando. */
function attachmentArgs(): AttachmentInput[] {
  const out: AttachmentInput[] = [];
  const argv = process.argv;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--file" && argv[i + 1]) out.push(argv[i + 1]);
    else if (argv[i] === "--reproducible-file" && argv[i + 1]) out.push({ path: argv[i + 1], reproducible: true });
  }
  return out;
}
function parseMapSpec(spec: string): CommitMapping {
  const i = spec.indexOf("=");
  if (i <= 0 || i === spec.length - 1) throw new Error(`--map expects OLD=NEW or OLD=pruned (got "${spec}")`);
  const old = spec.slice(0, i).trim();
  const val = spec.slice(i + 1).trim();
  if (/^(pruned|deleted|null)$/i.test(val) || /^0+$/.test(val)) return { old, new: null, status: "pruned" };
  return { old, new: val, status: "rewritten" };
}
function parsePathMap(spec: string): { from: string; to: string } {
  const i = spec.indexOf("=");
  if (i <= 0 || i === spec.length - 1) throw new Error(`--path-map expects FROM=TO (got "${spec}")`);
  return { from: spec.slice(0, i).trim(), to: spec.slice(i + 1).trim() };
}

const cmd = process.argv[2];
const at = arg("at");
// O CAMINHO DO REGISTRO E' HONRADO EM TODOS OS SUBCOMANDOS. Antes, so' `tree`
// lia --registry; os outros usavam o default em SILENCIO, entao um
// --registry debug/... escrevia no registro errado sem avisar. Um registro de
// debug a ir parar ao registro da ciencia e' a classe de erro em que o
// consumidor adivinha, e a causa aparece longe do sintoma.
const h = new HEP(arg("registry") ?? `${process.cwd()}/hep/registry.jsonl`);

if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") { help(); process.exit(0); }

try {
  if (cmd === "propose") {
    const statement = arg("statement"); const prior = arg("prior");
    if (!statement || !prior) throw new Error("--statement and --prior required");
    const mechanism = arg("mechanism") ?? "de-novo";
    const parents = (arg("parents") ?? "").split(",").filter(Boolean);
    const testable = arg("testable");
    const id = h.propose(statement, Number(prior), mechanism, parents, testable, at);
    console.log(`proposed ${id}`);
  } else if (cmd === "evidence" || cmd === "attach-evidence") {
    const hyp = arg("hyp"); const kind = arg("kind") ?? "analysis";
    const direction = arg("direction"); const prior = arg("prior"); const updated = arg("updated");
    const rationale = arg("rationale");
    if (!hyp || !direction || !prior || !updated || !rationale) throw new Error("--hyp --direction --prior --updated --rationale required");
    const validated = !flag("no-validate");
    const ev = h.attachEvidence(hyp, kind, direction, Number(prior), Number(updated), rationale, arg("source") ?? "", validated, arg("bpb") ? Number(arg("bpb")) : null, arg("commit") ?? "", at, attachmentArgs());
    console.log(`evidence recorded for ${hyp} (${(ev.payload as Record<string, unknown>)["direction"]}, validated=${validated})`);
  } else if (cmd === "refine") {
    const parent = arg("parent"); const statement = arg("statement"); const prior = arg("prior");
    if (!parent || !statement || !prior) throw new Error("--parent --statement --prior required");
    const id = h.refineHypothesis(parent, statement, Number(prior), arg("rationale") ?? "", arg("testable"), at);
    console.log(`refined ${id} from ${parent}`);
  } else if (cmd === "merge") {
    const parents = (arg("parents") ?? "").split(",").filter(Boolean);
    const statement = arg("statement"); const prior = arg("prior");
    if (!parents.length || !statement || !prior) throw new Error("--parents --statement --prior required");
    const id = h.mergeHypotheses(parents, statement, Number(prior), arg("rationale") ?? "", arg("testable"), at);
    console.log(`merged ${id} from ${parents.join(",")}`);
  } else if (cmd === "transition") {
    const hyp = arg("hyp"); const state = arg("state");
    if (!hyp || !state) throw new Error("--hyp and --state required");
    h.transition(hyp, state, at);
    console.log(`transitioned ${hyp} -> ${state}`);
  } else if (cmd === "attachments") {
    if (flag("check")) {
      const r = h.checkAttachments({ requirePresent: flag("require-present") });
      console.log(`checked ${r.checked} attachment pointer(s): ${r.verified} hash-verified, ${r.missingReproducible.length} missing reproducible (hash not verified)`);
      if (!r.ok) {
        for (const b of r.bad) console.error(`BAD ${b.hyp} ${b.path} (${b.why})`);
        process.exit(1);
      }
      for (const m of r.missingReproducible) {
        console.log(`ABSENT ${m.hyp} ${m.path} (reproducible file not present; sha256 NOT checked — regenerate and rerun to verify)`);
      }
      if (r.missingReproducible.length) {
        console.log(`all ${r.verified} present attachment(s) match their recorded sha256; ${r.missingReproducible.length} absent reproducible file(s) could not be verified`);
      } else {
        console.log("all attachments match their recorded sha256");
      }
    } else {
      console.log(`wrote ${h.rebuildAttachmentsIndex()} pointer(s) to the attachment index`);
    }
  } else if (cmd === "inspect") {
    const report = h.inspect({
      hyp: arg("hyp"),
      atSeq: arg("at-seq") !== undefined ? Number(arg("at-seq")) : undefined,
      atTime: arg("at-time"),
      repo: arg("repo"),
    });
    if (flag("json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const c = report.chain;
      console.log(`registry: ${report.registry}`);
      const cut = report.cutoff;
      console.log(`events: ${cut.total_events} total, ${cut.selected_events} selected` +
        (cut.atSeq !== undefined ? ` (at-seq ${cut.atSeq})` : "") +
        (cut.atTime !== undefined ? ` (at-time ${cut.atTime})` : ""));
      console.log(`chain: ${c.ok ? "ok" : `BAD at seq ${c.badSeq}`}${c.legacy ? ` (${c.legacy} legacy v1 events)` : ""}`);
      const ca = report.commit_aliases;
      console.log(`commit aliases: ${ca.ok ? "ok" : "BAD"} (${ca.checked} checked)`);
      for (const e of ca.errors) console.error(`BAD ${e}`);
      const s = report.attachments_summary;
      console.log(`attachments: ${s.pointers} pointer(s), ${s.unique_paths} path(s), ${s.unique_hashes} hash(es): ok=${s.ok} changed=${s.changed} missing=${s.missing} reproducible=${s.reproducible} git(clean=${s.git_clean} untracked=${s.untracked} dirty=${s.dirty} outside=${s.outside_git})`);
      console.log(`hypotheses: ${Object.keys(report.hypotheses).length}   commits referenced: ${report.commits.length}`);
      for (const [id, d] of Object.entries(report.hypotheses)) {
        console.log(`  ${id}  ${d.state}  P=${d.belief.toFixed(2)}  evidence=${d.evidence.length}  ${d.statement.slice(0, 70)}`);
      }
      if (report.commits.length) {
        console.log("commits:");
        for (const cr of report.commits) {
          if (cr.error) { console.log(`  ${cr.sha}  BAD ${cr.error}`); continue; }
          const r = cr.resolved!;
          const target = r.status === "unmapped" ? r.original : `${r.original} -> ${r.commit ?? "pruned"} (${r.status}${r.repo ? `; ${r.repo}` : ""})`;
          console.log(`  ${target}  evidence=${cr.evidence_count}`);
        }
      }
      for (const a of report.attachments) {
        const cur = a.current.status === "ok" ? "ok"
          : a.current.status === "missing"
            ? (a.reproducible ? "MISSING(absent,reproducible;sha256-not-verified)" : "MISSING")
            : `CHANGED(now sha256=${a.current.sha256 ?? "?"} size=${a.current.size ?? "?"})`;
        const git = a.current.git ? `  git=${a.current.git.status}` : "";
        const loc = a.location?.moved ? `  located=${a.location.repo ?? "?"}:${a.location.path}` : "";
        console.log(`  ${cur}${git}  seq=${a.seq}  ${a.hyp}  ${a.path}${a.reproducible ? "  (reproducible)" : ""}  sha256=${a.recorded.sha256}  size=${a.recorded.size}` + (a.commit_resolved ? `  commit->${a.commit_resolved.commit ?? "pruned"}` : "") + loc);
      }
      if (flag("events")) {
        console.log("events:");
        for (const ev of report.events) {
          const p = ev.payload as Record<string, unknown>;
          const extra = p.hyp ? ` hyp=${p.hyp}` : "";
          console.log(`  seq=${ev.seq} ${ev.ts} ${ev.type}${extra}`);
        }
      }
    }
  } else if (cmd === "commit-map") {
    if (flag("list")) {
      const maps = h.listCommitMaps(arg("repo"));
      if (flag("json")) console.log(JSON.stringify(maps, null, 2));
      else {
        for (const ev of maps) {
          console.log(`seq ${ev.seq} ${ev.ts} repo=${ev.payload.repo} mappings=${ev.payload.map.length}`);
          for (const m of ev.payload.map) {
            console.log(`  ${m.old} -> ${m.new ?? "pruned"}${m.archive ? ` (archive: ${m.archive})` : ""}`);
          }
        }
      }
    } else {
      const repo = arg("repo");
      if (!repo) throw new Error("--repo required");
      const maps: CommitMapping[] = argAll("map").map(parseMapSpec);
      const fr = arg("from-filter-repo");
      if (fr) maps.push(...parseFilterRepoCommitMap(fr));
      if (!maps.length) throw new Error("provide --map OLD=NEW|pruned or --from-filter-repo FILE");
      const ev = h.recordCommitMap(repo, maps, {
        repoUrlBefore: arg("repo-url-before"),
        repoUrlAfter: arg("repo-url-after"),
        archive: arg("archive"),
        reason: arg("reason"),
        ts: at,
      });
      console.log(`recorded ${maps.length} commit mapping(s) for ${repo} (seq ${ev.seq})`);
    }
  } else if (cmd === "resolve-commit") {
    const pos = process.argv[3] && !process.argv[3].startsWith("-") ? process.argv[3] : undefined;
    const sha = arg("commit") ?? pos;
    if (!sha) throw new Error("resolve-commit needs a SHA (positional or --commit)");
    const r = h.resolveCommit(sha, { repo: arg("repo") });
    if (flag("json")) console.log(JSON.stringify(r, null, 2));
    else if (r.status === "unmapped") console.log(`${r.original} (unmapped)`);
    else console.log(`${r.original} -> ${r.commit ?? "pruned"} (${r.status}${r.repo ? `; repo ${r.repo}` : ""})`);
  } else if (cmd === "check-commits") {
    const r = h.checkCommitAliases();
    console.log(`checked ${r.checked} commit mapping(s)`);
    if (!r.ok) {
      for (const e of r.errors) console.error(`BAD ${e}`);
      process.exit(1);
    }
    console.log("commit aliases ok");
  } else if (cmd === "repo-move") {
    if (flag("list")) {
      const moves = h.listRepoMoves();
      if (flag("json")) console.log(JSON.stringify(moves, null, 2));
      else {
        for (const ev of moves) {
          console.log(`seq ${ev.seq} ${ev.ts} ${ev.payload.from_repo} -> ${ev.payload.to_repo}` +
            `${ev.payload.paths?.length ? ` paths=${ev.payload.paths.map((p) => `${p.from}=>${p.to}`).join(",")}` : ""}`);
        }
      }
    } else {
      const from = arg("from-repo"), to = arg("to-repo");
      if (!from || !to) throw new Error("--from-repo and --to-repo required");
      const ev = h.recordRepoMove(from, to, {
        fromUrl: arg("from-url"),
        toUrl: arg("to-url"),
        paths: argAll("path-map").map(parsePathMap),
        reason: arg("reason"),
        ts: at,
      });
      console.log(`recorded repo move ${from} -> ${to} (seq ${ev.seq})`);
    }
  } else if (cmd === "resolve-attachment") {
    const pos = process.argv[3] && !process.argv[3].startsWith("-") ? process.argv[3] : undefined;
    const p = arg("path") ?? pos;
    if (!p) throw new Error("resolve-attachment needs a path (positional or --path)");
    const r = h.resolveAttachmentLocation(p, { repo: arg("repo") });
    if (flag("json")) console.log(JSON.stringify(r, null, 2));
    else console.log(`${r.original_path}${r.original_repo ? ` [${r.original_repo}]` : ""} -> ${r.path}${r.repo ? ` [${r.repo}]` : ""}${r.moved ? "" : " (unmoved)"}`);
  } else if (cmd === "list" || cmd === "status") {
    const s = h.status();
    if (flag("json")) { console.log(JSON.stringify(s, null, 2)); }
    else {
      console.log(`${"hyp".padEnd(12)}${"state".padEnd(12)}${"belief".padStart(7)}  mechanism   statement`);
      for (const [hid, d] of Object.entries(s)) {
        const v = d as { state: string; belief: number; mechanism: string; statement: string };
        console.log(`${hid.padEnd(12)}${v.state.padEnd(12)}${v.belief.toFixed(2).padStart(7)}  ${v.mechanism.padEnd(10)} ${v.statement.slice(0, 60)}`);
      }
      console.log(`\n${Object.keys(s).length} hypotheses`);
    }
  } else if (cmd === "get") {
    const hyp = arg("hyp"); if (!hyp) throw new Error("--hyp required");
    const r = h.getHypothesis(hyp, flag("resolve-commits")
      ? { resolveCommits: true, repo: arg("repo") }
      : undefined);
    if (!r) { console.error(`not found: ${hyp}`); process.exit(1); }
    console.log(JSON.stringify(r, null, 2));
  } else if (cmd === "tree") {
    const regPath = arg("registry") ?? `${process.cwd()}/hep/registry.jsonl`;
    const type = (arg("type") ?? "auto") as "auto" | "hep" | "ckpt";
    if (type !== "auto" && type !== "hep" && type !== "ckpt") throw new Error("--type must be auto|hep|ckpt");
    const { nodes, flavor } = loadNodes(regPath, type);
    const color = colorsEnabled(flag("no-color") ? false : undefined);
    const out = renderTree(nodes, { color, starId: flavor === "ckpt" ? bestCkpt(nodes) : null });
    console.log(out);
  } else if (cmd === "verify") {
    const r = h.verify();
    console.log(r.ok ? "registry ok — hash chain valid" : `registry BAD at seq ${r.badSeq}`);
    process.exit(r.ok ? 0 : 1);
  } else { help(); process.exit(1); }
} catch (e) {
  console.error(`error: ${(e as Error).message}`);
  process.exit(1);
}
