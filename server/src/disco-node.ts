import { appendFile, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { hexAleatorio, juntar, type Disco, type EntradaPasta, type InfoCaminho } from "./disco";
import { CaminhoInvalido } from "./erros";

/** Resolve `partes` dentro de `raiz`; lança se o resultado escapar dela. */
export function resolverDentro(raiz: string, ...partes: string[]): string {
  const base = path.resolve(raiz);
  const alvo = path.resolve(base, ...partes);
  if (alvo !== base && !alvo.startsWith(base + path.sep)) {
    throw new CaminhoInvalido(`Caminho fora da pasta de dados: ${partes.join("/")}`);
  }
  return alvo;
}

function ausente(e: unknown): boolean {
  const codigo = (e as NodeJS.ErrnoException).code;
  return codigo === "ENOENT" || codigo === "ENOTDIR";
}

/** Disco sobre uma pasta real (node:fs). */
export class DiscoNode implements Disco {
  readonly raiz: string;

  constructor(raiz: string) {
    this.raiz = path.resolve(raiz);
  }

  /** Caminho absoluto de um caminho relativo dos dados. */
  absoluto(caminho: string): string {
    return caminho === "" ? this.raiz : resolverDentro(this.raiz, ...caminho.split("/"));
  }

  async ler(caminho: string): Promise<string | null> {
    try {
      return await readFile(this.absoluto(caminho), "utf8");
    } catch (e) {
      if (ausente(e)) return null;
      throw e;
    }
  }

  async gravar(caminho: string, conteudo: string): Promise<void> {
    const destino = this.absoluto(caminho);
    await mkdir(path.dirname(destino), { recursive: true });
    const tmp = path.join(path.dirname(destino), `.${path.basename(destino)}.${hexAleatorio(4)}.tmp`);
    await writeFile(tmp, conteudo, "utf8");
    await rename(tmp, destino);
  }

  async acrescentar(caminho: string, conteudo: string): Promise<void> {
    const destino = this.absoluto(caminho);
    await mkdir(path.dirname(destino), { recursive: true });
    await appendFile(destino, conteudo, "utf8");
  }

  async listar(pasta: string): Promise<EntradaPasta[]> {
    let itens;
    try {
      itens = await readdir(this.absoluto(pasta), { withFileTypes: true });
    } catch (e) {
      if (ausente(e)) return [];
      throw e;
    }
    const saida: EntradaPasta[] = [];
    for (const item of itens) {
      if (item.isFile()) saida.push({ nome: item.name, tipo: "arquivo" });
      else if (item.isDirectory()) saida.push({ nome: item.name, tipo: "pasta" });
    }
    return saida;
  }

  async info(caminho: string): Promise<InfoCaminho | null> {
    try {
      const s = await stat(this.absoluto(caminho));
      return { tipo: s.isDirectory() ? "pasta" : "arquivo", tamanho: s.size, atualizado: s.mtimeMs };
    } catch (e) {
      if (ausente(e)) return null;
      throw e;
    }
  }

  async criarPasta(pasta: string): Promise<void> {
    await mkdir(this.absoluto(pasta), { recursive: true });
  }

  async remover(caminho: string): Promise<void> {
    juntar(caminho); // recusa a raiz ("") e caminhos inválidos
    const destino = this.absoluto(caminho);
    // Um link simbólico no meio do caminho levaria a exclusão para fora da pasta de primeiro nível.
    const partes = caminho.split("/");
    if (partes.length > 1) {
      let base: string;
      let pai: string;
      try {
        base = await realpath(this.absoluto(partes[0]!));
        pai = await realpath(path.dirname(destino));
      } catch (e) {
        if (ausente(e)) return;
        throw e;
      }
      if (pai !== path.join(base, ...partes.slice(1, -1))) {
        throw new CaminhoInvalido(`Caminho passa por um link simbólico: ${caminho}`);
      }
    }
    // Se o próprio destino for um link, o rm apaga só o link, não o alvo.
    await rm(destino, { recursive: true, force: true });
  }
}
