import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { aguardaIa, type Comentario } from "@estudos/shared";
import { criarApp } from "./app";
import { Store } from "./fs-store";

const BASE = "/api/contextos/faculdade/materias/algoritmos/comentarios";
const HEADERS = { host: "localhost:4317", "content-type": "application/json" };

describe("Comentários", () => {
  let pasta: string;
  let dados: string;
  let arquivo: string;
  let app: Hono;

  beforeEach(async () => {
    pasta = await mkdtemp(path.join(tmpdir(), "estudos-com-"));
    dados = path.join(pasta, "dados");
    arquivo = path.join(dados, "contextos/faculdade/algoritmos/comentarios.json");
    const store = new Store(dados);
    await store.iniciar();
    await store.criarContexto({ nome: "Faculdade" });
    await store.criarMateria("faculdade", { nome: "Algoritmos" });
    await store.salvarArquivo("faculdade", "algoritmos", "notas", "Recorrências.md", "# R\n\ncusto n", null);
    app = criarApp(store);
  });
  afterEach(async () => {
    await rm(pasta, { recursive: true, force: true });
  });

  const chamar = (method: string, sufixo = "", corpo?: unknown) =>
    app.request(BASE + sufixo, {
      method,
      headers: HEADERS,
      ...(corpo === undefined ? {} : { body: JSON.stringify(corpo) }),
    });
  const novo = (extra: object = {}) => ({
    tipo: "duvida",
    pasta: "notas",
    arquivo: "Recorrências.md",
    trecho: "custo n",
    texto: "Por quê?",
    ...extra,
  });
  const criar = async (extra?: object) => (await (await chamar("POST", "", novo(extra))).json()) as Comentario;
  const listar = async () =>
    (await (await chamar("GET")).json()) as { comentarios: Comentario[]; erro: string | null };

  it("cria, lista, edita, resolve e exclui", async () => {
    expect(await listar()).toEqual({ comentarios: [], erro: null });
    const c = await criar();
    expect(c).toMatchObject({ tipo: "duvida", pedirResposta: true, resolvido: false, respostas: [] });
    const r = await chamar("PATCH", `/${c.id}`, { texto: "Como assim?", resolvido: true });
    expect(await r.json()).toMatchObject({ id: c.id, texto: "Como assim?", resolvido: true, trecho: "custo n" });
    expect((await chamar("DELETE", `/${c.id}`)).status).toBe(200);
    expect((await listar()).comentarios).toEqual([]);
    expect((await chamar("PATCH", `/${c.id}`, {})).status).toBe(404);
  });

  it("recusa nota inexistente, caminho fora da pasta e texto vazio", async () => {
    expect((await chamar("POST", "", novo({ arquivo: "Outra.md" }))).status).toBe(404);
    expect((await chamar("POST", "", novo({ arquivo: "../materia.md" }))).status).toBe(400);
    expect((await chamar("POST", "", novo({ texto: "  " }))).status).toBe(400);
  });

  it("não perde comentários criados ao mesmo tempo", async () => {
    await Promise.all(Array.from({ length: 10 }, (_, i) => criar({ texto: `n${i}` })));
    expect((await listar()).comentarios).toHaveLength(10);
  });

  it("aguarda a IA até ela responder; nova mensagem do aluno reabre", async () => {
    const c = await criar();
    expect(aguardaIa(c)).toBe(true);
    expect(aguardaIa(await criar({ tipo: "nota", pedirResposta: false }))).toBe(false);

    // a IA responde editando o arquivo
    const json = JSON.parse(await readFile(arquivo, "utf8"));
    json.comentarios[0].respostas.push({ autor: "ia", texto: "Porque…", criado: "2026-10-14T13:00:00.000Z" });
    await writeFile(arquivo, JSON.stringify(json));
    expect(aguardaIa((await listar()).comentarios[0]!)).toBe(false);

    await chamar("PATCH", `/${c.id}`, { resolvido: true });
    const depois = (await (await chamar("POST", `/${c.id}/respostas`, { texto: "E no pior caso?" })).json()) as Comentario;
    expect(depois.respostas.map((m) => m.autor)).toEqual(["ia", "aluno"]);
    expect(depois.resolvido).toBe(false);
    expect(aguardaIa(depois)).toBe(true);
  });

  it("arquivo inválido é avisado e nunca sobrescrito", async () => {
    await writeFile(arquivo, "{ quebrado");
    expect((await listar()).erro).toContain("comentarios.json inválido");
    expect((await chamar("POST", "", novo())).status).toBe(400);
    expect(await readFile(arquivo, "utf8")).toBe("{ quebrado");
  });

  it("validar.mjs aceita o que o app grava e acusa resposta malformada", async () => {
    const validar = () =>
      promisify(execFile)("node", [".claude/scripts/validar.mjs"], { cwd: dados });
    await criar();
    expect((await validar()).stdout).toContain("OK");
    const json = JSON.parse(await readFile(arquivo, "utf8"));
    json.comentarios[0].respostas.push({ autor: "claude", texto: "x", criado: "2026-10-14" });
    await writeFile(arquivo, JSON.stringify(json));
    await expect(validar()).rejects.toMatchObject({ stdout: expect.stringContaining("autor da resposta") });
  });
});
