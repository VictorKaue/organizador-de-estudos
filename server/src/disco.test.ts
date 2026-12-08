import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DiscoMemoria, hexAleatorio, juntar, pastaDe, type Disco } from "./disco";
import { DiscoNode } from "./disco-node";
import { CaminhoInvalido } from "./erros";

describe("juntar e pastaDe", () => {
  it("une nomes e caminhos já montados", () => {
    expect(juntar("contextos", "a", "materia.json")).toBe("contextos/a/materia.json");
    expect(juntar("contextos/a", "notas", "x.md")).toBe("contextos/a/notas/x.md");
  });

  it("recusa o que poderia sair da raiz", () => {
    for (const partes of [[".."], ["a", ".."], ["a/../b"], [""], ["a//b"], ["/abs"], ["a\\b"], ["."]]) {
      expect(() => juntar(...partes), JSON.stringify(partes)).toThrow(CaminhoInvalido);
    }
  });

  it("pastaDe", () => {
    expect(pastaDe("a/b/c.json")).toBe("a/b");
    expect(pastaDe("config.json")).toBe("");
  });

  it("hexAleatorio tem o tamanho pedido", () => {
    expect(hexAleatorio(4)).toMatch(/^[0-9a-f]{8}$/);
  });
});

// O mesmo contrato vale para as duas implementações.
const pastas: string[] = [];
afterEach(async () => {
  for (const p of pastas.splice(0)) await rm(p, { recursive: true, force: true });
});

const implementacoes: Array<[string, () => Promise<Disco>]> = [
  ["DiscoMemoria", async () => new DiscoMemoria()],
  [
    "DiscoNode",
    async () => {
      const p = await mkdtemp(path.join(tmpdir(), "estudos-disco-"));
      pastas.push(p);
      return new DiscoNode(p);
    },
  ],
];

describe.each(implementacoes)("%s", (_nome, criar) => {
  it("ler devolve null para o que não existe; gravar cria as pastas", async () => {
    const d = await criar();
    expect(await d.ler("a/b/c.json")).toBeNull();
    expect(await d.info("a")).toBeNull();
    await d.gravar("a/b/c.json", "olá");
    expect(await d.ler("a/b/c.json")).toBe("olá");
    expect((await d.info("a/b"))?.tipo).toBe("pasta");
    const info = await d.info("a/b/c.json");
    expect(info).toMatchObject({ tipo: "arquivo", tamanho: 4 }); // "olá" tem 4 bytes em UTF-8
  });

  it("acrescentar cria e depois soma ao fim", async () => {
    const d = await criar();
    await d.acrescentar("p/s.jsonl", "1\n");
    await d.acrescentar("p/s.jsonl", "2\n");
    expect(await d.ler("p/s.jsonl")).toBe("1\n2\n");
  });

  it("listar mostra só os filhos diretos, com o tipo", async () => {
    const d = await criar();
    expect(await d.listar("nada")).toEqual([]);
    await d.gravar("x/a.md", "a");
    await d.gravar("x/sub/b.md", "b");
    await d.criarPasta("x/vazia");
    const itens = (await d.listar("x")).sort((a, b) => a.nome.localeCompare(b.nome));
    expect(itens).toEqual([
      { nome: "a.md", tipo: "arquivo" },
      { nome: "sub", tipo: "pasta" },
      { nome: "vazia", tipo: "pasta" },
    ]);
    expect((await d.listar("")).map((i) => i.nome)).toEqual(["x"]);
  });

  it("gravar muda o `atualizado` (detecção de edição concorrente)", async () => {
    const d = await criar();
    await d.gravar("n.md", "1");
    const antes = (await d.info("n.md"))!.atualizado;
    await new Promise((r) => setTimeout(r, 15));
    await d.gravar("n.md", "2");
    expect((await d.info("n.md"))!.atualizado).not.toBe(antes);
  });

  it("recusa caminhos que escapam da raiz", async () => {
    const d = await criar();
    await expect(d.ler("../fora")).rejects.toThrow(CaminhoInvalido);
    await expect(d.gravar("a/../../fora", "x")).rejects.toThrow(CaminhoInvalido);
  });
});

describe("DiscoNode", () => {
  it("gravação atômica não deixa temporários e lê o que outro processo escreveu", async () => {
    const p = await mkdtemp(path.join(tmpdir(), "estudos-disco-"));
    pastas.push(p);
    const d = new DiscoNode(p);
    await d.gravar("a.json", "{}");
    expect((await d.listar("")).map((i) => i.nome)).toEqual(["a.json"]);
    await writeFile(path.join(p, "b.md"), "fora do app");
    expect(await d.ler("b.md")).toBe("fora do app");
    expect(await readFile(path.join(p, "a.json"), "utf8")).toBe("{}");
  });
});
