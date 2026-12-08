import type { Agenda } from "./agenda";
import { juntar } from "./disco";
import { DocsSemConfirmacao, EntradaInvalida } from "./erros";
import type { ServicoResumo } from "./resumo";
import { exigirId, type StoreBase } from "./store";

/** O que uma exclusão vai apagar. */
export interface PreviaExclusao {
  nome: string;
  materias: number;
  exercicios: number;
  flashcards: number;
  notas: number;
  planos: number;
  visualizacoes: number;
  /** Arquivos em docs/ (fora do git: não há como recuperar). */
  docs: number;
  /** Blocos "planejados" que saem da agenda; o histórico fica. */
  blocosPlanejados: number;
}

export interface OpcoesExclusao {
  confirmarDocs?: boolean;
}

export interface ResultadoExclusao {
  ok: true;
  blocosRemovidos: number;
}

type Contagem = Pick<PreviaExclusao, "exercicios" | "flashcards" | "notas" | "planos" | "visualizacoes" | "docs">;

/**
 * Exclusão de matéria e de contexto: apaga a pasta e os blocos planejados da agenda.
 * Não toca em progresso/sessoes.jsonl nem em relatorios/.
 */
export class Exclusao {
  constructor(
    private readonly store: StoreBase,
    private readonly agenda: Agenda,
    private readonly resumo: ServicoResumo,
  ) {}

  async previaMateria(ctx: string, mat: string): Promise<PreviaExclusao> {
    const materia = await this.store.lerMateria(ctx, mat); // valida os ids; 404 se não existir
    return {
      nome: materia.nome,
      materias: 1,
      ...(await this.contar(juntar("contextos", ctx, mat))),
      blocosPlanejados: await this.contarPlanejados(ctx, mat),
    };
  }

  async previaContexto(ctx: string): Promise<PreviaExclusao> {
    const contexto = await this.store.lerContexto(exigirId(ctx, "contexto")); // 404 se não existir
    const base = juntar("contextos", ctx);
    const total: Contagem = { exercicios: 0, flashcards: 0, notas: 0, planos: 0, visualizacoes: 0, docs: 0 };
    let materias = 0;
    // Todas as subpastas, até as sem materia.json válido: elas também serão apagadas.
    for (const item of await this.store.disco.listar(base)) {
      if (item.tipo !== "pasta") continue;
      materias += 1;
      const parte = await this.contar(juntar(base, item.nome));
      for (const chave of Object.keys(total) as Array<keyof Contagem>) total[chave] += parte[chave];
    }
    return { nome: contexto.nome, materias, ...total, blocosPlanejados: await this.contarPlanejados(ctx) };
  }

  async excluirMateria(ctx: string, mat: string, opcoes: OpcoesExclusao = {}): Promise<ResultadoExclusao> {
    const previa = await this.previaMateria(ctx, mat);
    return this.excluir(juntar("contextos", ctx, mat), previa, opcoes, () => this.agenda.removerPlanejados(ctx, mat));
  }

  async excluirContexto(ctx: string, opcoes: OpcoesExclusao = {}): Promise<ResultadoExclusao> {
    const previa = await this.previaContexto(ctx);
    return this.excluir(juntar("contextos", ctx), previa, opcoes, () => this.agenda.removerPlanejados(ctx));
  }

  private async excluir(
    pasta: string,
    previa: PreviaExclusao,
    opcoes: OpcoesExclusao,
    limparAgenda: () => Promise<number>,
  ): Promise<ResultadoExclusao> {
    if (previa.docs > 0 && !opcoes.confirmarDocs) throw new DocsSemConfirmacao(previa.docs);
    // Confere antes de apagar: com a agenda ilegível não daria para limpar as referências.
    const { erro } = await this.agenda.ler();
    if (erro) throw new EntradaInvalida(`Corrija a agenda antes de excluir. ${erro}`);

    await this.store.disco.remover(pasta);
    const blocosRemovidos = await limparAgenda();
    try {
      await this.resumo.atualizar(); // regrava agenda/estudos.ics e progresso/resumo.json
    } catch (e) {
      // A exclusão já aconteceu; o resumo volta a ser gerado na próxima mudança.
      console.warn("Resumo:", (e as Error).message);
    }
    return { ok: true, blocosRemovidos };
  }

  private async contarPlanejados(ctx: string, mat?: string): Promise<number> {
    return (await this.agenda.ler()).blocos.filter(
      (b) => b.status === "planejado" && b.ctx === ctx && (mat === undefined || b.mat === mat),
    ).length;
  }

  private async contar(pasta: string): Promise<Contagem> {
    return {
      exercicios: await this.contarArquivos(juntar(pasta, "exercicios"), ".json"),
      flashcards: await this.contarCartoes(juntar(pasta, "flashcards.json")),
      notas: await this.contarArquivos(juntar(pasta, "notas"), ".md"),
      planos: await this.contarArquivos(juntar(pasta, "planos"), ".md"),
      visualizacoes: await this.contarArquivos(juntar(pasta, "visualizacoes"), ".html"),
      docs: await this.contarDocs(juntar(pasta, "docs")),
    };
  }

  private async contarArquivos(pasta: string, extensao: string): Promise<number> {
    return (await this.store.disco.listar(pasta)).filter(
      (i) => i.tipo === "arquivo" && !i.nome.startsWith(".") && i.nome.endsWith(extensao),
    ).length;
  }

  /** Inclui subpastas e arquivos ocultos, exceto o lixo do Finder: na dúvida, pede confirmação. */
  private async contarDocs(pasta: string): Promise<number> {
    let total = 0;
    for (const item of await this.store.disco.listar(pasta)) {
      if (item.tipo === "pasta") total += await this.contarDocs(`${pasta}/${item.nome}`);
      else if (item.nome !== ".DS_Store") total += 1;
    }
    return total;
  }

  private async contarCartoes(arquivo: string): Promise<number> {
    const texto = await this.store.disco.ler(arquivo);
    if (texto === null) return 0;
    try {
      const { cartoes } = JSON.parse(texto) as { cartoes?: unknown };
      return Array.isArray(cartoes) ? cartoes.length : 0;
    } catch {
      return 0; // arquivo quebrado não impede a exclusão
    }
  }
}
