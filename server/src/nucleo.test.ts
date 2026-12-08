import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION, configSchema } from "@estudos/shared";
import { DiscoMemoria } from "./disco";
import { criarAppNucleo } from "./nucleo";
import { StoreBase } from "./store";

const RAIZ_SERVER = import.meta.dirname;
const RAIZ_SHARED = path.resolve(RAIZ_SERVER, "../../shared/src");

/** Arquivos locais e pacotes importados a partir de `entrada`, recursivamente. */
function grafoDeImports(entrada: string): { arquivos: Set<string>; pacotes: Set<string> } {
  const arquivos = new Set<string>();
  const pacotes = new Set<string>();
  const pendentes = [entrada];
  while (pendentes.length) {
    const arquivo = pendentes.pop()!;
    if (arquivos.has(arquivo)) continue;
    arquivos.add(arquivo);
    const fonte = readFileSync(arquivo, "utf8");
    // `import type` some na compilação; só importa o que chega ao bundle.
    const re = /^\s*(?:import|export)\s+(?!type\s)(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm;
    for (const m of fonte.matchAll(re)) {
      const alvo = m[1]!;
      if (alvo.startsWith(".")) {
        const base = path.resolve(path.dirname(arquivo), alvo);
        const candidato = [`${base}.ts`, path.join(base, "index.ts")].find((c) => {
          try {
            readFileSync(c);
            return true;
          } catch {
            return false;
          }
        });
        if (candidato) pendentes.push(candidato);
      } else if (alvo === "@estudos/shared") {
        pendentes.push(path.join(RAIZ_SHARED, "index.ts"));
      } else {
        pacotes.add(alvo);
      }
    }
  }
  return { arquivos, pacotes };
}

describe("núcleo sem Node", () => {
  it("nucleo.ts e tudo o que ele importa não usam node:* nem pacotes só de servidor", () => {
    const { arquivos, pacotes } = grafoDeImports(path.join(RAIZ_SERVER, "nucleo.ts"));
    const proibidos = [...pacotes].filter(
      (p) => p.startsWith("node:") || ["@hono/node-server", "ws", "node-pty", "fs", "path", "os"].includes(p),
    );
    expect(proibidos).toEqual([]);
    const nomes = [...arquivos].map((a) => path.relative(RAIZ_SERVER, a));
    for (const soDoMac of ["fs-store.ts", "disco-node.ts", "kindle.ts", "terminal.ts", "app.ts", "templates.ts"]) {
      expect(nomes, soDoMac).not.toContain(soDoMac);
    }
    // Uso de globais do Node também quebraria no navegador.
    for (const a of arquivos) {
      const fonte = readFileSync(a, "utf8");
      expect(/\b(process\.|Buffer\.|NodeJS\.|__dirname|require\()/.test(fonte), path.relative(RAIZ_SERVER, a)).toBe(false);
    }
  });
});

describe("núcleo sobre DiscoMemoria (como no navegador)", () => {
  const novoApp = () => {
    const disco = new DiscoMemoria({
      "config.json": JSON.stringify(configSchema.parse({ schemaVersion: SCHEMA_VERSION })),
    });
    return { disco, app: criarAppNucleo(new StoreBase(disco)) };
  };
  const json = (corpo: unknown, metodo = "POST"): RequestInit => ({
    method: metodo,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(corpo),
  });

  it("fluxo da v1 do celular: matéria, nota, exercício, flashcard, sessão, Hoje e desempenho", async () => {
    const { disco, app } = novoApp();
    const req = async (url: string, init?: RequestInit) => {
      const r = await app.request(url, init);
      const corpo = await r.json();
      if (!r.ok) throw new Error(`${url}: ${r.status} ${JSON.stringify(corpo)}`);
      return corpo;
    };

    await req("/api/contextos", json({ nome: "Faculdade" }));
    await req("/api/contextos/faculdade/materias", json({ nome: "Algoritmos" }));
    const base = "/api/contextos/faculdade/materias/algoritmos";
    await req(base, json({ nome: "Algoritmos", peso: 3, prazo: null, topicos: [{ id: "grafos", nome: "Grafos" }] }, "PUT"));

    await req(`${base}/arquivos/notas/grafos.md`, json({ conteudo: "---\ntopico: grafos\n---\n# Grafos\n", base: null }, "PUT"));
    expect((await req(`${base}/arquivos/notas`)).map((n: { nome: string }) => n.nome)).toEqual(["grafos.md"]);
    expect((await req(`${base}/arquivos/notas/grafos.md`)).conteudo).toContain("# Grafos");

    const ex = await req(
      `${base}/exercicios`,
      json({ titulo: "BFS", tipo: "multipla_escolha", topico: "grafos", alternativas: ["O(n)", "O(V+E)"], gabarito: "B", correcao: "automatica" }),
    );
    const { tentativa } = await req(`${base}/exercicios/${ex.id}/tentativas`, json({ resposta: "B" }));
    expect(tentativa.resultado).toBe("acerto");
    await req(`${base}/exercicios/${ex.id}/tentativas/${tentativa.id}`, json({ chute: true }, "PATCH"));

    const cartao = await req(`${base}/flashcards`, json({ frente: "BFS usa?", verso: "Fila", topico: "grafos" }));
    expect(cartao.id).toMatch(/^c-[0-9a-f]{8}$/);
    const fila = await req("/api/revisoes");
    expect(fila.itens.map((i: { cartao: { id: string } }) => i.cartao.id)).toContain(cartao.id);
    await req(`${base}/flashcards/${cartao.id}/revisoes`, json({ qualidade: 4 }));

    const agora = Date.now();
    await req("/api/sessoes", json({ ctx: "faculdade", mat: "algoritmos", inicio: new Date(agora - 600_000).toISOString(), fim: new Date(agora).toISOString() }));
    expect(await req("/api/sessoes")).toHaveLength(1);

    const hoje = await req("/api/hoje?minutos=60");
    expect(hoje.prioridades.length).toBeGreaterThan(0);
    await req("/api/agenda/gerar", json({ minutos: 60 }));
    expect((await req("/api/agenda")).blocos.length).toBeGreaterThan(0);

    const desempenho = await req("/api/desempenho");
    expect(desempenho.global).toBeDefined();
    expect((await req("/api/busca?q=grafos")).length).toBeGreaterThan(0);

    // Tudo foi parar no disco em memória, nos mesmos caminhos da pasta real.
    expect(await disco.ler("progresso/sessoes.jsonl")).toContain('"ctx":"faculdade"');
    expect(await disco.ler(`contextos/faculdade/algoritmos/exercicios/${ex.id}.json`)).toContain('"resultado": "acerto"');
    expect(await disco.ler("agenda/blocos.json")).toContain('"origem": "automatico"');
  });

  it("traduz erros do domínio em status HTTP", async () => {
    const { app } = novoApp();
    expect((await app.request("/api/contextos/nao-existe/materias/x")).status).toBe(404);
    expect((await app.request("/api/contextos", json({}))).status).toBe(400);
    expect((await app.request("/api/rota-que-nao-existe")).status).toBe(404);
    expect((await app.request("/api/kindle")).status).toBe(404); // só existe no Mac
    await app.request("/api/contextos", json({ nome: "A" }));
    expect((await app.request("/api/contextos", json({ nome: "A" }))).status).toBe(409);
  });
});
