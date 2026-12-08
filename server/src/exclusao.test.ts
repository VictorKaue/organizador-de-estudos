import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SCHEMA_VERSION, configSchema } from "@estudos/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agenda } from "./agenda";
import { criarApp } from "./app";
import { DiscoMemoria } from "./disco";
import { DiscoNode } from "./disco-node";
import { CaminhoInvalido } from "./erros";
import { Flashcards } from "./flashcards";
import { Store } from "./fs-store";
import { criarAppNucleo } from "./nucleo";
import { Pratica } from "./pratica";
import { StoreBase } from "./store";

const H = { host: "localhost:4317", "content-type": "application/json" };
/** Datas bem no futuro: os blocos e prazos continuam no .ics em qualquer dia em que o teste rode. */
const DATA = "2099-03-10";

let pasta: string;
let store: Store;
let app: ReturnType<typeof criarApp>;

const raiz = (...p: string[]) => path.join(store.raiz, ...p);
const existe = (...p: string[]) =>
  stat(raiz(...p)).then(
    () => true,
    () => false,
  );
const chama = (url: string, method = "GET") => app.request(url, { method, headers: H });
const urlMat = (ctx: string, mat: string) => `/api/contextos/${ctx}/materias/${mat}`;
const bloco = (ctx: string, mat: string, titulo: string) =>
  new Agenda(store).criarManual({ data: DATA, ctx, mat, titulo, minutos: 30 });

beforeEach(async () => {
  pasta = await mkdtemp(path.join(tmpdir(), "estudos-exclusao-"));
  store = new Store(path.join(pasta, "dados"));
  await store.iniciar();
  await store.criarContexto({ nome: "Academy" });
  await store.criarMateria("academy", { nome: "Swift", prazo: DATA });
  await store.criarMateria("academy", { nome: "Design" });
  await store.criarContexto({ nome: "Faculdade" });
  await store.criarMateria("faculdade", { nome: "Swift" }); // mesmo id em outro contexto
  app = criarApp(store);
});
afterEach(async () => {
  await rm(pasta, { recursive: true, force: true });
});

/** Quatro status na matéria excluída e um planejado em cada matéria vizinha. */
async function montarAgenda() {
  const agenda = new Agenda(store);
  for (const status of ["planejado", "feito", "pulado", "perdido"] as const) {
    const b = await bloco("academy", "swift", `swift-${status}`);
    if (status !== "planejado") await agenda.atualizar(b.id, { status });
  }
  await bloco("academy", "design", "design-planejado");
  await bloco("faculdade", "swift", "outro-planejado");
}
const titulos = async () => (await new Agenda(store).ler()).blocos.map((b) => b.titulo).sort();

describe("excluir matéria", () => {
  it("a prévia conta o que será apagado", async () => {
    await new Pratica(store).criarExercicio("academy", "swift", {
      titulo: "Optionals",
      tipo: "discursiva",
      topico: null,
      dificuldade: 2,
      enunciado: "?",
      alternativas: [],
      gabarito: "",
      resolucao: "",
      correcao: "autoavaliacao",
      fonte: null,
      tags: [],
    });
    await new Flashcards(store).criar("academy", "swift", { frente: "a", verso: "b" });
    await store.salvarArquivo("academy", "swift", "notas", "a.md", "# A", null);
    await store.salvarArquivo("academy", "swift", "planos", "p.md", "# P", null);
    await store.salvarDoc("academy", "swift", "slides.pdf", new Uint8Array([1]));
    await mkdir(raiz("contextos/academy/swift/docs/sub"), { recursive: true });
    await writeFile(raiz("contextos/academy/swift/docs/sub/foto.png"), "x");
    await writeFile(raiz("contextos/academy/swift/docs/.DS_Store"), "x");
    await montarAgenda();

    const r = await chama(`${urlMat("academy", "swift")}/exclusao`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      nome: "Swift",
      materias: 1,
      exercicios: 1,
      flashcards: 1,
      notas: 1,
      planos: 1,
      visualizacoes: 0,
      docs: 2,
      blocosPlanejados: 1,
    });
  });

  it("apaga só a pasta dela, limpa os planejados, regera .ics e resumo e preserva o histórico", async () => {
    await montarAgenda();
    await new Pratica(store).registrarSessao({
      ctx: "academy",
      mat: "swift",
      inicio: "2026-10-01T10:00:00.000Z",
      fim: "2026-10-01T10:30:00.000Z",
    });
    const sessoes = await readFile(raiz("progresso/sessoes.jsonl"), "utf8");
    await writeFile(raiz("relatorios/2026-10-01-semanal.md"), "# Semana");

    const r = await chama(urlMat("academy", "swift"), "DELETE");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, blocosRemovidos: 1 });

    expect(await existe("contextos/academy/swift")).toBe(false);
    expect(await existe("contextos/academy/design/materia.json")).toBe(true);
    expect(await existe("contextos/faculdade/swift/materia.json")).toBe(true);
    expect(await titulos()).toEqual(
      ["design-planejado", "outro-planejado", "swift-feito", "swift-perdido", "swift-pulado"],
    );
    expect(await readFile(raiz("progresso/sessoes.jsonl"), "utf8")).toBe(sessoes);
    expect(await readFile(raiz("relatorios/2026-10-01-semanal.md"), "utf8")).toBe("# Semana");

    const ics = await readFile(raiz("agenda/estudos.ics"), "utf8");
    expect(ics).toContain("SUMMARY:Estudar: design-planejado");
    expect(ics).not.toContain("swift-planejado");
    expect(ics).not.toContain("prazo-academy-swift");
    const resumo = JSON.parse(await readFile(raiz("progresso/resumo.json"), "utf8")) as {
      materias: Array<{ ctx: string; id: string }>;
    };
    expect(resumo.materias.map((m) => `${m.ctx}/${m.id}`).sort()).toEqual(["academy/design", "faculdade/swift"]);

    // As telas que leem a pasta continuam funcionando com sessões e blocos órfãos.
    for (const url of ["/api/hoje", "/api/desempenho", "/api/agenda.ics", "/api/revisoes"]) {
      expect((await chama(url)).status, url).toBe(200);
    }
    expect((await chama(urlMat("academy", "swift"))).status).toBe(404);
    expect((await chama(urlMat("academy", "swift"), "DELETE")).status).toBe(404);
  });

  it("com arquivos em docs/ recusa sem confirmação, sem apagar nada", async () => {
    await montarAgenda();
    await store.salvarDoc("academy", "swift", "a.pdf", new Uint8Array([1]));
    await store.salvarDoc("academy", "swift", "b.pdf", new Uint8Array([2]));
    const antes = await titulos();

    for (const query of ["", "?confirmarDocs=0", "?confirmarDocs=true"]) {
      const r = await chama(`${urlMat("academy", "swift")}${query}`, "DELETE");
      expect(r.status, query).toBe(409);
      expect(await r.json()).toMatchObject({ codigo: "docs-sem-confirmacao", arquivos: 2 });
    }
    expect(await existe("contextos/academy/swift/docs/a.pdf")).toBe(true);
    expect(await titulos()).toEqual(antes);

    const ok = await chama(`${urlMat("academy", "swift")}?confirmarDocs=1`, "DELETE");
    expect(ok.status).toBe(200);
    expect(await existe("contextos/academy/swift")).toBe(false);
  });

  it("com blocos.json inválido recusa antes de apagar", async () => {
    await writeFile(raiz("agenda/blocos.json"), "{ quebrado");
    const r = await chama(urlMat("academy", "swift"), "DELETE");
    expect(r.status).toBe(400);
    expect(await existe("contextos/academy/swift/materia.json")).toBe(true);
  });
});

describe("excluir contexto", () => {
  it("apaga o contexto com todas as matérias e só os planejados dele", async () => {
    await montarAgenda();
    const previa = await (await chama("/api/contextos/academy/exclusao")).json();
    expect(previa).toMatchObject({ nome: "Academy", materias: 2, docs: 0, blocosPlanejados: 2 });

    const r = await chama("/api/contextos/academy", "DELETE");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, blocosRemovidos: 2 });
    expect(await existe("contextos/academy")).toBe(false);
    expect(await existe("contextos/faculdade/swift/materia.json")).toBe(true);
    expect(await titulos()).toEqual(["outro-planejado", "swift-feito", "swift-perdido", "swift-pulado"]);
    expect(await readFile(raiz("agenda/estudos.ics"), "utf8")).not.toContain("design-planejado");
    const lista = (await (await chama("/api/contextos")).json()) as Array<{ id: string }>;
    expect(lista.map((c) => c.id)).toEqual(["faculdade"]);
    expect((await chama("/api/contextos/academy", "DELETE")).status).toBe(404);
  });

  it("soma os docs/ de todas as matérias e exige confirmação", async () => {
    await store.salvarDoc("academy", "swift", "a.pdf", new Uint8Array([1]));
    await store.salvarDoc("academy", "design", "b.pdf", new Uint8Array([2]));
    // Pasta sem materia.json válido também seria apagada: os docs dela contam.
    await mkdir(raiz("contextos/academy/resto/docs"), { recursive: true });
    await writeFile(raiz("contextos/academy/resto/docs/c.pdf"), "x");

    const r = await chama("/api/contextos/academy", "DELETE");
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ codigo: "docs-sem-confirmacao", arquivos: 3 });
    expect(await existe("contextos/academy/swift/docs/a.pdf")).toBe(true);

    expect((await chama("/api/contextos/academy?confirmarDocs=1", "DELETE")).status).toBe(200);
    expect(await existe("contextos/academy")).toBe(false);
  });
});

describe("ids inválidos e caminhos fora de contextos/", () => {
  it("a API recusa e nada é apagado", async () => {
    const ruins = ["..%2F..", "%2E%2E%2Frelatorios", "..%5C..", "Academy", "a.b", "a%00", "-a"];
    for (const ruim of ruins) {
      for (const url of [
        `/api/contextos/${ruim}?confirmarDocs=1`,
        `${urlMat("academy", ruim)}?confirmarDocs=1`,
        `${urlMat(ruim, "swift")}?confirmarDocs=1`,
      ]) {
        const r = await chama(url, "DELETE");
        expect([400, 404], url).toContain(r.status);
      }
      expect((await chama(`/api/contextos/${ruim}/exclusao`)).status, ruim).toBeGreaterThanOrEqual(400);
    }
    // "." e ".." são resolvidos pela própria URL: caem em rotas que não existem.
    for (const url of ["/api/contextos/..", "/api/contextos/academy/materias/..", "/api/contextos/%2E%2E"]) {
      expect((await chama(url, "DELETE")).status, url).toBe(404);
    }
    for (const p of ["config.json", "relatorios", "agenda", "contextos/academy/swift/materia.json"]) {
      expect(await existe(p), p).toBe(true);
    }
  });

  it("requisição de outra origem é bloqueada", async () => {
    const r = await app.request("/api/contextos/academy", {
      method: "DELETE",
      headers: { ...H, origin: "http://site-malicioso.test" },
    });
    expect(r.status).toBe(403);
    expect(await existe("contextos/academy")).toBe(true);
  });

  it("Disco.remover recusa a raiz, '..' e link simbólico no meio do caminho", async () => {
    const disco = new DiscoNode(store.raiz);
    for (const ruim of ["", "..", "contextos/..", "contextos/../relatorios", "/etc"]) {
      await expect(disco.remover(ruim), ruim).rejects.toThrow(CaminhoInvalido);
    }
    const fora = path.join(pasta, "fora");
    await mkdir(path.join(fora, "materia"), { recursive: true });
    await symlink(fora, raiz("contextos/atalho"));
    await expect(disco.remover("contextos/atalho/materia")).rejects.toThrow(CaminhoInvalido);
    await disco.remover("contextos/atalho"); // apaga só o link
    expect((await stat(path.join(fora, "materia"))).isDirectory()).toBe(true);
    expect(await existe("contextos/atalho")).toBe(false);
  });
});

describe("no núcleo sobre DiscoMemoria", () => {
  it("exclui matéria e depois o contexto", async () => {
    const disco = new DiscoMemoria({
      "config.json": JSON.stringify(configSchema.parse({ schemaVersion: SCHEMA_VERSION })),
    });
    const base = new StoreBase(disco);
    await base.criarContexto({ nome: "Academy" });
    await base.criarMateria("academy", { nome: "Swift" });
    await base.criarMateria("academy", { nome: "Swift 2" }); // prefixo igual não pode sair junto
    const nucleo = criarAppNucleo(base);

    expect((await nucleo.request(urlMat("academy", "swift"), { method: "DELETE" })).status).toBe(200);
    expect((await base.listarMaterias("academy")).map((m) => m.id)).toEqual(["swift-2"]);
    expect((await nucleo.request("/api/contextos/academy", { method: "DELETE" })).status).toBe(200);
    expect(await base.listarContextos()).toEqual([]);
    expect(await disco.info("contextos")).not.toBeNull();
  });
});
