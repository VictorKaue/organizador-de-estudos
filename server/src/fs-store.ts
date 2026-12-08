import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { SCHEMA_VERSION, configSchema } from "@estudos/shared";
import { juntar } from "./disco";
import { DiscoNode, resolverDentro } from "./disco-node";
import { NaoEncontrado } from "./erros";
import { StoreBase, escreverJson, exigirNomeArquivo, type InfoArquivo } from "./store";
import {
  AGENTES,
  CLAUDE_MD_DADOS,
  COMANDOS,
  FORMATO_DADOS_MD,
  FORMATO_EXERCICIO_MD,
  GEMINI_DADOS,
  GEMINI_EXTRA_DADOS,
  GITIGNORE_DADOS,
  IMPORT_FORMATO,
  PROCEDIMENTO_REVISAO_MD,
  SCRIPTS,
  SETTINGS_DADOS,
} from "./templates";

// O núcleo (sem Node) mora em store.ts/erros.ts; reexportado aqui para quem já importava deste módulo.
export { CaminhoInvalido, Conflito, EntradaInvalida, NaoEncontrado } from "./erros";
export { resolverDentro } from "./disco-node";
export {
  TIPOS_CONTEUDO,
  exigirId,
  type ArquivoMd,
  type InfoArquivo,
  type TipoConteudo,
} from "./store";

const execFileAsync = promisify(execFile);

/**
 * Store do Mac: o núcleo sobre a pasta real, mais o que só existe aqui —
 * arquivos-base e git da pasta de dados (`iniciar`) e documentos binários (`docs/`).
 */
export class Store extends StoreBase {
  readonly raiz: string;

  constructor(raiz: string) {
    const disco = new DiscoNode(raiz);
    super(disco);
    this.raiz = disco.raiz;
  }

  /** Cria a pasta de dados com arquivos-base e repositório git próprio (idempotente). */
  async iniciar(): Promise<void> {
    const d = this.disco;
    for (const pasta of ["contextos", "progresso", "agenda", "relatorios"]) await d.criarPasta(pasta);

    if (!(await d.info("config.json"))) {
      await escreverJson(d, "config.json", configSchema.parse({ schemaVersion: SCHEMA_VERSION }));
    }
    const claude = await d.ler("CLAUDE.md");
    if (claude === null) {
      await d.gravar("CLAUDE.md", CLAUDE_MD_DADOS);
    } else if (!claude.includes(IMPORT_FORMATO)) {
      // CLAUDE.md é do usuário; só garantimos a ligação com o formato mantido pelo app.
      await d.gravar("CLAUDE.md", `${claude.trimEnd()}\n\n## Formato dos dados e procedimentos\n${IMPORT_FORMATO}\n`);
    }
    // Contexto opcional para o Gemini CLI (o GEMINI.md da raiz o importa); é do usuário, então só criamos se faltar.
    for (const [nome, conteudo] of [["GEMINI.md", GEMINI_DADOS], ["GEMINI-extra.md", GEMINI_EXTRA_DADOS]] as const) {
      if (!(await d.info(nome))) await d.gravar(nome, conteudo);
    }
    if (!(await d.info(".gitignore"))) await d.gravar(".gitignore", GITIGNORE_DADOS);

    // Documentação e comandos gerenciados pelo app: regravados só se o conteúdo mudou.
    const gerenciados: Array<[string, string]> = [
      [juntar(".claude", "formato-dados.md"), FORMATO_DADOS_MD],
      ...Object.entries(COMANDOS).map(([nome, c]): [string, string] => [juntar(".claude", "commands", `${nome}.md`), c]),
      [juntar(".claude", "formato-exercicio.md"), FORMATO_EXERCICIO_MD],
      [juntar(".claude", "settings.json"), SETTINGS_DADOS],
      [juntar(".claude", "procedimento-revisao.md"), PROCEDIMENTO_REVISAO_MD],
      ...Object.entries(AGENTES).map(([nome, c]): [string, string] => [juntar(".claude", "agents", `${nome}.md`), c]),
      ...Object.entries(SCRIPTS).map(([nome, c]): [string, string] => [juntar(".claude", "scripts", nome), c]),
    ];
    for (const pasta of ["commands", "agents", "scripts"]) await d.criarPasta(juntar(".claude", pasta));
    for (const [caminho, conteudo] of gerenciados) {
      if ((await d.ler(caminho)) !== conteudo) await d.gravar(caminho, conteudo);
    }

    if (!(await d.info(".git"))) {
      try {
        await execFileAsync("git", ["init", "--quiet"], { cwd: this.raiz });
        // Primeiro commit com os arquivos-base; identidade própria para não depender da configuração do git do usuário.
        await execFileAsync("git", ["add", "-A"], { cwd: this.raiz });
        await execFileAsync(
          "git",
          ["-c", "user.name=Organizador de Estudos", "-c", "user.email=organizador@localhost", "commit", "--quiet", "-m", "🎉 chore: pasta de dados criada pelo app"],
          { cwd: this.raiz },
        );
      } catch (e) {
        console.warn("Aviso: não foi possível criar o repositório git da pasta de dados:", (e as Error).message);
      }
    }
  }

  // ---- Documentos (PDFs, imagens...): binários, fora do git; só no Mac ----

  /** Caminho absoluto da pasta docs/ da matéria; 404 se a matéria não existir. */
  private async pastaDocs(ctx: string, mat: string): Promise<string> {
    return resolverDentro(this.raiz, ...(await this.pastaMateria(ctx, mat, "docs")).split("/"));
  }

  async listarDocs(ctx: string, mat: string): Promise<InfoArquivo[]> {
    return this.listarPasta(await this.pastaMateria(ctx, mat, "docs"), () => true);
  }

  /** Grava um upload sem sobrescrever: se o nome existe, acrescenta " (2)", " (3)"... */
  async salvarDoc(ctx: string, mat: string, nomeOriginal: string, dados: Uint8Array): Promise<InfoArquivo> {
    const pasta = await this.pastaDocs(ctx, mat);
    await mkdir(pasta, { recursive: true });
    const nome = nomeSeguro(nomeOriginal);
    const ext = path.extname(nome);
    const raiz = ext ? nome.slice(0, -ext.length) : nome;
    let final = nome;
    for (let n = 2; await statOuNulo(resolverDentro(pasta, final)); n += 1) {
      final = `${raiz} (${n})${ext}`;
    }
    const destino = resolverDentro(pasta, final);
    await writeFile(destino, dados);
    const s = await stat(destino);
    return { nome: final, tamanho: s.size, atualizado: s.mtimeMs };
  }

  async lerDoc(ctx: string, mat: string, nome: string): Promise<{ dados: Buffer; info: InfoArquivo }> {
    exigirNomeArquivo(nome);
    const caminho = resolverDentro(await this.pastaDocs(ctx, mat), nome);
    const s = await statOuNulo(caminho);
    if (!s || !s.isFile()) throw new NaoEncontrado(nome);
    return { dados: await readFile(caminho), info: { nome, tamanho: s.size, atualizado: s.mtimeMs } };
  }
}

/** Remove separadores e caracteres problemáticos de um nome vindo de upload. */
export function nomeSeguro(original: string): string {
  const base = original.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const limpo = base.replace(/[\u0000-\u001f:*?"<>|]/g, "-").replace(/^\.+/, "").trim();
  return (limpo || "arquivo").slice(0, 200);
}

async function statOuNulo(caminho: string) {
  try {
    return await stat(caminho);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
