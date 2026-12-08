import { CaminhoInvalido } from "./erros";

/**
 * Acesso a arquivos de texto da pasta de dados, independente do ambiente.
 * Caminhos são relativos à raiz dos dados, no estilo POSIX ("contextos/x/materia.json");
 * "" é a própria raiz. No Mac a implementação é `DiscoNode` (node:fs); no navegador, IndexedDB.
 */
export interface Disco {
  /** Conteúdo UTF-8, ou null se o arquivo não existe. */
  ler(caminho: string): Promise<string | null>;
  /** Grava (substituindo) de forma atômica; cria as pastas que faltarem. */
  gravar(caminho: string, conteudo: string): Promise<void>;
  /** Acrescenta ao fim (cria o arquivo e as pastas se faltarem). */
  acrescentar(caminho: string, conteudo: string): Promise<void>;
  /** Itens diretos da pasta ([] se ela não existe). */
  listar(pasta: string): Promise<EntradaPasta[]>;
  /** null se o caminho não existe. */
  info(caminho: string): Promise<InfoCaminho | null>;
  /** Cria a pasta e as que faltarem (idempotente). */
  criarPasta(pasta: string): Promise<void>;
  /** Apaga o arquivo, ou a pasta com tudo dentro (irreversível). Idempotente; a raiz é recusada. */
  remover(caminho: string): Promise<void>;
}

export interface EntradaPasta {
  nome: string;
  tipo: "arquivo" | "pasta";
}

export interface InfoCaminho {
  tipo: "arquivo" | "pasta";
  /** Bytes (UTF-8). */
  tamanho: number;
  /** Última modificação, em ms; usado para detectar edição concorrente. */
  atualizado: number;
}

/**
 * Une partes (cada uma um nome ou um caminho relativo já montado) num caminho relativo.
 * Recusa segmentos vazios, "." e ".." e barras invertidas: o resultado nunca sai da raiz.
 */
export function juntar(...partes: string[]): string {
  const caminho = partes.join("/");
  for (const seg of caminho.split("/")) {
    if (!seg || seg === "." || seg === ".." || /[\\\0]/.test(seg)) {
      throw new CaminhoInvalido(`Caminho inválido: ${JSON.stringify(caminho)}`);
    }
  }
  return caminho;
}

/** Pasta que contém o caminho ("" para itens da raiz). */
export function pastaDe(caminho: string): string {
  const i = caminho.lastIndexOf("/");
  return i === -1 ? "" : caminho.slice(0, i);
}

/** `n` bytes aleatórios em hexadecimal (Web Crypto: Node 20+ e navegadores). */
export function hexAleatorio(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const codificador = new TextEncoder();

/** Disco em memória (testes e base para o armazenamento do navegador). */
export class DiscoMemoria implements Disco {
  private readonly arquivos = new Map<string, { conteudo: string; atualizado: number }>();
  private readonly pastas = new Set<string>([""]);
  private ultimo = 0;

  constructor(inicial: Record<string, string> = {}) {
    for (const [caminho, conteudo] of Object.entries(inicial)) this.gravarSinc(caminho, conteudo);
  }

  /** Relógio estritamente crescente: duas gravações seguidas nunca têm o mesmo `atualizado`. */
  private agora(): number {
    this.ultimo = Math.max(Date.now(), this.ultimo + 1);
    return this.ultimo;
  }

  private validar(caminho: string): void {
    if (caminho !== "") juntar(caminho);
  }

  private criarPastasSinc(pasta: string): void {
    this.validar(pasta);
    if (this.arquivos.has(pasta)) throw new CaminhoInvalido(`Não é uma pasta: ${pasta}`);
    for (let p = pasta; p !== ""; p = pastaDe(p)) this.pastas.add(p);
  }

  private gravarSinc(caminho: string, conteudo: string): void {
    this.validar(caminho);
    if (caminho === "" || this.pastas.has(caminho)) throw new CaminhoInvalido(`É uma pasta: ${caminho}`);
    this.criarPastasSinc(pastaDe(caminho));
    this.arquivos.set(caminho, { conteudo, atualizado: this.agora() });
  }

  async ler(caminho: string): Promise<string | null> {
    this.validar(caminho);
    return this.arquivos.get(caminho)?.conteudo ?? null;
  }

  async gravar(caminho: string, conteudo: string): Promise<void> {
    this.gravarSinc(caminho, conteudo);
  }

  async acrescentar(caminho: string, conteudo: string): Promise<void> {
    this.gravarSinc(caminho, (this.arquivos.get(caminho)?.conteudo ?? "") + conteudo);
  }

  async listar(pasta: string): Promise<EntradaPasta[]> {
    this.validar(pasta);
    if (!this.pastas.has(pasta)) return [];
    const prefixo = pasta === "" ? "" : `${pasta}/`;
    const filhos = (todos: Iterable<string>) =>
      [...todos].filter((c) => c !== "" && c.startsWith(prefixo) && !c.slice(prefixo.length).includes("/"));
    return [
      ...filhos(this.pastas).map((c) => ({ nome: c.slice(prefixo.length), tipo: "pasta" as const })),
      ...filhos(this.arquivos.keys()).map((c) => ({ nome: c.slice(prefixo.length), tipo: "arquivo" as const })),
    ];
  }

  async info(caminho: string): Promise<InfoCaminho | null> {
    this.validar(caminho);
    const a = this.arquivos.get(caminho);
    if (a) return { tipo: "arquivo", tamanho: codificador.encode(a.conteudo).length, atualizado: a.atualizado };
    return this.pastas.has(caminho) ? { tipo: "pasta", tamanho: 0, atualizado: 0 } : null;
  }

  async criarPasta(pasta: string): Promise<void> {
    this.criarPastasSinc(pasta);
  }

  async remover(caminho: string): Promise<void> {
    juntar(caminho); // recusa a raiz ("") e caminhos inválidos
    const dentro = (c: string) => c === caminho || c.startsWith(`${caminho}/`);
    for (const c of [...this.arquivos.keys()]) if (dentro(c)) this.arquivos.delete(c);
    for (const c of [...this.pastas]) if (dentro(c)) this.pastas.delete(c);
  }
}
