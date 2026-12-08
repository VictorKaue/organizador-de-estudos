/** Erros de domínio do núcleo; as rotas os traduzem em 400/404/409. */
export class CaminhoInvalido extends Error {}
export class NaoEncontrado extends Error {}
export class Conflito extends Error {}
export class EntradaInvalida extends Error {}
/** Excluir apagaria arquivos de docs/ (fora do git, sem volta) e falta a confirmação explícita. */
export class DocsSemConfirmacao extends Conflito {
  constructor(readonly arquivos: number) {
    super(
      `A exclusão apagaria ${arquivos} ${arquivos === 1 ? "arquivo" : "arquivos"} de docs/ ` +
        "(fora do git, sem como recuperar). Confirme com ?confirmarDocs=1.",
    );
  }
}
