import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ErroApi, type PreviaExclusao, type ResultadoExclusao } from "../api";

type Tipo = "materia" | "contexto";

const ROTULO: Record<Tipo, { o: string; nome: string; titulo: string }> = {
  materia: { o: "a matéria", nome: "da matéria", titulo: "Excluir matéria" },
  contexto: { o: "o contexto", nome: "do contexto", titulo: "Excluir contexto" },
};

interface Props {
  tipo: Tipo;
  carregarPrevia: () => Promise<PreviaExclusao>;
  excluir: (confirmarDocs: boolean) => Promise<ResultadoExclusao>;
  aoExcluir: () => void;
}

const contar = (n: number, um: string, varios: string) => `${n} ${n === 1 ? um : varios}`;
const mensagem = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Área recolhida no fim da página, longe das ações do dia a dia. */
export function ZonaExclusao(p: Props) {
  const [aberto, setAberto] = useState(false);
  return (
    <>
      <details className="zona-exclusao">
        <summary>{p.tipo === "materia" ? "Opções da matéria" : "Opções do contexto"}</summary>
        <p className="suave">Excluir apaga {ROTULO[p.tipo].o} e o que há dentro. Não dá para desfazer pelo app.</p>
        <button type="button" className="secundario perigo" onClick={() => setAberto(true)}>
          {ROTULO[p.tipo].titulo}…
        </button>
      </details>
      {aberto && <ModalExclusao {...p} aoFechar={() => setAberto(false)} />}
    </>
  );
}

/** Mostra o que será apagado e só libera a exclusão depois de o nome ser digitado. */
function ModalExclusao({ tipo, carregarPrevia, excluir, aoExcluir, aoFechar }: Props & { aoFechar: () => void }) {
  const dialogo = useRef<HTMLDialogElement>(null);
  const titulo = useId();
  const [previa, setPrevia] = useState<PreviaExclusao>();
  const [nome, setNome] = useState("");
  const [excluindo, setExcluindo] = useState(false);
  const [erro, setErro] = useState<string>();

  const carregar = () => carregarPrevia().then(setPrevia, (e: unknown) => setErro(mensagem(e)));

  useEffect(() => {
    const d = dialogo.current;
    if (d && !d.open) d.showModal();
    void carregar();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const confere = !!previa && nome.trim().normalize("NFC") === previa.nome.trim().normalize("NFC");

  async function enviar(e: FormEvent) {
    e.preventDefault();
    if (!previa || !confere || excluindo) return;
    setExcluindo(true);
    setErro(undefined);
    try {
      // Só confirma docs/ quando o aviso deles estava na tela.
      await excluir(previa.docs > 0);
      aoExcluir();
    } catch (err) {
      setExcluindo(false);
      if (err instanceof ErroApi && err.status === 409) {
        // Apareceram arquivos em docs/ depois da prévia: mostra a contagem nova e pede o nome outra vez.
        setNome("");
        await carregar();
        setErro("Há arquivos novos em docs/. Confira a lista atualizada e digite o nome de novo.");
      } else {
        setErro(mensagem(err));
      }
    }
  }

  return (
    <dialog
      ref={dialogo}
      className="modal"
      aria-labelledby={titulo}
      onCancel={(e) => {
        if (excluindo) e.preventDefault();
      }}
      onClose={aoFechar}
    >
      <form onSubmit={enviar}>
        <h2 id={titulo}>{ROTULO[tipo].titulo}</h2>
        {!previa && !erro && <p className="suave">Contando o que será apagado…</p>}
        {previa && (
          <>
            <p>
              Isto apaga {ROTULO[tipo].o} <strong>{previa.nome}</strong>:
            </p>
            <ul>
              {tipo === "contexto" && <li>{contar(previa.materias, "matéria", "matérias")}</li>}
              <li>{contar(previa.exercicios, "exercício (com as tentativas)", "exercícios (com as tentativas)")}</li>
              <li>{contar(previa.flashcards, "flashcard", "flashcards")}</li>
              <li>{contar(previa.notas, "nota", "notas")}</li>
              <li>{contar(previa.planos, "plano", "planos")}</li>
              {previa.visualizacoes > 0 && (
                <li>{contar(previa.visualizacoes, "visualização", "visualizações")}</li>
              )}
              <li>{contar(previa.docs, "arquivo em docs/", "arquivos em docs/")}</li>
            </ul>
            {previa.docs > 0 && (
              <p className="erro">
                <strong>Atenção:</strong> docs/ fica fora do git. {contar(previa.docs, "arquivo será perdido", "arquivos serão perdidos")} sem
                como recuperar. Se precisar, copie antes.
              </p>
            )}
            <p className="suave">
              {previa.blocosPlanejados > 0 &&
                `Sai da agenda: ${contar(previa.blocosPlanejados, "bloco planejado", "blocos planejados")}. `}
              O histórico da agenda, as sessões de estudo e os relatórios são mantidos. Uma sessão em andamento
              aqui é descartada.
            </p>
            <label>
              Para confirmar, digite o nome {ROTULO[tipo].nome}: <strong>{previa.nome}</strong>
              <input value={nome} onChange={(e) => setNome(e.target.value)} autoComplete="off" autoFocus />
            </label>
          </>
        )}
        {erro && <p className="erro" role="alert">{erro}</p>}
        <div className="modal-acoes">
          <button type="button" className="secundario" onClick={() => dialogo.current?.close()} disabled={excluindo}>
            Cancelar
          </button>
          <button type="submit" className="perigo" disabled={!confere || excluindo}>
            {excluindo ? "Excluindo…" : "Excluir definitivamente"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
