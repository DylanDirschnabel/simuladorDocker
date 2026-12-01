import { Component, computed, effect, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DialogModule } from 'primeng/dialog';
import { DockerEngineService } from '../../simulador/docker-engine.service';
import { HOME } from '../../simulador/host';
import {
  lerDockerfile,
  tipoInstrucao,
} from '../../simulador/leitor-dockerfile';
import { Camada, Container, ErroDocker, Imagem } from '../../simulador/modelos';
import { tamanho } from '../../simulador/utils';
import { nomeBase } from '../../simulador/vfs';

/** Cartão de arquivo no painel: nome, comando sugerido e as primeiras linhas. */
interface ArquivoVisual {
  caminho: string;
  titulo: string;
  comando: string;
  linhas: { texto: string; tipo: string }[];
}

@Component({
  selector: 'app-painel-visualizacao',
  imports: [DialogModule, FormsModule],
  templateUrl: './painel-visualizacao.component.html',
  styleUrl: './painel-visualizacao.component.css',
})
export class PainelVisualizacaoComponent {
  private readonly engine = inject(DockerEngineService);

  readonly imagens = this.engine.imagens;
  readonly containers = this.engine.containers;
  readonly tamanho = tamanho;

  /** Os cartões são montados a partir dos arquivos reais do host: mudou o arquivo, muda o cartão. */
  readonly arquivos = computed(() =>
    this.engine.arquivosHost().map((caminho) => this.visual(caminho)),
  );

  // ---- Editor ----
  /** Caminho aberto no editor (o mesmo sinal usado pelo comando nano). */
  readonly editando = this.engine.editando;
  texto = '';
  readonly criandoNovo = signal(false);
  novoNome = '';

  constructor() {
    // Sempre que um arquivo é aberto, carrega o conteúdo dele no editor
    effect(() => {
      const caminho = this.editando();
      this.texto = caminho ? (this.engine.host.ler(caminho) ?? '') : '';
    });
  }

  /** Monta o cartão de um arquivo. Dockerfiles são lidos pelo leitor de verdade (mostra erros também). */
  private visual(caminho: string): ArquivoVisual {
    const titulo = nomeBase(caminho);
    const conteudo = this.engine.host.ler(caminho) ?? '';

    if (titulo.startsWith('Dockerfile')) {
      const tag =
        titulo === 'Dockerfile'
          ? 'site'
          : titulo.split('.').pop()!.toLowerCase();
      const comando = `docker build ${titulo === 'Dockerfile' ? '' : `-f ${titulo} `}-t ${tag} .`;
      try {
        const linhas = lerDockerfile(conteudo, titulo).map((i) => ({
          texto: i.texto,
          tipo: tipoInstrucao(i.nome),
        }));
        return { caminho, titulo, comando, linhas };
      } catch (e) {
        const mensagem =
          e instanceof ErroDocker ? e.message : 'erro ao ler o arquivo';
        return {
          caminho,
          titulo,
          comando,
          linhas: [{ texto: mensagem, tipo: 'erro' }],
        };
      }
    }

    const primeiras = (n: number) =>
      conteudo
        .split('\n')
        .filter((l) => l.trim())
        .slice(0, n)
        .map((texto) => ({ texto, tipo: '' }));

    if (titulo === 'docker-compose.yml') {
      return {
        caminho,
        titulo,
        comando: 'docker compose up -d',
        linhas: primeiras(8),
      };
    }
    return { caminho, titulo, comando: `cat ${titulo}`, linhas: primeiras(4) };
  }

  abrir(caminho: string): void {
    this.editando.set(caminho);
  }

  existe(caminho: string | null): boolean {
    return !!caminho && this.engine.host.existe(caminho);
  }

  salvar(): void {
    const caminho = this.editando();
    if (!caminho) return;
    this.engine.host.escrever(caminho, this.texto);
    this.engine.notificar();
    this.fechar();
  }

  excluir(): void {
    const caminho = this.editando();
    if (!caminho) return;
    this.engine.host.remover(caminho);
    this.engine.notificar();
    this.fechar();
  }

  fechar(): void {
    this.editando.set(null);
  }

  novoArquivo(): void {
    this.novoNome = '';
    this.criandoNovo.set(true);
  }

  /** Cria o arquivo na pasta do usuário e já abre no editor. */
  confirmarNovo(): void {
    const nome = this.novoNome.trim();
    if (!nome || nome.includes('/')) return;
    this.criandoNovo.set(false);
    this.editando.set(`${HOME}/${nome}`);
  }

  // ---- Contêineres ----

  tamanhoRW(c: Container): string {
    return tamanho(this.engine.tamanhoRW(c));
  }

  /** O que está na camada gravável. "−" = arquivo apagado (whiteout). */
  itensRW(c: Container): string[] {
    return [...c.camadaRW.entries()].map(([caminho, entrada]) =>
      entrada === null ? `− ${caminho}` : `+ ${caminho}`,
    );
  }

  // ---- Imagens ----

  private readonly usoCamadas = computed(() => {
    const uso = new Map<string, number>();
    for (const c of this.imagens().flatMap((i) => i.camadas))
      uso.set(c.digest, (uso.get(c.digest) ?? 0) + 1);
    return uso;
  });

  usos(camada: Camada): number {
    return this.usoCamadas().get(camada.digest) ?? 0;
  }

  camadasDeCima(imagem: Imagem): Camada[] {
    return [...imagem.camadas].reverse();
  }

  tamanhoImagem(imagem: Imagem): string {
    return tamanho(imagem.camadas.reduce((t, c) => t + c.tamanhoMB, 0));
  }
}
