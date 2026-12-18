// Anexos: o evento carrega o POINTER DE CONTEUDO (sha256 + size), entao a propria
// cadeia cobre o anexo. A tabela ao lado do registry e' indice derivado -- reconstruivel,
// nunca fonte de confianca (por isso adulterar a tabela nao salva um anexo adulterado).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync, existsSync, unlinkSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HEP } from "../dist/index.js";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" });
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "hep-att-"));
  const annex = join(dir, "anexo.txt");
  writeFileSync(annex, "evidencia");
  git(dir, "init", "-q");
  git(dir, "add", "anexo.txt");
  git(dir, "commit", "-q", "-m", "annex");
  const h = new HEP(join(dir, "registry.jsonl"));
  const id = h.propose("a", 0.5);
  h.attachEvidence(id, "analysis", "supports", 0.5, 0.5, "com anexo", "doc.md",
                   false, null, "", undefined, [annex]);
  return { dir, annex, h, id };
}

test("--file grava o pointer INLINE no evento (a cadeia cobre o anexo)", () => {
  const { dir, annex, h } = setup();
  const ev = JSON.parse(readFileSync(h.path, "utf8").trim().split("\n").pop());
  assert.equal(ev.payload.attachments.length, 1);
  assert.equal(ev.payload.attachments[0].path, annex);
  assert.equal(ev.payload.attachments[0].size, 9);
  assert.match(ev.payload.attachments[0].sha256, /^[0-9a-f]{64}$/);
  assert.match(ev.payload.attachments[0].repo, /hep-att-/);
  assert.equal(ev.payload.attachments[0].repo_path, "anexo.txt");
  assert.equal(h.verify().ok, true, "o pointer esta' no payload, entao a cadeia o cobre");
  assert.equal(h.checkAttachments().ok, true);
  assert.equal(existsSync(join(dir, "attachments.jsonl")), true, "indice ao lado do registry");
});

test("editar o ANEXO e' detectado -- e adulterar a TABELA nao salva", () => {
  const { dir, annex, h } = setup();
  appendFileSync(annex, "x");
  const r = h.checkAttachments();
  assert.equal(r.ok, false);
  assert.equal(r.bad[0].path, annex);
  assert.equal(r.bad[0].why, "conteudo mudou");
  // a tabela e' DERIVADA do payload: regenera-la nao muda nada (e nao esconde o anexo)
  const idx = join(dir, "attachments.jsonl");
  const before = readFileSync(idx, "utf8");
  h.rebuildAttachmentsIndex();
  assert.equal(readFileSync(idx, "utf8"), before, "reconstrucao devolve o mesmo (vem do payload)");
  assert.equal(h.checkAttachments().ok, false, "e o anexo adulterado continua acusado");
});

test("adulterar o POINTER no evento quebra a cadeia", () => {
  const { h } = setup();
  const linhas = readFileSync(h.path, "utf8").trim().split("\n").map((l, i) => {
    if (i !== 1) return l;
    const e = JSON.parse(l);
    e.payload.attachments[0].sha256 = "0".repeat(64);   // mente sobre o anexo
    return JSON.stringify(e);
  });
  writeFileSync(h.path, linhas.join("\n") + "\n");
  assert.equal(h.verify().ok, false, "o payload esta' na cadeia: mentir quebra o hash");
});

test("STRICT: anexo untracked ou dirty e' recusado no attach", () => {
  const { dir, annex, h, id } = setup();
  const novel = join(dir, "novo.txt");
  writeFileSync(novel, "nao commitado");
  assert.throws(
    () => h.attachEvidence(id, "analysis", "supports", 0.5, 0.5, "x", "", false, null, "", undefined, [novel]),
    /untracked/,
  );
  writeFileSync(annex, "mexido sem commit");
  assert.throws(
    () => h.attachEvidence(id, "analysis", "supports", 0.5, 0.5, "y", "", false, null, "", undefined, [annex]),
    /dirty/,
  );
});

test("STRICT: checkAttachments acusa arquivo que saiu do git (untracked) mesmo com hash batendo", () => {
  const { dir, annex, h } = setup();
  git(dir, "rm", "--cached", "-q", "anexo.txt");
  const r = h.checkAttachments();
  assert.equal(r.ok, false);
  assert.equal(r.bad[0].why, "untracked (fora do git)");
});

test("reproducible POR ARQUIVO aceita saída untracked (h5), confere hash se presente e tolera ausência", () => {
  const dir = mkdtempSync(join(tmpdir(), "hep-repro-"));
  const h5 = join(dir, "saida.h5");
  writeFileSync(h5, "binario-grande");
  const h = new HEP(join(dir, "registry.jsonl"));
  const id = h.propose("repro", 0.5);
  h.attachEvidence(id, "simulation", "supports", 0.5, 0.8, "saida gerada", "run.log",
                   true, null, "", undefined, [{ path: h5, reproducible: true }]);
  const ev = JSON.parse(readFileSync(h.path, "utf8").trim().split("\n").pop());
  assert.equal(ev.payload.attachments[0].reproducible, true);
  const good = h.checkAttachments();
  assert.equal(good.ok, true);
  assert.equal(good.verified, 1);
  assert.equal(good.missingReproducible.length, 0);

  // presente e diferente -> detecta drift
  writeFileSync(h5, "outro binario");
  const bad = h.checkAttachments();
  assert.equal(bad.ok, false);
  assert.equal(bad.bad[0].why, "conteudo mudou");
  assert.equal(bad.verified, 0);

  // ausente (clone limpo sem h5) é aceitável, mas REPORTADO como não verificado
  unlinkSync(h5);
  const missing = h.checkAttachments();
  assert.equal(missing.ok, true);
  assert.equal(missing.verified, 0);
  assert.equal(missing.missingReproducible.length, 1);
  assert.equal(missing.missingReproducible[0].path, h5);
  // --require-present transforma a ausência em erro
  const strict = h.checkAttachments({ requirePresent: true });
  assert.equal(strict.ok, false);
  assert.match(strict.bad[0].why, /reproduzivel ausente/);
  const ins = h.inspect();
  assert.equal(ins.attachments[0].reproducible, true);
  assert.equal(ins.attachments[0].current.status, "missing");
  assert.equal(ins.attachments_summary.reproducible, 1);
  assert.equal(ins.attachments_summary.missing_reproducible, 1);
});

test("reproducible é POR ARQUIVO: mistura estrito + gerado no mesmo evidence", () => {
  const { dir, annex, h, id } = setup();
  const h5 = join(dir, "gerado.h5");
  writeFileSync(h5, "h5");
  h.attachEvidence(id, "analysis", "supports", 0.5, 0.5, "misto", "", false, null, "", undefined, [
    annex,
    { path: h5, reproducible: true },
  ]);
  const ev = JSON.parse(readFileSync(h.path, "utf8").trim().split("\n").pop());
  assert.equal(ev.payload.attachments.length, 2);
  assert.equal(ev.payload.attachments[0].path, annex);
  assert.equal(ev.payload.attachments[0].reproducible, undefined);
  assert.equal(ev.payload.attachments[1].path, h5);
  assert.equal(ev.payload.attachments[1].reproducible, true);
  // o h5 sem a marca continua sendo recusado (strict)
  assert.throws(
    () => h.attachEvidence(id, "analysis", "supports", 0.5, 0.5, "x", "", false, null, "", undefined, [h5]),
    /untracked/,
  );
});

test("CLI: evidence --reproducible-file marca só aquele arquivo", () => {
  const dir = mkdtempSync(join(tmpdir(), "hep-repro-cli-"));
  const reg = join(dir, "registry.jsonl");
  const h5 = join(dir, "out.h5");
  writeFileSync(h5, "h5");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const out = run("propose", "--registry", reg, "--statement", "x", "--prior", "0.5");
  const id = out.match(/hyp_[0-9a-f]+/)[0];
  run("evidence", "--registry", reg, "--hyp", id, "--kind", "simulation", "--direction", "supports",
      "--prior", "0.5", "--updated", "0.8", "--rationale", "r", "--reproducible-file", h5);
  const ev = JSON.parse(readFileSync(reg, "utf8").trim().split("\n").pop());
  assert.equal(ev.payload.attachments[0].reproducible, true);
  assert.equal(ev.payload.attachments[0].sha256.length, 64);
  // check CLI explicita que o arquivo reproduzível ausente NÃO foi verificado
  unlinkSync(h5);
  const chk = run("attachments", "--check", "--registry", reg);
  assert.match(chk, /0 hash-verified, 1 missing reproducible \(hash not verified\)/);
  assert.match(chk, /ABSENT .*sha256 NOT checked/);
  assert.match(chk, /could not be verified/);
  const strict = spawnSync(process.execPath, [cli, "attachments", "--check", "--require-present", "--registry", reg], { encoding: "utf8" });
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /BAD .*reproduzivel ausente/);
});
