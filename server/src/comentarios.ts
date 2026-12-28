import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { ZodError, type z } from "zod";
import {
  SCHEMA_VERSION,
  comentarioSchema,
  comentariosArquivoSchema,
  migrar,
  type Comentario,
  type atualizaComentarioSchema,
  type novoComentarioSchema,
} from "@estudos/shared";
import { EntradaInvalida, NaoEncontrado, escreverJson, exigirId, type Store } from "./fs-store";

export interface ComentariosListados {
  comentarios: Comentario[];
  /** Mensagem quando `comentarios.json` existe mas é inválido (edição manual/IA). */
  erro: string | null;
}

function mensagemDe(e: unknown): string {
  if (e instanceof ZodError) {
    return e.issues.map((i) => `${i.path.join(".") || "(raiz)"}: ${i.message}`).join("; ");
  }
  return e instanceof Error ? e.message : String(e);
}

/** Comentários do aluno em trechos de notas e planos (`comentarios.json`, um por matéria). */
export class Comentarios {
  private fila: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: Store) {}

  private arquivo(ctx: string, mat: string): string {
    exigirId(ctx, "contexto");
    exigirId(mat, "matéria");
    return this.store.caminhoDe("contextos", ctx, mat, "comentarios.json");
  }

  private async carregar(ctx: string, mat: string): Promise<Comentario[]> {
    let texto: string;
    try {
      texto = await readFile(this.arquivo(ctx, mat), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const { dados } = migrar("comentarios", JSON.parse(texto));
    return comentariosArquivoSchema.parse(dados).comentarios;
  }

  async ler(ctx: string, mat: string): Promise<ComentariosListados> {
    await this.store.lerMateria(ctx, mat); // 404 se a matéria não existir
    try {
      return { comentarios: await this.carregar(ctx, mat), erro: null };
    } catch (e) {
      return { comentarios: [], erro: `comentarios.json inválido: ${mensagemDe(e)}` };
    }
  }

  /** Lê, altera e grava, uma operação por vez (sem perder escritas simultâneas). */
  private async mutar<T>(ctx: string, mat: string, alterar: (lista: Comentario[]) => T): Promise<T> {
    await this.store.lerMateria(ctx, mat);
    const tarefa = async () => {
      let lista: Comentario[];
      try {
        lista = await this.carregar(ctx, mat);
      } catch (e) {
        throw new EntradaInvalida(`comentarios.json inválido; corrija o arquivo antes: ${mensagemDe(e)}`);
      }
      const resultado = alterar(lista);
      await escreverJson(this.arquivo(ctx, mat), { schemaVersion: SCHEMA_VERSION, comentarios: lista });
      return resultado;
    };
    const atual = this.fila.then(tarefa);
    this.fila = atual.catch(() => undefined);
    return atual;
  }

  async criar(
    ctx: string,
    mat: string,
    entrada: z.infer<typeof novoComentarioSchema>,
    agora = new Date(),
  ): Promise<Comentario> {
    await this.store.lerArquivo(ctx, mat, entrada.pasta, entrada.arquivo); // 404 se a nota não existir
    return this.mutar(ctx, mat, (lista) => {
      const comentario = comentarioSchema.parse({
        ...entrada,
        id: `k-${randomBytes(4).toString("hex")}`,
        criado: agora.toISOString(),
      });
      lista.push(comentario);
      return comentario;
    });
  }

  async atualizar(
    ctx: string,
    mat: string,
    id: string,
    campos: z.infer<typeof atualizaComentarioSchema>,
  ): Promise<Comentario> {
    return this.mutar(ctx, mat, (lista) => Object.assign(achar(lista, id), campos));
  }

  /** Acrescenta uma mensagem do aluno; continuar a conversa reabre o comentário. */
  async responder(ctx: string, mat: string, id: string, texto: string, agora = new Date()): Promise<Comentario> {
    return this.mutar(ctx, mat, (lista) => {
      const c = achar(lista, id);
      c.respostas.push({ autor: "aluno", texto, criado: agora.toISOString() });
      c.resolvido = false;
      return c;
    });
  }

  async excluir(ctx: string, mat: string, id: string): Promise<void> {
    await this.mutar(ctx, mat, (lista) => {
      lista.splice(lista.indexOf(achar(lista, id)), 1);
    });
  }
}

function achar(lista: Comentario[], id: string): Comentario {
  const c = lista.find((x) => x.id === id);
  if (!c) throw new NaoEncontrado(id);
  return c;
}
