import type { z } from "zod";
import {
  SCHEMA_VERSION,
  VERSAO_MATERIA,
  configSchema,
  contextoSchema,
  idSchema,
  materiaSchema,
  migrar,
  slugify,
  type Config,
  type Contexto,
  type Materia,
  type TipoArquivo,
} from "@estudos/shared";
import { juntar, type Disco } from "./disco";
import { CaminhoInvalido, Conflito, EntradaInvalida, NaoEncontrado } from "./erros";

export function exigirId(valor: string, rotulo: string): string {
  if (!idSchema.safeParse(valor).success) {
    throw new CaminhoInvalido(`${rotulo} inválido: ${JSON.stringify(valor)}`);
  }
  return valor;
}

/** Grava JSON formatado (com quebra de linha final), de forma atômica. */
export async function escreverJson(disco: Disco, caminho: string, dados: unknown): Promise<void> {
  await disco.gravar(caminho, JSON.stringify(dados, null, 2) + "\n");
}

/** Lê, migra (regravando se a versão mudou) e valida um JSON; NaoEncontrado se não existir. */
export async function lerJson<S extends z.ZodTypeAny>(
  disco: Disco,
  caminho: string,
  tipo: TipoArquivo,
  schema: S,
): Promise<z.infer<S>> {
  const texto = await disco.ler(caminho);
  if (texto === null) throw new NaoEncontrado(caminho);
  const { dados, alterado } = migrar(tipo, JSON.parse(texto));
  const valido = schema.parse(dados) as z.infer<S>;
  if (alterado) await escreverJson(disco, caminho, valido);
  return valido;
}

export type TipoConteudo = "notas" | "planos";
export const TIPOS_CONTEUDO: readonly TipoConteudo[] = ["notas", "planos"];

export interface InfoArquivo {
  nome: string;
  tamanho: number;
  /** mtime em ms (usado para detectar edição concorrente). */
  atualizado: number;
}
export interface ArquivoMd extends InfoArquivo {
  conteudo: string;
}

/**
 * Contextos, matérias, config e notas/planos sobre um `Disco`.
 * Não depende do Node: roda no servidor do Mac e no navegador (PWA).
 */
export class StoreBase {
  constructor(readonly disco: Disco) {}

  async lerConfig(): Promise<Config> {
    return lerJson(this.disco, "config.json", "config", configSchema);
  }

  async salvarConfig(entrada: unknown): Promise<Config> {
    const config = configSchema.parse({ ...(entrada as object), schemaVersion: SCHEMA_VERSION });
    await escreverJson(this.disco, "config.json", config);
    return config;
  }

  async listarContextos(): Promise<Array<Contexto & { materias: number }>> {
    const dirs = await this.subpastas("contextos");
    const saida: Array<Contexto & { materias: number }> = [];
    for (const id of dirs) {
      try {
        const contexto = await this.lerContexto(id);
        saida.push({ ...contexto, materias: (await this.listarMaterias(id)).length });
      } catch (e) {
        if (!(e instanceof NaoEncontrado)) throw e;
      }
    }
    return saida.sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
  }

  async lerContexto(id: string): Promise<Contexto> {
    exigirId(id, "contexto");
    return lerJson(this.disco, juntar("contextos", id, "contexto.json"), "contexto", contextoSchema);
  }

  async criarContexto(entrada: { nome: string; cor?: string | undefined }): Promise<Contexto> {
    const id = slugify(entrada.nome);
    if (!id) throw new EntradaInvalida("Nome inválido");
    const pasta = juntar("contextos", id);
    if (await this.disco.info(pasta)) throw new Conflito(`Contexto "${id}" já existe`);
    await this.disco.criarPasta(pasta);
    const contexto = contextoSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id,
      nome: entrada.nome,
      ...(entrada.cor ? { cor: entrada.cor } : {}),
    });
    await escreverJson(this.disco, juntar(pasta, "contexto.json"), contexto);
    return contexto;
  }

  async listarMaterias(contextoId: string): Promise<Materia[]> {
    exigirId(contextoId, "contexto");
    const dirs = await this.subpastas(juntar("contextos", contextoId));
    const saida: Materia[] = [];
    for (const id of dirs) {
      try {
        saida.push(await this.lerMateria(contextoId, id));
      } catch (e) {
        if (!(e instanceof NaoEncontrado)) throw e;
      }
    }
    return saida.sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
  }

  async lerMateria(contextoId: string, materiaId: string): Promise<Materia> {
    exigirId(contextoId, "contexto");
    exigirId(materiaId, "matéria");
    return lerJson(
      this.disco,
      juntar("contextos", contextoId, materiaId, "materia.json"),
      "materia",
      materiaSchema,
    );
  }

  async criarMateria(
    contextoId: string,
    entrada: { nome: string; peso?: number | undefined; prazo?: string | null | undefined },
  ): Promise<Materia> {
    await this.lerContexto(contextoId); // 404 se o contexto não existir
    const id = slugify(entrada.nome);
    if (!id) throw new EntradaInvalida("Nome inválido");
    if (id === "contexto") throw new EntradaInvalida("Nome reservado");
    const pasta = juntar("contextos", contextoId, id);
    if (await this.disco.info(pasta)) throw new Conflito(`Matéria "${id}" já existe`);
    for (const sub of ["notas", "planos", "docs", "exercicios"]) {
      await this.disco.criarPasta(juntar(pasta, sub));
    }
    const materia = materiaSchema.parse({
      schemaVersion: VERSAO_MATERIA,
      id,
      nome: entrada.nome,
      ...(entrada.peso !== undefined ? { peso: entrada.peso } : {}),
      ...(entrada.prazo !== undefined ? { prazo: entrada.prazo } : {}),
    });
    await escreverJson(this.disco, juntar(pasta, "materia.json"), materia);
    return materia;
  }

  async salvarMateria(
    contextoId: string,
    materiaId: string,
    corpo: Omit<Materia, "schemaVersion" | "id" | "fontes"> & { fontes?: Materia["fontes"] | undefined },
  ): Promise<Materia> {
    const atual = await this.lerMateria(contextoId, materiaId); // 404 se não existir
    const ids = new Set<string>();
    for (const t of corpo.topicos) {
      if (ids.has(t.id)) throw new EntradaInvalida(`Tópico duplicado: ${t.id}`);
      ids.add(t.id);
    }
    const materia = materiaSchema.parse({
      ...corpo,
      fontes: corpo.fontes ?? atual.fontes,
      schemaVersion: VERSAO_MATERIA,
      id: materiaId,
    });
    await escreverJson(this.disco, juntar("contextos", contextoId, materiaId, "materia.json"), materia);
    return materia;
  }

  /** Caminho relativo da pasta `sub` da matéria; 404 se a matéria não existir. */
  protected async pastaMateria(ctx: string, mat: string, sub: string): Promise<string> {
    await this.lerMateria(ctx, mat);
    return juntar("contextos", ctx, mat, sub);
  }

  // ---- Notas e planos (Markdown) ----

  async listarArquivos(ctx: string, mat: string, tipo: TipoConteudo): Promise<InfoArquivo[]> {
    const pasta = await this.pastaMateria(ctx, mat, tipo);
    return this.listarPasta(pasta, (n) => n.endsWith(".md"));
  }

  async lerArquivo(ctx: string, mat: string, tipo: TipoConteudo, nome: string): Promise<ArquivoMd> {
    exigirNomeMd(nome);
    const caminho = juntar(await this.pastaMateria(ctx, mat, tipo), nome);
    const info = await this.disco.info(caminho);
    const conteudo = info?.tipo === "arquivo" ? await this.disco.ler(caminho) : null;
    if (!info || conteudo === null) throw new NaoEncontrado(nome);
    return { nome, conteudo, tamanho: info.tamanho, atualizado: info.atualizado };
  }

  /**
   * Grava um .md. `base` é o `atualizado` que o cliente leu: se o arquivo mudou
   * desde então (ex.: a IA editou), lança Conflito. Sem `base`, só cria arquivo novo.
   */
  async salvarArquivo(
    ctx: string,
    mat: string,
    tipo: TipoConteudo,
    nome: string,
    conteudo: string,
    base: number | null | undefined,
  ): Promise<InfoArquivo> {
    exigirNomeMd(nome);
    const destino = juntar(await this.pastaMateria(ctx, mat, tipo), nome);
    const atual = await this.disco.info(destino);
    if (atual) {
      if (base == null) throw new Conflito(`"${nome}" já existe`);
      if (atual.atualizado !== base) throw new Conflito(`"${nome}" foi alterado fora do editor`);
    }
    await this.disco.gravar(destino, conteudo);
    const s = await this.disco.info(destino);
    if (!s) throw new NaoEncontrado(nome);
    return { nome, tamanho: s.tamanho, atualizado: s.atualizado };
  }

  /** Arquivos visíveis da pasta que passam no filtro, mais recentes primeiro. */
  protected async listarPasta(pasta: string, filtro: (nome: string) => boolean): Promise<InfoArquivo[]> {
    const saida: InfoArquivo[] = [];
    for (const item of await this.disco.listar(pasta)) {
      if (item.tipo !== "arquivo" || item.nome.startsWith(".") || !filtro(item.nome)) continue;
      const s = await this.disco.info(juntar(pasta, item.nome));
      if (s) saida.push({ nome: item.nome, tamanho: s.tamanho, atualizado: s.atualizado });
    }
    return saida.sort((a, b) => b.atualizado - a.atualizado);
  }

  private async subpastas(pasta: string): Promise<string[]> {
    return (await this.disco.listar(pasta))
      .filter((i) => i.tipo === "pasta" && idSchema.safeParse(i.nome).success)
      .map((i) => i.nome);
  }
}

/** Nome de arquivo sem separadores, sem ponto inicial e de tamanho razoável. */
export function exigirNomeArquivo(nome: string): string {
  if (!nome || nome.length > 200 || nome.startsWith(".") || /[/\\\0]/.test(nome)) {
    throw new CaminhoInvalido(`Nome de arquivo inválido: ${JSON.stringify(nome)}`);
  }
  return nome;
}

function exigirNomeMd(nome: string): string {
  exigirNomeArquivo(nome);
  if (!nome.endsWith(".md")) throw new CaminhoInvalido(`Esperado arquivo .md: ${nome}`);
  return nome;
}
