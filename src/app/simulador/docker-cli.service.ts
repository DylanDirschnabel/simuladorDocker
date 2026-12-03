import { Injectable, inject, signal } from '@angular/core';
import { descreverComando } from './descricoes';
import { DockerEngineService } from './docker-engine.service';
import { HOME } from './host';
import {
  Container,
  ErroDocker,
  LinhaSaida,
  erro,
  info,
  saida,
} from './modelos';
import { citar, tokenizar } from './shell';
import { duracaoHumana, idCurto, tabela, tamanho, tempoAtras } from './utils';
import { pai, resolver } from './vfs';

/**
 * Terminal do simulador: recebe a linha digitada e decide quem executa.
 *  - docker ... / docker compose ...  -> engine do Docker
 *  - nano ARQUIVO                     -> abre o editor do painel
 *  - qualquer outra coisa             -> shell da máquina host (ls, cat, echo > arquivo...)
 */

export interface ResultadoCli {
  linhas: LinhaSaida[];
  limpar?: boolean;
}

interface Flags {
  /** Último valor de cada flag (ou true, para flags sem valor). */
  valores: Map<string, string | true>;
  /** Todos os valores das flags que podem se repetir (ex.: -p, -e). */
  listas: Map<string, string[]>;
  posicionais: string[];
}

/**
 * Separa flags de argumentos.
 * pararNoPosicional: depois do primeiro argumento, o resto não é flag
 * (em "docker run ubuntu ls -la", o "-la" é do ls, não do docker).
 */
function lerFlags(
  args: string[],
  booleanas: string[],
  comValor: string[] = [],
  pararNoPosicional = false,
): Flags {
  const valores = new Map<string, string | true>();
  const listas = new Map<string, string[]>();
  const posicionais: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-') || (pararNoPosicional && posicionais.length)) {
      posicionais.push(a);
      continue;
    }
    const [nome, valorIgual] = a.split(/=(.*)/);
    if (comValor.includes(nome)) {
      const valor = valorIgual ?? args[++i];
      if (valor === undefined)
        throw new ErroDocker(`a flag ${nome} precisa de um valor`);
      valores.set(nome, valor);
      listas.set(nome, [...(listas.get(nome) ?? []), valor]);
    } else if (booleanas.includes(nome)) {
      valores.set(nome, true);
    } else if (
      /^-[a-z]{2,}$/.test(a) &&
      [...a.slice(1)].every((ch) => booleanas.includes(`-${ch}`))
    ) {
      // Flags juntas: -it = -i -t
      [...a.slice(1)].forEach((ch) => valores.set(`-${ch}`, true));
    } else {
      throw new ErroDocker(`unknown flag: ${a}`);
    }
  }
  return { valores, listas, posicionais };
}

/** Valor da primeira flag encontrada entre os nomes (ex.: -t ou --tag). */
function valor(f: Flags, ...nomes: string[]): string | undefined {
  for (const n of nomes) {
    const v = f.valores.get(n);
    if (typeof v === 'string') return v;
  }
  return undefined;
}

const tem = (f: Flags, ...nomes: string[]) =>
  nomes.some((n) => f.valores.has(n));
const lista = (f: Flags, ...nomes: string[]) =>
  nomes.flatMap((n) => f.listas.get(n) ?? []);

@Injectable({ providedIn: 'root' })
export class DockerCliService {
  private readonly engine = inject(DockerEngineService);
  private linhaAtual = '';
  /** Pasta atual do terminal (muda com cd). */
  private cwd = HOME;

  private readonly _prompt = signal(this.montarPrompt());
  readonly prompt = this._prompt.asReadonly();

  /** user@host:~$  ou  user@host:/tmp$ */
  private montarPrompt(): string {
    const pasta =
      this.cwd === HOME
        ? '~'
        : this.cwd.startsWith(`${HOME}/`)
          ? `~${this.cwd.slice(HOME.length)}`
          : this.cwd;
    return `user@host:${pasta}$`;
  }

  executar(linha: string): ResultadoCli {
    this.linhaAtual = linha.trim().replace(/\s+/g, ' ');
    try {
      // Quebra a linha respeitando aspas: docker run ubuntu sh -c "echo oi"
      const [comando, ...args] = tokenizar(this.linhaAtual).map((t) => t.valor);
      switch (comando) {
        case 'clear':
          return { linhas: [], limpar: true };
        case 'help':
          return { linhas: this.ajuda() };
        case 'docker':
          return { linhas: this.registrando(() => this.docker(args)) };
        case 'docker-compose':
          return { linhas: this.registrando(() => this.compose(args)) };
        case 'nano':
        case 'editar':
          return { linhas: this.abrirEditor(args) };
        default: {
          // Qualquer outro comando roda no shell do host
          const resultado = this.engine.executarNoHost(
            this.linhaAtual,
            this.cwd,
          );
          this.cwd = resultado.cwd;
          this._prompt.set(this.montarPrompt());
          return { linhas: resultado.linhas };
        }
      }
    } catch (e) {
      if (e instanceof ErroDocker) return { linhas: [erro(e.message)] };
      if (e instanceof Error) return { linhas: [erro(`sh: ${e.message}`)] };
      throw e;
    }
  }

  /** nano ARQUIVO: abre o arquivo no editor do painel (cria se não existir). */
  private abrirEditor(args: string[]): LinhaSaida[] {
    if (!args[0]) return [erro('uso: nano ARQUIVO')];
    const caminho = resolver(args[0], this.cwd);
    if (this.engine.host.ehPasta(caminho))
      return [erro(`nano: ${args[0]} é uma pasta`)];
    if (!this.engine.host.ehPasta(pai(caminho)))
      return [erro(`nano: ${pai(caminho)}: No such file or directory`)];
    this.engine.editando.set(caminho);
    return [
      info(`Editando ${caminho} no painel. Clique em Salvar para gravar.`),
    ];
  }

  private docker([sub, ...args]: string[]): LinhaSaida[] {
    switch (sub) {
      case 'pull':
        return this.engine.pull(
          this.exigir(lerFlags(args, []).posicionais, 'docker pull IMAGEM')[0],
        );
      case 'images':
        return this.images();
      case 'build': {
        const f = lerFlags(args, [], ['-t', '--tag', '-f', '--file']);
        const [pasta] = this.exigir(
          f.posicionais,
          'docker build [-f ARQUIVO] -t NOME PASTA',
        );
        const contexto = resolver(pasta, this.cwd);
        const arquivoF = valor(f, '-f', '--file');
        // Sem -f, usa o "Dockerfile" de dentro da pasta do contexto
        const arquivo = arquivoF
          ? resolver(arquivoF, this.cwd)
          : resolver('Dockerfile', contexto);
        return this.engine.build(
          arquivo,
          contexto,
          valor(f, '-t', '--tag'),
          this.linhaAtual,
        );
      }
      case 'rmi': {
        const f = lerFlags(args, ['-f', '--force']);
        const forcar = tem(f, '-f', '--force');
        return this.exigir(f.posicionais, 'docker rmi [-f] IMAGEM').flatMap(
          (ref) => this.engine.removerImagem(ref, forcar),
        );
      }
      case 'run':
        return this.run(args);
      case 'ps':
        return this.ps(lerFlags(args, ['-a', '--all']));
      case 'start':
        return this.paraCada(
          lerFlags(args, []).posicionais,
          'docker start CONTAINER',
          (c) => this.engine.iniciar(c, this.linhaAtual),
        );
      case 'stop':
        return this.paraCada(
          lerFlags(args, []).posicionais,
          'docker stop CONTAINER',
          (c) => this.engine.parar(c, this.linhaAtual),
        );
      case 'kill':
        return this.paraCada(
          lerFlags(args, []).posicionais,
          'docker kill CONTAINER',
          (c) => this.engine.matar(c, this.linhaAtual),
        );
      case 'restart':
        return this.paraCada(
          lerFlags(args, []).posicionais,
          'docker restart CONTAINER',
          (c) => this.engine.reiniciar(c, this.linhaAtual),
        );
      case 'logs': {
        const f = lerFlags(args, ['-f', '--follow'], ['-n', '--tail']);
        const [ref] = this.exigir(
          f.posicionais,
          'docker logs [--tail N] CONTAINER',
        );
        const linhas = this.engine.logs(this.engine.buscarContainer(ref));
        const tail = valor(f, '-n', '--tail');
        return tail ? linhas.slice(-Number(tail) || linhas.length) : linhas;
      }
      case 'compose':
        return this.compose(args);
      case 'rm': {
        const f = lerFlags(args, ['-f', '--force']);
        const forcar = tem(f, '-f', '--force');
        return this.paraCada(f.posicionais, 'docker rm [-f] CONTAINER', (c) =>
          this.engine.remover(c, forcar),
        );
      }
      case 'exec': {
        const f = lerFlags(args, ['-i', '-t'], [], true);
        const [ref, ...comando] = this.exigir(
          f.posicionais,
          'docker exec CONTAINER COMANDO',
          2,
        );
        const linhas = this.engine.exec(
          this.engine.buscarContainer(ref),
          comando,
          this.linhaAtual,
        );
        if (['sh', 'bash'].includes(comando[0]) && comando.length === 1) {
          linhas.push(
            info(
              'O simulador não abre shell interativo. Passe o comando direto, ex.: docker exec CONTAINER ls /',
            ),
          );
        }
        return linhas;
      }
      case undefined:
        return this.ajuda();
      default:
        throw new ErroDocker(
          `docker: '${sub}' is not a docker command. Digite "help" para ver os comandos.`,
        );
    }
  }

  /** Garante que todo comando que deu certo apareça na aba do kernel, mesmo sem passos internos. */
  private registrando(executar: () => LinhaSaida[]): LinhaSaida[] {
    const antes = this.engine.ultimaOperacao();
    const linhas = executar();
    const mudou = this.engine.ultimaOperacao() !== antes;
    if (
      !mudou &&
      !linhas.some((l) => l.tipo === 'erro') &&
      descreverComando(this.linhaAtual)
    ) {
      this.engine.registrarOperacao(this.linhaAtual);
    }
    return linhas;
  }

  private exigir(posicionais: string[], uso: string, minimo = 1): string[] {
    if (posicionais.length < minimo) throw new ErroDocker(`uso: ${uso}`);
    return posicionais;
  }

  private paraCada(
    refs: string[],
    uso: string,
    acao: (c: Container) => unknown,
  ): LinhaSaida[] {
    return this.exigir(refs, uso).flatMap((ref) => {
      try {
        const extras = acao(this.engine.buscarContainer(ref));
        return [
          saida(ref),
          ...(Array.isArray(extras) ? (extras as LinhaSaida[]) : []),
        ];
      } catch (e) {
        if (e instanceof ErroDocker)
          return [erro(`Error response from daemon: ${e.message}`)];
        throw e;
      }
    });
  }

  /** O compose usa o docker-compose.yml da pasta atual do terminal. */
  private compose([sub, ...args]: string[]): LinhaSaida[] {
    switch (sub) {
      case 'up': {
        const f = lerFlags(args, ['-d', '--detach', '--build']);
        return this.engine.composeUp(
          this.cwd,
          tem(f, '-d', '--detach'),
          tem(f, '--build'),
        );
      }
      case 'down':
        return this.engine.composeDown(this.cwd);
      case 'ps':
        return this.composePs();
      case 'logs':
        return this.composeLogs();
      default:
        throw new ErroDocker(
          'uso: docker compose up [-d] [--build] | down | ps | logs',
        );
    }
  }

  private composePs(): LinhaSaida[] {
    const containers = this.engine
      .containersDoProjeto(this.engine.nomeProjeto(this.cwd))
      .filter((c) => c.estado === 'running');
    return tabela(
      ['NAME', 'IMAGE', 'SERVICE', 'STATUS', 'PORTS'],
      containers.map((c) => [
        c.nome,
        c.imagem.repositorio,
        c.servico ?? '',
        this.status(c),
        this.portas(c),
      ]),
    ).map(saida);
  }

  private composeLogs(): LinhaSaida[] {
    const containers = this.engine.containersDoProjeto(
      this.engine.nomeProjeto(this.cwd),
    );
    const largura = Math.max(
      0,
      ...containers.map((c) => `${c.servico}-1`.length),
    );
    return containers.flatMap((c) =>
      this.engine
        .logs(c)
        .map((l) => saida(`${`${c.servico}-1`.padEnd(largura)}  | ${l.texto}`)),
    );
  }

  private images(): LinhaSaida[] {
    return tabela(
      ['REPOSITORY', 'TAG', 'IMAGE ID', 'CREATED', 'SIZE'],
      this.engine
        .imagens()
        .map((i) => [
          i.repositorio,
          i.tag,
          i.id,
          tempoAtras(i.criadaEm),
          tamanho(i.camadas.reduce((t, c) => t + c.tamanhoMB, 0)),
        ]),
    ).map(saida);
  }

  /** docker run [-d] [--name N] [-p H:C] [-e K=V] IMAGEM [COMANDO...] */
  private run(args: string[]): LinhaSaida[] {
    const f = lerFlags(
      args,
      ['-d', '--detach', '-i', '-t'],
      ['--name', '-p', '--publish', '-e', '--env'],
      true,
    );
    const [imagem, ...comando] = this.exigir(
      f.posicionais,
      'docker run [-d] [--name NOME] [-p 8080:80] [-e K=V] IMAGEM [COMANDO]',
    );

    const portas = lista(f, '-p', '--publish');
    for (const p of portas) {
      if (!/^\d+:\d+$/.test(p))
        throw new ErroDocker(
          `porta inválida: "${p}" (use HOST:CONTÊINER, ex.: -p 8080:80)`,
        );
    }
    const env: Record<string, string> = {};
    for (const item of lista(f, '-e', '--env')) {
      const [k, v = ''] = item.split(/=(.*)/);
      env[k] = v;
    }

    const { container, linhas } = this.engine.run(
      {
        imagem,
        nome: valor(f, '--name'),
        portas,
        env,
        // O que vem depois da imagem substitui o CMD
        comando: comando.length ? citar(comando) : undefined,
      },
      this.linhaAtual,
    );

    const destacado = tem(f, '-d', '--detach');
    // Sem -d, o terminal mostra a saída do contêiner
    if (!destacado) linhas.push(...container.logs.map(saida));
    linhas.push(saida(container.id));
    if (container.estado === 'running' && !destacado) {
      linhas.push(
        info(
          'Sem -d o terminal ficaria preso à saída do contêiner; aqui ele é liberado.',
        ),
      );
    }
    return linhas;
  }

  private ps(f: Flags): LinhaSaida[] {
    const todos = tem(f, '-a', '--all');
    const containers = this.engine
      .containers()
      .filter((c) => todos || c.estado === 'running')
      .reverse();
    return tabela(
      [
        'CONTAINER ID',
        'IMAGE',
        'COMMAND',
        'CREATED',
        'STATUS',
        'PORTS',
        'NAMES',
      ],
      containers.map((c) => [
        idCurto(c.id),
        c.imagem.repositorio,
        `"${c.comando.length > 20 ? `${c.comando.slice(0, 19)}…` : c.comando}"`,
        tempoAtras(c.criadoEm),
        this.status(c),
        this.portas(c),
        c.nome,
      ]),
    ).map(saida);
  }

  private status(c: Container): string {
    if (c.estado === 'created') return 'Created';
    if (c.estado === 'running')
      return `Up ${duracaoHumana(Date.now() - (c.iniciadoEm ?? c.criadoEm).getTime())}`;
    return `Exited (${c.codigoSaida}) ${tempoAtras(c.finalizadoEm!)}`;
  }

  private portas(c: Container): string {
    if (c.estado !== 'running') return '';
    return c.portas
      .map((p) => `0.0.0.0:${p.split(':')[0]}->${p.split(':')[1]}/tcp`)
      .join(', ');
  }

  private ajuda(): LinhaSaida[] {
    const comandos: [string, string][] = [
      ['ls | cd | cat | mkdir | rm | touch', 'comandos de arquivo no host'],
      [
        'echo TEXTO > ARQUIVO',
        'cria ou sobrescreve um arquivo (>> acrescenta)',
      ],
      ['nano ARQUIVO', 'abre o arquivo no editor do painel'],
      ['docker pull IMAGEM', 'baixa uma imagem (nginx, redis, ubuntu)'],
      ['docker images', 'lista as imagens'],
      [
        'docker build [-f ARQUIVO] -t NOME .',
        'constrói uma imagem a partir de um Dockerfile',
      ],
      ['docker rmi [-f] IMAGEM', 'remove uma imagem'],
      [
        'docker run [-d] [-p H:C] [-e K=V] IMAGEM [CMD]',
        'cria e inicia um contêiner',
      ],
      ['docker ps [-a]', 'lista os contêineres'],
      ['docker start | stop | restart CONTAINER', 'inicia, para ou reinicia'],
      ['docker kill CONTAINER', 'encerra o contêiner na hora (SIGKILL)'],
      ['docker logs CONTAINER', 'mostra a saída do contêiner'],
      ['docker exec CONTAINER COMANDO', 'roda um comando dentro do contêiner'],
      ['docker rm [-f] CONTAINER', 'remove o contêiner'],
      [
        'docker compose up [-d] [--build] | down | ps | logs',
        'sobe ou derruba os serviços do docker-compose.yml',
      ],
      ['clear', 'limpa o terminal'],
    ];
    const largura = Math.max(...comandos.map(([c]) => c.length));
    return comandos.map(([c, d]) => saida(`  ${c.padEnd(largura)}   ${d}`));
  }
}
