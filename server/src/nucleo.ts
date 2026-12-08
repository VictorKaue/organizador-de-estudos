import { Hono, type Context } from "hono";
import { ZodError, z } from "zod";
import {
  anotaTentativaSchema,
  atualizaBlocoSchema,
  atualizaCartaoSchema,
  atualizaExercicioSchema,
  atualizaMateriaSchema,
  gerarPlanoSchema,
  novaDisponibilidadeSchema,
  novaMateriaSchema,
  novaRevisaoSchema,
  ajustaSessaoSchema,
  novaSessaoSchema,
  novaTentativaSchema,
  novoBlocoSchema,
  novoCartaoSchema,
  novoContextoSchema,
  novoExercicioSchema,
} from "@estudos/shared";
import { Agenda, hojeLocal } from "./agenda";
import { CaminhoInvalido, Conflito, DocsSemConfirmacao, EntradaInvalida, NaoEncontrado } from "./erros";
import { Exclusao } from "./exclusao";
import { Flashcards } from "./flashcards";
import { calcularHoje } from "./hoje";
import { gerarIcs } from "./ics";
import { Pratica } from "./pratica";
import { Relatorios } from "./relatorios";
import { ServicoResumo, gerarResumo } from "./resumo";
import { Indice } from "./search";
import { TIPOS_CONTEUDO, type StoreBase, type TipoConteudo } from "./store";
import { Visualizacoes } from "./visualizacoes";

/*
 * Núcleo da API: todas as rotas que só dependem da pasta de dados (via `Disco`).
 * Não importa nada do Node, para rodar também no navegador (PWA). As rotas exclusivas
 * do Mac (Kindle, PDFs, SSE, terminal, export) ficam em app.ts.
 * Este módulo e o que ele importa não podem usar `node:*` (ver nucleo.test.ts).
 */

const corpoArquivoSchema = z.object({
  conteudo: z.string(),
  /** `atualizado` lido pelo cliente; ausente/nulo = criar arquivo novo. */
  base: z.number().nullable().optional(),
});

function tipoConteudo(valor: string): TipoConteudo {
  if (!(TIPOS_CONTEUDO as readonly string[]).includes(valor)) {
    throw new CaminhoInvalido(`Tipo inválido: ${valor}`);
  }
  return valor as TipoConteudo;
}

function dispositionAnexo(nome: string): string {
  return `attachment; filename*=UTF-8''${encodeURIComponent(nome)}`;
}

/** Resposta para os erros de domínio; null para os que o núcleo não conhece. */
export function respostaDeErro(erro: Error, c: Context): Response | null {
  if (erro instanceof ZodError) {
    return c.json({ erro: "Dados inválidos", detalhes: erro.issues }, 400);
  }
  if (erro instanceof SyntaxError || erro instanceof EntradaInvalida) {
    return c.json({ erro: erro.message }, 400);
  }
  if (erro instanceof CaminhoInvalido) return c.json({ erro: erro.message }, 400);
  if (erro instanceof NaoEncontrado) return c.json({ erro: "Não encontrado" }, 404);
  if (erro instanceof DocsSemConfirmacao) {
    return c.json({ erro: erro.message, codigo: "docs-sem-confirmacao", arquivos: erro.arquivos }, 409);
  }
  if (erro instanceof Conflito) return c.json({ erro: erro.message }, 409);
  return null;
}

export interface Nucleo {
  /** Rotas da API, sem o prefixo /api (monte com `app.route("/api", api)`). */
  api: Hono;
  /** Índice de busca; invalide quando arquivos mudarem fora da API. */
  indice: Indice;
}

export function criarNucleo(store: StoreBase): Nucleo {
  const indice = new Indice(store);
  const pratica = new Pratica(store);
  const flashcards = new Flashcards(store);
  const agenda = new Agenda(store);
  const relatorios = new Relatorios(store);
  const visualizacoes = new Visualizacoes(store);
  const exclusao = new Exclusao(store, agenda, new ServicoResumo(store, pratica));

  const api = new Hono();
  // Qualquer escrita pode mudar o que a busca encontra.
  api.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") indice.invalidar();
    await next();
  });

  api.get("/config", async (c) => c.json(await store.lerConfig()));
  api.put("/config", async (c) => c.json(await store.salvarConfig(await c.req.json())));

  api.get("/contextos", async (c) => c.json(await store.listarContextos()));
  api.post("/contextos", async (c) => {
    const corpo = novoContextoSchema.parse(await c.req.json());
    return c.json(await store.criarContexto(corpo), 201);
  });

  api.get("/contextos/:ctx", async (c) => c.json(await store.lerContexto(c.req.param("ctx"))));
  api.get("/contextos/:ctx/materias", async (c) =>
    c.json(await store.listarMaterias(c.req.param("ctx"))),
  );
  api.post("/contextos/:ctx/materias", async (c) => {
    const corpo = novaMateriaSchema.parse(await c.req.json());
    return c.json(await store.criarMateria(c.req.param("ctx"), corpo), 201);
  });
  api.get("/contextos/:ctx/materias/:mat", async (c) =>
    c.json(await store.lerMateria(c.req.param("ctx"), c.req.param("mat"))),
  );
  api.put("/contextos/:ctx/materias/:mat", async (c) => {
    const corpo = atualizaMateriaSchema.parse(await c.req.json());
    return c.json(await store.salvarMateria(c.req.param("ctx"), c.req.param("mat"), corpo));
  });

  // Exclusão de matéria e contexto: prévia do que será apagado e a exclusão em si
  api.get("/contextos/:ctx/exclusao", async (c) => c.json(await exclusao.previaContexto(c.req.param("ctx"))));
  api.delete("/contextos/:ctx", async (c) => {
    const opcoes = { confirmarDocs: c.req.query("confirmarDocs") === "1" };
    return c.json(await exclusao.excluirContexto(c.req.param("ctx"), opcoes));
  });
  api.get("/contextos/:ctx/materias/:mat/exclusao", async (c) =>
    c.json(await exclusao.previaMateria(c.req.param("ctx"), c.req.param("mat"))),
  );
  api.delete("/contextos/:ctx/materias/:mat", async (c) => {
    const opcoes = { confirmarDocs: c.req.query("confirmarDocs") === "1" };
    return c.json(await exclusao.excluirMateria(c.req.param("ctx"), c.req.param("mat"), opcoes));
  });

  // Notas e planos (Markdown)
  const base = "/contextos/:ctx/materias/:mat";
  api.get(`${base}/arquivos/:tipo`, async (c) =>
    c.json(
      await store.listarArquivos(c.req.param("ctx"), c.req.param("mat"), tipoConteudo(c.req.param("tipo"))),
    ),
  );
  api.get(`${base}/arquivos/:tipo/:nome`, async (c) =>
    c.json(
      await store.lerArquivo(
        c.req.param("ctx"),
        c.req.param("mat"),
        tipoConteudo(c.req.param("tipo")),
        c.req.param("nome"),
      ),
    ),
  );
  api.put(`${base}/arquivos/:tipo/:nome`, async (c) => {
    const corpo = corpoArquivoSchema.parse(await c.req.json());
    return c.json(
      await store.salvarArquivo(
        c.req.param("ctx"),
        c.req.param("mat"),
        tipoConteudo(c.req.param("tipo")),
        c.req.param("nome"),
        corpo.conteudo,
        corpo.base,
      ),
    );
  });

  // Exercícios e tentativas
  api.get(`${base}/exercicios`, async (c) =>
    c.json(await pratica.listarExercicios(c.req.param("ctx"), c.req.param("mat"))),
  );
  api.post(`${base}/exercicios`, async (c) => {
    const corpo = novoExercicioSchema.parse(await c.req.json());
    return c.json(await pratica.criarExercicio(c.req.param("ctx"), c.req.param("mat"), corpo), 201);
  });
  api.get(`${base}/exercicios/:id`, async (c) =>
    c.json(await pratica.lerExercicio(c.req.param("ctx"), c.req.param("mat"), c.req.param("id"))),
  );
  api.put(`${base}/exercicios/:id`, async (c) => {
    const corpo = atualizaExercicioSchema.parse(await c.req.json());
    return c.json(
      await pratica.atualizarExercicio(c.req.param("ctx"), c.req.param("mat"), c.req.param("id"), corpo),
    );
  });
  api.post(`${base}/exercicios/:id/tentativas`, async (c) => {
    const corpo = novaTentativaSchema.parse(await c.req.json());
    return c.json(
      await pratica.registrarTentativa(c.req.param("ctx"), c.req.param("mat"), c.req.param("id"), corpo),
      201,
    );
  });
  api.patch(`${base}/exercicios/:id/tentativas/:tid`, async (c) => {
    const corpo = anotaTentativaSchema.parse(await c.req.json());
    return c.json(
      await pratica.anotarTentativa(
        c.req.param("ctx"),
        c.req.param("mat"),
        c.req.param("id"),
        c.req.param("tid"),
        corpo,
      ),
    );
  });

  // Flashcards (SM-2) e fila de revisão
  api.get(`${base}/flashcards`, async (c) =>
    c.json(await flashcards.ler(c.req.param("ctx"), c.req.param("mat"))),
  );
  api.post(`${base}/flashcards`, async (c) => {
    const corpo = novoCartaoSchema.parse(await c.req.json());
    return c.json(await flashcards.criar(c.req.param("ctx"), c.req.param("mat"), corpo), 201);
  });
  api.put(`${base}/flashcards/:id`, async (c) => {
    const corpo = atualizaCartaoSchema.parse(await c.req.json());
    return c.json(
      await flashcards.atualizar(c.req.param("ctx"), c.req.param("mat"), c.req.param("id"), corpo),
    );
  });
  api.delete(`${base}/flashcards/:id`, async (c) => {
    await flashcards.excluir(c.req.param("ctx"), c.req.param("mat"), c.req.param("id"));
    return c.json({ ok: true });
  });
  api.post(`${base}/flashcards/:id/revisoes`, async (c) => {
    const corpo = novaRevisaoSchema.parse(await c.req.json());
    return c.json(
      await flashcards.revisar(c.req.param("ctx"), c.req.param("mat"), c.req.param("id"), corpo),
      201,
    );
  });
  api.get("/revisoes", async (c) =>
    c.json(await flashcards.fila({ ctx: c.req.query("ctx"), mat: c.req.query("mat") })),
  );

  // Hoje: prioridades, plano do dia, agenda e calendário
  const servicos = { store, pratica, flashcards, agenda };
  api.get("/hoje", async (c) => {
    const q = c.req.query("minutos");
    const minutos = q === undefined ? undefined : Number(q);
    if (minutos !== undefined && (!Number.isInteger(minutos) || minutos < 0 || minutos > 1440)) {
      throw new EntradaInvalida("minutos deve ser um inteiro entre 0 e 1440");
    }
    return c.json(await calcularHoje(servicos, { minutos }));
  });
  api.post("/agenda/replanejar", async (c) => {
    const config = await store.lerConfig();
    return c.json(await agenda.replanejar(hojeLocal(), config.replanejamentoAutomatico));
  });
  api.get("/agenda", async (c) => {
    const de = c.req.query("de");
    const ate = c.req.query("ate");
    const a = await agenda.ler();
    return c.json({
      ...a,
      blocos: a.blocos.filter((b) => (!de || b.data >= de) && (!ate || b.data <= ate)),
    });
  });
  api.put("/agenda/disponibilidade", async (c) => {
    const corpo = novaDisponibilidadeSchema.parse(await c.req.json());
    await agenda.definirDisponibilidade(corpo.data, corpo.minutos);
    return c.json({ ok: true });
  });
  api.post("/agenda/gerar", async (c) => {
    const corpo = gerarPlanoSchema.parse(await c.req.json().catch(() => ({})));
    const hoje = hojeLocal();
    if (corpo.data && corpo.data !== hoje) {
      throw new EntradaInvalida("Só é possível gerar o plano do dia atual");
    }
    const h = await calcularHoje(servicos, { minutos: corpo.minutos });
    const blocos = await agenda.aplicarPlano(hoje, h.plano, h.minutosDisponiveis);
    return c.json({ blocos, minutosDisponiveis: h.minutosDisponiveis }, 201);
  });
  api.post("/agenda/blocos", async (c) => {
    const corpo = novoBlocoSchema.parse(await c.req.json());
    await store.lerMateria(corpo.ctx, corpo.mat); // 404 se a matéria não existir
    return c.json(await agenda.criarManual(corpo), 201);
  });
  api.patch("/agenda/blocos/:id", async (c) => {
    const corpo = atualizaBlocoSchema.parse(await c.req.json());
    return c.json(await agenda.atualizar(c.req.param("id"), corpo));
  });
  api.delete("/agenda/blocos/:id", async (c) => {
    await agenda.remover(c.req.param("id"));
    return c.json({ ok: true });
  });
  api.get("/agenda.ics", async (c) => {
    const a = await agenda.ler();
    const materias = [];
    for (const ctx of await store.listarContextos()) {
      for (const materia of await store.listarMaterias(ctx.id)) {
        materias.push({ ctx: ctx.id, contexto: ctx.nome, materia });
      }
    }
    return new Response(gerarIcs({ blocos: a.blocos, materias }), {
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "content-disposition": dispositionAnexo("estudos.ics"),
      },
    });
  });

  // Sessões de estudo e desempenho
  api.get("/sessoes", async (c) =>
    c.json(await pratica.listarSessoes({ ctx: c.req.query("ctx"), mat: c.req.query("mat") })),
  );
  api.post("/sessoes", async (c) => {
    const corpo = novaSessaoSchema.parse(await c.req.json());
    return c.json(await pratica.registrarSessao(corpo), 201);
  });
  api.patch("/sessoes/:id", async (c) => {
    const corpo = ajustaSessaoSchema.parse(await c.req.json());
    return c.json(await pratica.ajustarSessao(c.req.param("id"), corpo));
  });
  api.delete("/sessoes/:id", async (c) => {
    await pratica.removerSessao(c.req.param("id"));
    return c.json({ ok: true });
  });
  api.get("/desempenho", async (c) => c.json(await gerarResumo(store, pratica, new Date(), flashcards)));

  // Relatórios da IA (somente leitura: quem escreve é o Claude Code)
  api.get("/visualizacoes", async (c) => c.json(await visualizacoes.listarTodas()));
  api.get(`${base}/visualizacoes`, async (c) =>
    c.json(await visualizacoes.listar(c.req.param("ctx"), c.req.param("mat"))),
  );
  api.get(`${base}/visualizacoes/:nome`, async (c) =>
    c.json(await visualizacoes.ler(c.req.param("ctx"), c.req.param("mat"), c.req.param("nome"))),
  );

  api.get("/relatorios", async (c) => c.json(await relatorios.listar()));
  api.get("/relatorios/:nome", async (c) => c.json(await relatorios.ler(c.req.param("nome"))));

  api.get("/busca", async (c) => c.json(await indice.buscar(c.req.query("q") ?? "")));

  api.notFound((c) => c.json({ erro: "Rota não encontrada" }, 404));
  return { api, indice };
}

/** App completo só com o núcleo (o que o navegador usa): rotas em /api e erros traduzidos. */
export function criarAppNucleo(store: StoreBase): Hono {
  const app = new Hono();
  app.onError((erro, c) => {
    const resposta = respostaDeErro(erro, c);
    if (resposta) return resposta;
    console.error(erro);
    return c.json({ erro: "Erro interno" }, 500);
  });
  app.route("/api", criarNucleo(store).api);
  return app;
}
