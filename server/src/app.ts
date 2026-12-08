import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { serveStatic } from "@hono/node-server/serve-static";
import { z } from "zod";
import { exportarZip } from "./exportar";
import { EntradaInvalida, type Store } from "./fs-store";
import { KindleDesconectado, ServicoKindle, type FormatoKindle, type PastaOrigem } from "./kindle";
import { criarNucleo, respostaDeErro } from "./nucleo";
import { Observador } from "./observador";
import { tokenTerminal } from "./terminal";

const HOSTS_PERMITIDOS = new Set(["localhost", "127.0.0.1", "[::1]"]);
// Sufixos extras (ex.: ".ngrok-free.app") para acesso remoto; só a API aceita, o terminal embutido não.
const SUFIXOS_EXTRAS = (process.env.ESTUDOS_HOSTS_EXTRAS ?? "")
  .split(",")
  .map((x) => x.trim().toLowerCase())
  .filter((x) => x.startsWith("."));

function hostPermitido(nomeHost: string): boolean {
  const h = nomeHost.toLowerCase();
  return HOSTS_PERMITIDOS.has(h) || SUFIXOS_EXTRAS.some((suf) => h.endsWith(suf));
}

/** Tipos que o navegador pode exibir inline sem risco de executar script na nossa origem. */
const TIPOS_INLINE: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export interface OpcoesApp {
  /** Pasta do build do front (web/dist). Se existir, é servida na raiz. */
  pastaWeb?: string;
  /** Fonte de eventos de mudança em disco (para /api/eventos). */
  observador?: Observador;
  /** Serviço de envio ao Kindle (injetável nos testes). */
  kindle?: ServicoKindle;
}

const envioKindleSchema = z.object({
  pasta: z.enum(["docs", "notas", "planos"]),
  nome: z.string().min(1),
  formato: z.enum(["original", "pdf-reflow", "pdf-pagina", "epub", "pdf", "azw3", "txt"]),
});

function dispositionAnexo(nome: string): string {
  return `attachment; filename*=UTF-8''${encodeURIComponent(nome)}`;
}

export function criarApp(store: Store, opcoes: OpcoesApp = {}): Hono {
  const app = new Hono();
  const observador = opcoes.observador ?? new Observador();
  const { api, indice } = criarNucleo(store);
  const kindle = opcoes.kindle ?? new ServicoKindle(store);
  observador.ouvir(() => indice.invalidar());

  // Defesa contra DNS rebinding e requisições cross-origin que alterem dados.
  app.use("*", async (c, next) => {
    const host = c.req.header("host") ?? "";
    const nomeHost = host.replace(/:\d+$/, "");
    if (!hostPermitido(nomeHost)) return c.text("Host não permitido", 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origem = c.req.header("origin");
      if (origem && new URL(origem).host !== host) return c.text("Origem não permitida", 403);
    }
    await next();
  });

  app.onError((erro, c) => {
    const resposta = respostaDeErro(erro, c);
    if (resposta) return resposta;
    if (erro instanceof KindleDesconectado) return c.json({ erro: erro.message, codigo: "kindle-desconectado" }, 409);
    console.error(erro);
    return c.json({ erro: "Erro interno" }, 500);
  });

  // Rotas exclusivas do Mac, somadas às do núcleo.
  api.get("/health", (c) => c.json({ ok: true, dados: store.raiz }));

  // Documentos (PDFs, imagens...)
  const base = "/contextos/:ctx/materias/:mat";
  api.get(`${base}/docs`, async (c) =>
    c.json(await store.listarDocs(c.req.param("ctx"), c.req.param("mat"))),
  );
  api.post(`${base}/docs`, async (c) => {
    const form = await c.req.parseBody();
    const arquivo = form["arquivo"];
    if (!(arquivo instanceof File)) throw new EntradaInvalida("Envie o arquivo no campo 'arquivo'");
    const dados = new Uint8Array(await arquivo.arrayBuffer());
    return c.json(await store.salvarDoc(c.req.param("ctx"), c.req.param("mat"), arquivo.name, dados), 201);
  });
  api.get(`${base}/docs/:nome`, async (c) => {
    const { dados, info } = await store.lerDoc(c.req.param("ctx"), c.req.param("mat"), c.req.param("nome"));
    const inline = TIPOS_INLINE[path.extname(info.nome).toLowerCase()];
    const headers: Record<string, string> = {
      "content-type": inline ?? "application/octet-stream",
      "content-length": String(dados.length),
      "x-content-type-options": "nosniff",
      "content-disposition": inline ? "inline" : dispositionAnexo(info.nome),
    };
    return new Response(new Uint8Array(dados), { headers });
  });

  // Kindle: detecção, formatos de saída e envio pelo cabo USB
  api.get("/kindle", async (c) => c.json(await kindle.estado()));
  api.get("/kindle/formatos", async (c) => {
    const nome = c.req.query("nome");
    if (!nome) throw new EntradaInvalida("Informe ?nome=");
    const pasta = c.req.query("pasta");
    const ctx = c.req.query("ctx");
    const mat = c.req.query("mat");
    const local =
      pasta && ctx && mat && ["docs", "notas", "planos"].includes(pasta)
        ? { pasta: pasta as PastaOrigem, ctx, mat }
        : undefined;
    return c.json(await kindle.formatos(nome, local));
  });
  api.post(`${base}/kindle`, async (c) => {
    const corpo = envioKindleSchema.parse(await c.req.json());
    const resultado = await kindle.enviar(
      corpo.pasta as PastaOrigem,
      c.req.param("ctx"),
      c.req.param("mat"),
      corpo.nome,
      corpo.formato as FormatoKindle,
    );
    const { caminho: _caminho, ...publico } = resultado;
    return c.json(publico, 201);
  });
  // EPUB para o Send to Kindle: gerado em uma pasta fixa, servido para arrastar e revelado no Finder
  api.post(`${base}/kindle/epub`, async (c) => {
    const corpo = envioKindleSchema.omit({ formato: true }).parse(await c.req.json());
    const r = await kindle.prepararEpub(corpo.pasta as PastaOrigem, c.req.param("ctx"), c.req.param("mat"), corpo.nome);
    return c.json({ ...r, pasta: kindle.pastaEnvio }, 201);
  });
  api.get("/kindle/epub/:nome", async (c) => {
    const caminho = await kindle.caminhoEpub(c.req.param("nome"));
    const dados = await readFile(caminho);
    return new Response(new Uint8Array(dados), {
      headers: {
        "content-type": "application/epub+zip",
        "content-length": String(dados.length),
        "content-disposition": dispositionAnexo(path.basename(caminho)),
        "x-content-type-options": "nosniff",
      },
    });
  });
  api.post("/kindle/epub/:nome/mostrar", async (c) => {
    await kindle.mostrarEpub(c.req.param("nome"));
    return c.json({ ok: true });
  });
  api.post("/kindle/ejetar", async (c) => {
    await kindle.ejetar();
    return c.json({ ok: true });
  });

  api.get("/exportar", async (c) => {
    const zip = await exportarZip(store.raiz, { docs: c.req.query("docs") !== "0" });
    const data = new Date().toISOString().slice(0, 10);
    return new Response(new Uint8Array(zip), {
      headers: {
        "content-type": "application/zip",
        "content-disposition": dispositionAnexo(`estudos-${data}.zip`),
      },
    });
  });

  // Server-Sent Events: avisa o front quando arquivos mudam em disco.
  api.get("/eventos", (c) =>
    streamSSE(c, async (stream) => {
      const desligar = observador.ouvir(() => {
        void stream.writeSSE({ event: "mudou", data: String(Date.now()) });
      });
      stream.onAbort(desligar);
      while (!stream.aborted) {
        await stream.writeSSE({ event: "ping", data: "" });
        await stream.sleep(20_000);
      }
    }),
  );

  // Token do terminal embutido; o GET só é legível pela própria origem (sem CORS).
  api.get("/terminal/token", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ token: tokenTerminal });
  });

  app.route("/api", api);

  const pastaWeb = opcoes.pastaWeb;
  if (pastaWeb && existsSync(path.join(pastaWeb, "index.html"))) {
    // serveStatic resolve `root` a partir do cwd.
    const relativa = path.relative(process.cwd(), pastaWeb) || ".";
    app.use("*", serveStatic({ root: relativa }));
    app.get("*", serveStatic({ root: relativa, path: "index.html" }));
  }

  return app;
}
