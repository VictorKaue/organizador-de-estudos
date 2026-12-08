import { juntar } from "./disco";
import { CaminhoInvalido, NaoEncontrado } from "./erros";
import { exigirId, type StoreBase } from "./store";

/**
 * Visualizações interativas: páginas HTML autocontidas em
 * `contextos/<ctx>/<mat>/visualizacoes/<slug>.html`, escritas pela IA.
 * O app só lê; o front exibe cada uma num iframe isolado (sandbox sem mesma origem).
 */
export interface InfoVisualizacao {
  ctx: string;
  mat: string;
  /** Nome do arquivo (`<slug>.html`). */
  nome: string;
  titulo: string;
  descricao: string | null;
  /** Ids de tópicos da matéria (`<meta name="estudos:topicos">`). */
  topicos: string[];
  tamanho: number;
  /** mtime em ms. */
  atualizado: number;
}

export interface Visualizacao extends InfoVisualizacao {
  conteudo: string;
}

export interface InfoVisualizacaoComMateria extends InfoVisualizacao {
  materiaNome: string;
  contextoNome: string;
}

const PASTA = "visualizacoes";
const LIMITE_BYTES = 4 * 1024 * 1024;
const RE_NOME = /^[a-z0-9][a-z0-9-]*\.html$/;

function exigirNome(nome: string): string {
  if (!RE_NOME.test(nome) || nome.length > 120) {
    throw new CaminhoInvalido(`Visualização inválida: ${JSON.stringify(nome)}`);
  }
  return nome;
}

function decodificarEntidades(texto: string): string {
  return texto
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function lerMeta(html: string, nome: string): string | null {
  const re = new RegExp(`<meta\\s+[^>]*name=["']${nome}["'][^>]*>`, "i");
  const tag = re.exec(html)?.[0];
  if (!tag) return null;
  const conteudo = /content=["']([^"']*)["']/i.exec(tag)?.[1];
  return conteudo === undefined ? null : decodificarEntidades(conteudo).trim();
}

/** Título, descrição e tópicos a partir do `<title>` e das metas `estudos:*` do HTML. */
export function descreverVisualizacao(
  ctx: string,
  mat: string,
  nome: string,
  html: string,
  tamanho: number,
  atualizado: number,
): InfoVisualizacao {
  const titulo = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const topicos = (lerMeta(html, "estudos:topicos") ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  return {
    ctx,
    mat,
    nome,
    titulo: titulo ? decodificarEntidades(titulo).trim() || nome : nome.replace(/\.html$/, ""),
    descricao: lerMeta(html, "estudos:descricao") || null,
    topicos,
    tamanho,
    atualizado,
  };
}

export class Visualizacoes {
  constructor(private readonly store: StoreBase) {}

  private async pasta(ctx: string, mat: string): Promise<string> {
    exigirId(ctx, "Contexto");
    exigirId(mat, "Matéria");
    await this.store.lerMateria(ctx, mat); // 404 se a matéria não existir
    return juntar("contextos", ctx, mat, PASTA);
  }

  async listar(ctx: string, mat: string): Promise<InfoVisualizacao[]> {
    const pasta = await this.pasta(ctx, mat);
    const disco = this.store.disco;
    const saida: InfoVisualizacao[] = [];
    for (const item of await disco.listar(pasta)) {
      if (item.tipo !== "arquivo" || !RE_NOME.test(item.nome)) continue;
      const caminho = juntar(pasta, item.nome);
      const s = await disco.info(caminho);
      if (!s || s.tamanho > LIMITE_BYTES) continue;
      const conteudo = await disco.ler(caminho);
      if (conteudo === null) continue;
      saida.push(descreverVisualizacao(ctx, mat, item.nome, conteudo, s.tamanho, s.atualizado));
    }
    return saida.sort((a, b) => a.titulo.localeCompare(b.titulo, "pt-BR"));
  }

  /** Todas as visualizações de todas as matérias (tela Laboratório). */
  async listarTodas(): Promise<InfoVisualizacaoComMateria[]> {
    const saida: InfoVisualizacaoComMateria[] = [];
    for (const ctx of await this.store.listarContextos()) {
      for (const mat of await this.store.listarMaterias(ctx.id)) {
        for (const v of await this.listar(ctx.id, mat.id)) {
          saida.push({ ...v, materiaNome: mat.nome, contextoNome: ctx.nome });
        }
      }
    }
    return saida;
  }

  async ler(ctx: string, mat: string, nome: string): Promise<Visualizacao> {
    exigirNome(nome);
    const caminho = juntar(await this.pasta(ctx, mat), nome);
    const s = await this.store.disco.info(caminho);
    if (!s || s.tipo !== "arquivo" || s.tamanho > LIMITE_BYTES) throw new NaoEncontrado(nome);
    const conteudo = await this.store.disco.ler(caminho);
    if (conteudo === null) throw new NaoEncontrado(nome);
    return { ...descreverVisualizacao(ctx, mat, nome, conteudo, s.tamanho, s.atualizado), conteudo };
  }
}
