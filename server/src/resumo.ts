import { calcularResumo, type EntradaResumo, type ResumoDesempenho } from "@estudos/shared";
import { juntar } from "./disco";
import { escreverJson, type StoreBase } from "./store";
import { Agenda } from "./agenda";
import { Flashcards } from "./flashcards";
import { gerarIcs } from "./ics";
import type { Pratica } from "./pratica";

/** Lê todos os dados de prática da pasta e calcula o resumo. */
export async function gerarResumo(
  store: StoreBase,
  pratica: Pratica,
  agora: Date = new Date(),
  flashcards: Flashcards = new Flashcards(store),
): Promise<ResumoDesempenho> {
  const config = await store.lerConfig();
  const contextos = await store.listarContextos();
  const materias: EntradaResumo["materias"] = [];
  const avisos: string[] = [];

  for (const ctx of contextos) {
    for (const materia of await store.listarMaterias(ctx.id)) {
      const { itens, invalidos } = await pratica.listarExercicios(ctx.id, materia.id);
      for (const i of invalidos) {
        avisos.push(`${ctx.id}/${materia.id}/exercicios/${i.arquivo}: ${i.erro}`);
      }
      const cartoes = await flashcards.ler(ctx.id, materia.id);
      if (cartoes.erro) avisos.push(`${ctx.id}/${materia.id}/flashcards.json: ${cartoes.erro}`);
      materias.push({ ctx: ctx.id, materia, exercicios: itens, cartoes: cartoes.cartoes });
    }
  }

  return calcularResumo({
    agora,
    config,
    contextos: contextos.map((c) => ({ id: c.id, nome: c.nome, cor: c.cor })),
    materias,
    sessoes: await pratica.listarSessoes(),
    blocos: (await new Agenda(store).ler()).blocos,
    avisos,
  });
}

/** Mantém `progresso/resumo.json` (para a IA ler) em dia, sem regravar se nada mudou. */
export class ServicoResumo {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private emAndamento: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: StoreBase,
    private readonly pratica: Pratica,
    private readonly atrasoMs = 400,
  ) {}

  /** Agenda uma atualização (agrupa rajadas de eventos de disco). */
  agendar(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.atualizar(), this.atrasoMs);
  }

  /** Retorna true se o arquivo foi (re)gravado. */
  atualizar(): Promise<boolean> {
    const tarefa = this.emAndamento.then(() => this.gravar());
    this.emAndamento = tarefa.then(
      () => undefined,
      () => undefined,
    );
    return tarefa;
  }

  private async gravar(): Promise<boolean> {
    await this.gravarIcs();
    const resumo = await gerarResumo(this.store, this.pratica);
    const arquivo = juntar("progresso", "resumo.json");
    const semHora = (r: ResumoDesempenho) => JSON.stringify({ ...r, geradoEm: "" });
    try {
      const texto = await this.store.disco.ler(arquivo);
      if (texto !== null && semHora(JSON.parse(texto) as ResumoDesempenho) === semHora(resumo)) return false;
    } catch {
      /* ilegível: grava */
    }
    await escreverJson(this.store.disco, arquivo, resumo);
    return true;
  }

  /** Mantém `agenda/estudos.ics` (para importar no calendário) em dia. */
  private async gravarIcs(): Promise<boolean> {
    const agenda = await new Agenda(this.store).ler();
    const materias = [];
    for (const ctx of await this.store.listarContextos()) {
      for (const materia of await this.store.listarMaterias(ctx.id)) {
        materias.push({ ctx: ctx.id, contexto: ctx.nome, materia });
      }
    }
    const conteudo = gerarIcs({ blocos: agenda.blocos, materias });
    const arquivo = juntar("agenda", "estudos.ics");
    const semCarimbo = (t: string) => t.replace(/^DTSTAMP:.*$/gm, "");
    const atual = await this.store.disco.ler(arquivo);
    if (atual !== null && semCarimbo(atual) === semCarimbo(conteudo)) return false;
    await this.store.disco.gravar(arquivo, conteudo);
    return true;
  }
}
