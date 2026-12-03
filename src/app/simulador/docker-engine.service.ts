import { Injectable, computed, signal } from '@angular/core';
import { ProjetoCompose, lerCompose, ordemDeSubida } from './compose';
import { HOME, criarHost } from './host';
import {
  GERAM_CAMADA,
  Instrucao,
  comandoDe,
  lerCopy,
  lerDockerfile,
  lerEnv,
} from './leitor-dockerfile';
import {
  Camada,
  ConfigImagem,
  Container,
  ErroDocker,
  EventoDocker,
  Imagem,
  LinhaSaida,
  OperacaoKernel,
  PassoKernel,
  erro,
  info,
  saida,
} from './modelos';
import { REGISTRY } from './registry';
import { citar, executar, novoContexto } from './shell';
import {
  hashCurto,
  hexAleatorio,
  idCurto,
  nomeAleatorio,
  tamanho,
} from './utils';
import { Diff, SistemaArquivos, nomeBase, resolver, tamanhoDiff } from './vfs';

export interface OpcoesRun {
  imagem: string;
  nome?: string;
  portas?: string[];
  /** Comando que substitui o CMD da imagem (o que vem depois da imagem no docker run). */
  comando?: string;
  env?: Record<string, string>;
  projeto?: string;
  servico?: string;
}

/** Arquivo copiado do contexto do build para a imagem. */
interface FonteCopy {
  caminho: string;
  /** Caminho relativo usado quando a origem é uma pasta. */
  relativo: string;
  /** undefined = é uma pasta. */
  conteudo?: string;
  dePasta: boolean;
}

function separarRef(ref: string): { repositorio: string; tag: string } {
  const [repositorio, tag = 'latest'] = ref.split(':');
  return { repositorio, tag };
}

@Injectable({ providedIn: 'root' })
export class DockerEngineService {
  private readonly _imagens: Imagem[] = [];
  private readonly _containers: Container[] = [];
  private proximoPidHost = 3100;
  private proximoIp = 2;
  /** Cache do build: chave (camada anterior + instrução + arquivos copiados) -> camada pronta. */
  private readonly cacheBuild = new Map<string, Camada>();
  private readonly revisao = signal(0);

  /** Sistema de arquivos da máquina host (onde ficam Dockerfile, index.html...). */
  readonly host = criarHost();

  readonly imagens = computed(() => (this.revisao(), [...this._imagens]));
  readonly containers = computed(() => (this.revisao(), [...this._containers]));

  /** Arquivos da pasta do usuário, para o painel. */
  readonly arquivosHost = computed(() => {
    this.revisao();
    return this.host
      .listar(HOME)
      .map((nome) => `${HOME}/${nome}`)
      .filter((caminho) => !this.host.ehPasta(caminho));
  });

  /** Caminho do arquivo aberto no editor (null = editor fechado). */
  readonly editando = signal<string | null>(null);

  private readonly _ultimaOperacao = signal<OperacaoKernel | undefined>(
    undefined,
  );
  private readonly _eventos = signal<EventoDocker[]>([]);
  readonly ultimaOperacao = this._ultimaOperacao.asReadonly();
  readonly eventos = this._eventos.asReadonly();

  readonly discoImagens = computed(() => {
    const camadas = new Map(
      this.imagens().flatMap((i) =>
        i.camadas.map((c) => [c.digest, c.tamanhoMB] as const),
      ),
    );
    const usadoMB = [...camadas.values()].reduce((t, mb) => t + mb, 0);
    const semCompartilharMB = this.imagens().reduce(
      (t, i) => t + i.camadas.reduce((s, c) => s + c.tamanhoMB, 0),
      0,
    );
    return { usadoMB, semCompartilharMB, camadasUnicas: camadas.size };
  });

  registrarOperacao(comando: string, passos: PassoKernel[] = []): void {
    this._ultimaOperacao.set({ comando, passos });
  }

  /** Avisa a interface que algo mudou. */
  notificar(): void {
    this.revisao.update((v) => v + 1);
  }

  private registrarEvento(
    tipo: EventoDocker['tipo'],
    acao: string,
    alvo: string,
  ): void {
    this._eventos.update((l) => [...l, { hora: new Date(), tipo, acao, alvo }]);
  }

  // =========================================================================
  // Host
  // =========================================================================

  /** Roda um comando de shell na máquina host (ls, cat, echo > arquivo...). */
  executarNoHost(
    linha: string,
    cwd: string,
  ): { linhas: LinhaSaida[]; cwd: string } {
    const ctx = novoContexto(this.host, {
      cwd,
      env: { HOME, USER: 'user' },
      usuario: 'user',
      hostname: 'host',
    });
    executar(linha, ctx);
    this.notificar();
    return { linhas: ctx.saida.map(saida), cwd: ctx.cwd };
  }

  // =========================================================================
  // Imagens
  // =========================================================================

  buscarImagem(ref: string): Imagem | undefined {
    const { repositorio, tag } = separarRef(ref);
    return this._imagens.find(
      (i) =>
        (i.repositorio === repositorio && i.tag === tag) ||
        i.id.startsWith(ref),
    );
  }

  pull(ref: string): LinhaSaida[] {
    const { repositorio, tag } = separarRef(ref);
    const remota = REGISTRY.find(
      (i) => i.repositorio === repositorio && i.tag === tag,
    );
    if (!remota) {
      throw new ErroDocker(
        `imagem "${ref}" não existe no registry do simulador (disponíveis: ${REGISTRY.map((i) => i.repositorio).join(', ')})`,
      );
    }

    const linhas = [`${tag}: Pulling from library/${repositorio}`];
    const manifesto = {
      categoria: 'registry',
      resumo: 'Busca o manifesto',
      chamada: `GET /v2/library/${repositorio}/manifests/${tag}`,
      explicacao: 'Busca o manifesto: a lista de camadas que formam a imagem.',
    };
    this.registrarEvento('image', 'pull', `${repositorio}:${tag}`);

    if (this._imagens.includes(remota)) {
      linhas.push(`Status: Image is up to date for ${repositorio}:${tag}`);
      this._ultimaOperacao.set({
        comando: `docker pull ${ref}`,
        passos: [
          manifesto,
          {
            categoria: 'sistema de arquivos',
            resumo: 'Nada a baixar',
            chamada: 'nada a gravar',
            explicacao:
              'Todas as camadas já estão no disco: a imagem está atualizada.',
          },
        ],
      });
      return linhas.map(saida);
    }

    // Camadas com o mesmo digest já estão no disco: não baixa de novo
    const existentes = new Set(
      this._imagens.flatMap((i) => i.camadas.map((c) => c.digest)),
    );
    const reaproveitadas = remota.camadas.filter((c) =>
      existentes.has(c.digest),
    );
    const novas = remota.camadas.filter((c) => !existentes.has(c.digest));
    for (const camada of remota.camadas) {
      linhas.push(
        `${camada.digest}: ${existentes.has(camada.digest) ? 'Already exists' : 'Pull complete'}`,
      );
    }
    linhas.push(`Status: Downloaded newer image for ${repositorio}:${tag}`);

    const passos: PassoKernel[] = [manifesto];
    if (reaproveitadas.length) {
      passos.push({
        categoria: 'reaproveitamento',
        resumo: `${reaproveitadas.length} ${reaproveitadas.length === 1 ? 'camada reaproveitada' : 'camadas reaproveitadas'}`,
        chamada: `stat overlay2/${reaproveitadas.map((c) => c.digest).join(', ')}`,
        explicacao:
          'Essas camadas já estavam no disco (mesmo digest) e não precisaram ser baixadas.',
      });
    }
    passos.push(
      {
        categoria: 'sistema de arquivos',
        resumo: `Extrai ${novas.length} ${novas.length === 1 ? 'camada' : 'camadas'}`,
        chamada: 'mkdir + tar -x em overlay2/<camada>/diff',
        explicacao: `Baixa e descompacta ${novas.length} ${novas.length === 1 ? 'camada nova' : 'camadas novas'} (${tamanho(novas.reduce((t, c) => t + c.tamanhoMB, 0))}).`,
      },
      {
        categoria: 'registro',
        resumo: `Registra ${repositorio}:${tag}`,
        chamada: 'write repositories.json',
        explicacao: `Registra ${repositorio}:${tag} (${remota.id}) na lista local de imagens.`,
      },
    );
    this._ultimaOperacao.set({ comando: `docker pull ${ref}`, passos });
    this._imagens.push(remota);
    this.notificar();
    return linhas.map(saida);
  }

  /**
   * docker build: lê o Dockerfile do host e executa instrução por instrução.
   * RUN roda no mini-shell, COPY copia arquivos do contexto, e cada uma vira uma camada.
   */
  build(
    arquivo: string,
    contexto: string,
    ref?: string,
    comandoCli?: string,
  ): LinhaSaida[] {
    if (!this.host.ehPasta(contexto))
      throw new ErroDocker(
        `unable to prepare context: path "${contexto}" not found`,
      );
    const texto = this.host.ler(arquivo);
    if (texto === undefined)
      throw new ErroDocker(
        `failed to read dockerfile: open ${arquivo}: no such file or directory`,
      );

    const instrucoes = lerDockerfile(texto, nomeBase(arquivo));
    const [from, ...resto] = instrucoes;
    const { repositorio, tag } = ref
      ? separarRef(ref)
      : { repositorio: '<none>', tag: '<none>' };
    const total = instrucoes.length;
    const comando =
      comandoCli ??
      `docker build -f ${arquivo}${ref ? ` -t ${ref}` : ''} ${contexto}`;

    // O contexto é a pasta enviada ao daemon: só os arquivos dela podem ser copiados
    const bytesContexto = this.host
      .arvore(contexto)
      .reduce((t, c) => t + (this.host.ler(c)?.length ?? 0), 0);
    const linhas: LinhaSaida[] = [
      saida(
        `Sending build context to Docker daemon  ${tamanho(bytesContexto / 1_000_000)}`,
      ),
      saida(`Step 1/${total} : FROM ${from.args}`),
    ];

    let base = this.buscarImagem(from.args);
    const baixouBase = !base;
    if (!base) {
      linhas.push(...this.pull(from.args));
      base = this.buscarImagem(from.args)!;
    }
    linhas.push(saida(` ---> ${base.id}`));

    // A imagem nova começa com as camadas e a configuração da base
    const camadas = [...base.camadas];
    const config: ConfigImagem = {
      ...base.config,
      env: { ...base.config.env },
      portas: [...base.config.portas],
    };
    const novas: Camada[] = [];
    let emCache = 0;
    let anterior = base.id;

    try {
      resto.forEach((ins, i) => {
        linhas.push(saida(`Step ${i + 2}/${total} : ${ins.texto}`));

        // CMD, ENV, EXPOSE...: só mudam a configuração, não geram camada
        if (!GERAM_CAMADA.includes(ins.nome)) {
          this.aplicarMetadado(ins, config);
          anterior = hashCurto(`${anterior}|${ins.texto}`);
          linhas.push(saida(` ---> ${anterior}`));
          return;
        }

        // A chave do cache inclui o conteúdo copiado: mudou o arquivo, invalida o cache
        const fontes =
          ins.nome === 'COPY' || ins.nome === 'ADD'
            ? this.lerFontes(ins, contexto)
            : [];
        const chave = hashCurto(
          `${anterior}|${ins.texto}|${fontes.map((f) => `${f.caminho}=${f.conteudo ?? '/'}`).join('|')}`,
        );
        if (ins.nome === 'WORKDIR')
          config.workdir = resolver(ins.args, config.workdir);

        let camada = this.cacheBuild.get(chave);
        if (camada) {
          emCache++;
          linhas.push(saida(' ---> Using cache'));
        } else {
          // Contêiner temporário: as camadas até aqui (só leitura) + uma camada nova gravável
          const temporario = hexAleatorio(12);
          linhas.push(saida(` ---> Running in ${temporario}`));
          const diff: Diff = new Map();
          const fs = new SistemaArquivos([
            ...camadas.map((c) => c.arquivos),
            diff,
          ]);
          let pacotesMB = 0;

          if (ins.nome === 'RUN') {
            const ctx = novoContexto(fs, {
              cwd: config.workdir,
              env: config.env,
              usuario: config.usuario,
              hostname: temporario,
            });
            const codigo = executar(ins.args, ctx);
            linhas.push(...ctx.saida.map(saida));
            if (codigo !== 0) {
              throw new ErroDocker(
                `The command '/bin/sh -c ${ins.args}' returned a non-zero code: ${codigo}`,
              );
            }
            pacotesMB = ctx.pacotesMB;
          } else if (ins.nome === 'WORKDIR') {
            fs.criarPasta(config.workdir);
          } else {
            this.copiar(ins, fontes, fs, config.workdir);
          }

          linhas.push(saida(`Removing intermediate container ${temporario}`));
          // O que foi gravado na camada nova vira a camada da imagem
          camada = {
            digest: chave,
            tamanhoMB: tamanhoDiff(diff) + pacotesMB,
            instrucao: ins.texto,
            arquivos: diff,
          };
          this.cacheBuild.set(chave, camada);
          novas.push(camada);
        }
        camadas.push(camada);
        anterior = chave;
        linhas.push(saida(` ---> ${chave}`));
      });
    } catch (e) {
      if (!(e instanceof ErroDocker)) throw e;
      linhas.push(erro(e.message));
      this._ultimaOperacao.set({
        comando,
        passos: [
          {
            categoria: 'erro',
            resumo: 'Build interrompido',
            chamada: e.message,
            explicacao:
              'Uma instrução falhou e a imagem não foi criada. As camadas que deram certo antes ficam no cache.',
          },
        ],
      });
      this.notificar();
      return linhas;
    }

    // Cria a imagem (o ID depende das camadas e da configuração)
    const id = hashCurto(`imagem|${anterior}|${JSON.stringify(config)}`);
    const imagem: Imagem = {
      repositorio,
      tag,
      id,
      criadaEm: new Date().toISOString(),
      camadas,
      config,
    };
    const jaExiste = this._imagens.some(
      (i) => i.id === id && i.repositorio === repositorio && i.tag === tag,
    );
    if (!jaExiste) {
      for (let i = this._imagens.length - 1; i >= 0; i--) {
        const outra = this._imagens[i];
        const mesmaTag =
          !!ref && outra.repositorio === repositorio && outra.tag === tag;
        const mesmaSemTag = outra.id === id && outra.repositorio === '<none>';
        if (mesmaTag || mesmaSemTag) this._imagens.splice(i, 1);
      }
      this._imagens.push(imagem);
    }
    linhas.push(saida(`Successfully built ${id}`));
    if (ref) linhas.push(saida(`Successfully tagged ${repositorio}:${tag}`));

    const passos: PassoKernel[] = [
      {
        categoria: 'contexto',
        resumo: 'Envia a pasta ao daemon',
        chamada: `tar ${contexto} → dockerd`,
        explicacao:
          'Empacota a pasta e envia ao daemon: só esses arquivos podem ser usados nos COPY.',
      },
      {
        categoria: 'imagem base',
        resumo: `Parte do ${from.args}`,
        chamada: `FROM ${from.args} (${base.id})`,
        explicacao: baixouBase
          ? `Baixou o ${from.args} e usa as ${base.camadas.length} camadas dele como ponto de partida.`
          : `Reaproveita as ${base.camadas.length} camadas do ${from.args} que já estavam no disco.`,
      },
    ];
    if (emCache) {
      passos.push({
        categoria: 'cache',
        resumo: `${emCache} ${emCache === 1 ? 'passo' : 'passos'} em cache`,
        chamada: `${emCache}× Using cache`,
        explicacao:
          'Instrução e arquivos iguais ao último build: reaproveitou a camada já pronta.',
      });
    }
    if (novas.length) {
      passos.push({
        categoria: 'camadas novas',
        resumo: `${novas.length} ${novas.length === 1 ? 'camada nova' : 'camadas novas'}`,
        chamada: 'contêiner temporário + commit em overlay2',
        explicacao: `Cada RUN/COPY roda num contêiner temporário e o que ele grava vira uma camada (${tamanho(novas.reduce((t, c) => t + c.tamanhoMB, 0))}).`,
      });
    }
    const metadados = resto
      .filter((i) => !GERAM_CAMADA.includes(i.nome))
      .map((i) => i.nome);
    if (metadados.length) {
      passos.push({
        categoria: 'metadados',
        resumo: 'Não gera camada',
        chamada: metadados.join(', '),
        explicacao:
          'Só mudam a configuração da imagem: não geram camada nem ocupam disco.',
      });
    }
    passos.push({
      categoria: 'registro',
      resumo: ref ? `Tag ${repositorio}:${tag}` : 'Imagem sem tag',
      chamada: 'write repositories.json',
      explicacao: ref
        ? `Marca a imagem ${id} com a tag ${repositorio}:${tag}.`
        : `A imagem ${id} fica sem tag e aparece como <none>.`,
    });
    this._ultimaOperacao.set({ comando, passos });
    this.registrarEvento('image', 'build', ref ? `${repositorio}:${tag}` : id);
    this.notificar();
    return linhas;
  }

  /** ENV, CMD, ENTRYPOINT, EXPOSE e USER: mudam só a configuração da imagem. */
  private aplicarMetadado(ins: Instrucao, config: ConfigImagem): void {
    switch (ins.nome) {
      case 'ENV':
        for (const [chave, valor] of lerEnv(ins.args))
          config.env[chave] = valor;
        break;
      case 'CMD':
        config.cmd = comandoDe(ins.args);
        break;
      case 'ENTRYPOINT':
        config.entrypoint = comandoDe(ins.args);
        break;
      case 'EXPOSE':
        config.portas = [
          ...new Set([...config.portas, ...ins.args.split(' ')]),
        ];
        break;
      case 'USER':
        config.usuario = ins.args;
        break;
    }
  }

  /** Lê do host os arquivos de origem do COPY. Só vale o que está dentro do contexto. */
  private lerFontes(ins: Instrucao, contexto: string): FonteCopy[] {
    const { origens } = lerCopy(ins.args);
    return origens.flatMap((origem): FonteCopy[] => {
      const caminho = resolver(origem, contexto);
      const dentroDoContexto =
        contexto === '/' ||
        caminho === contexto ||
        caminho.startsWith(`${contexto}/`);
      if (!dentroDoContexto)
        throw new ErroDocker(
          `COPY failed: forbidden path outside the build context: ${origem}`,
        );
      if (!this.host.existe(caminho)) {
        throw new ErroDocker(
          `COPY failed: file not found in build context: stat ${origem}: file does not exist`,
        );
      }
      if (!this.host.ehPasta(caminho)) {
        return [
          {
            caminho,
            relativo: nomeBase(caminho),
            conteudo: this.host.ler(caminho),
            dePasta: false,
          },
        ];
      }
      // Origem é uma pasta: copia o conteúdo dela (não a pasta em si), como o Docker faz
      return this.host.arvore(caminho).map((c) => ({
        caminho: c,
        relativo: c.slice(caminho.length + 1),
        conteudo: this.host.ler(c),
        dePasta: true,
      }));
    });
  }

  /** Grava os arquivos do COPY na camada nova. */
  private copiar(
    ins: Instrucao,
    fontes: FonteCopy[],
    fs: SistemaArquivos,
    workdir: string,
  ): void {
    const { destino } = lerCopy(ins.args);
    const alvo = resolver(destino, workdir);
    // Destino terminando em "/" ou que já é pasta: o arquivo vai para dentro dela
    const comoPasta =
      destino.endsWith('/') || fontes.length > 1 || fs.ehPasta(alvo);
    for (const f of fontes) {
      const final = f.dePasta || comoPasta ? resolver(f.relativo, alvo) : alvo;
      if (f.conteudo === undefined) fs.criarPasta(final);
      else fs.escrever(final, f.conteudo);
    }
  }

  /** docker rmi: só apaga do disco as camadas que nenhuma outra imagem usa. */
  removerImagem(ref: string, forcar: boolean): LinhaSaida[] {
    const imagem = this.buscarImagem(ref);
    if (!imagem) throw new ErroDocker(`No such image: ${ref}`);
    // Nem com -f o Docker apaga a imagem de um contêiner que está rodando
    const rodando = this._containers.find(
      (c) => c.imagem === imagem && c.estado === 'running',
    );
    if (rodando) {
      throw new ErroDocker(
        `conflict: unable to delete ${imagem.id} (cannot be forced) - image is being used by running container ${idCurto(rodando.id)}. Pare o contêiner (docker stop/kill) ou apague-o (docker rm -f) antes.`,
      );
    }
    const usando = this._containers.find((c) => c.imagem === imagem);
    if (usando && !forcar) {
      throw new ErroDocker(
        `conflict: unable to remove repository reference "${ref}" (must force) - container ${idCurto(usando.id)} is using its referenced image ${imagem.id}`,
      );
    }

    this._imagens.splice(this._imagens.indexOf(imagem), 1);
    const emUso = new Set(
      this._imagens.flatMap((i) => i.camadas.map((c) => c.digest)),
    );
    const apagadas = imagem.camadas.filter((c) => !emUso.has(c.digest));
    // Camada apagada do disco também sai do cache do build
    for (const [chave, camada] of this.cacheBuild) {
      if (apagadas.includes(camada)) this.cacheBuild.delete(chave);
    }

    this._ultimaOperacao.set({
      comando: `docker rmi ${ref}`,
      passos: [
        {
          categoria: 'registro',
          resumo: `Remove a tag ${imagem.repositorio}:${imagem.tag}`,
          chamada: 'write repositories.json',
          explicacao: 'A imagem sai da lista local.',
        },
        {
          categoria: 'sistema de arquivos',
          resumo: `Apaga ${apagadas.length} de ${imagem.camadas.length} camadas`,
          chamada: 'rm -rf overlay2/<camada>',
          explicacao:
            apagadas.length === imagem.camadas.length
              ? 'Nenhuma outra imagem usava essas camadas: todas foram apagadas do disco.'
              : `${imagem.camadas.length - apagadas.length} camada(s) continuam no disco porque outra imagem ainda usa.`,
        },
      ],
    });
    this.registrarEvento(
      'image',
      'delete',
      `${imagem.repositorio}:${imagem.tag}`,
    );
    this.notificar();
    return [
      saida(`Untagged: ${imagem.repositorio}:${imagem.tag}`),
      ...[...apagadas]
        .reverse()
        .map((c) => saida(`Deleted: sha256:${c.digest}`)),
    ];
  }

  // =========================================================================
  // Contêineres
  // =========================================================================

  buscarContainer(ref: string): Container {
    const c =
      this._containers.find((x) => x.nome === ref) ??
      this._containers.find((x) => x.id.startsWith(ref));
    if (!c) throw new ErroDocker(`No such container: ${ref}`);
    return c;
  }

  /** Visão do contêiner: camadas da imagem (só leitura) + a camada gravável dele por cima. */
  private fsDoContainer(c: Container): SistemaArquivos {
    return new SistemaArquivos([
      ...c.imagem.camadas.map((camada) => camada.arquivos),
      c.camadaRW,
    ]);
  }

  tamanhoRW(c: Container): number {
    return tamanhoDiff(c.camadaRW);
  }

  run(
    op: OpcoesRun,
    comandoCli?: string,
  ): { container: Container; linhas: LinhaSaida[] } {
    const linhas: LinhaSaida[] = [];
    let imagem = this.buscarImagem(op.imagem);
    if (!imagem) {
      linhas.push(
        saida(`Unable to find image '${op.imagem}' locally`),
        ...this.pull(op.imagem),
      );
      imagem = this.buscarImagem(op.imagem)!;
    }

    if (op.nome && this._containers.some((c) => c.nome === op.nome)) {
      throw new ErroDocker(
        `Conflict. The container name "/${op.nome}" is already in use.`,
      );
    }
    let nome = op.nome;
    while (!nome || this._containers.some((c) => c.nome === nome))
      nome = nomeAleatorio();

    // O comando do docker run substitui o CMD. O ENTRYPOINT, se houver, vem antes.
    const comando = [imagem.config.entrypoint, op.comando ?? imagem.config.cmd]
      .filter(Boolean)
      .join(' ');
    if (!comando) throw new ErroDocker('no command specified');

    const container: Container = {
      id: hexAleatorio(),
      nome,
      imagem,
      estado: 'created',
      criadoEm: new Date(),
      codigoSaida: 0,
      comando,
      env: { ...imagem.config.env, ...op.env },
      camadaRW: new Map(),
      processos: [],
      proximoPid: 1,
      portas: op.portas ?? [],
      logs: [],
      trataSigterm: false,
      projeto: op.projeto,
      servico: op.servico,
    };
    this._containers.push(container);
    this.registrarEvento('container', 'create', nome);
    this.notificar();
    linhas.push(...this.iniciar(container, comandoCli));
    return { container, linhas };
  }

  /** Inicia o contêiner: executa o comando dele de verdade no mini-shell. */
  iniciar(c: Container, comandoCli?: string): LinhaSaida[] {
    if (c.estado === 'running') return [];
    for (const porta of c.portas) {
      const host = porta.split(':')[0];
      const ocupada = this._containers.some(
        (o) =>
          o !== c &&
          o.estado === 'running' &&
          o.portas.some((p) => p.split(':')[0] === host),
      );
      if (ocupada) {
        throw new ErroDocker(
          `driver failed programming external connectivity on endpoint ${c.nome}: Bind for 0.0.0.0:${host} failed: port is already allocated`,
        );
      }
    }

    c.estado = 'running';
    c.iniciadoEm = new Date();
    c.finalizadoEm = undefined;
    c.codigoSaida = 0;
    c.ip = `172.17.0.${this.proximoIp++}`;
    c.proximoPid = 1;
    this.registrarEvento('container', 'start', c.nome);

    // Executa o comando principal (vai virar o PID 1)
    const ctx = novoContexto(this.fsDoContainer(c), {
      cwd: c.imagem.config.workdir,
      env: c.env,
      usuario: c.imagem.config.usuario,
      hostname: idCurto(c.id),
    });
    const codigo = executar(c.comando, ctx);
    c.logs.push(...ctx.saida);

    const linhas: LinhaSaida[] = [];
    if (ctx.continua) {
      // O programa ficou rodando: cria os processos (PID 1 + filhos)
      c.trataSigterm = ctx.trataSigterm;
      const filhos = ctx.filhos.filter((f) => f.comando !== c.comando);
      c.processos = [
        {
          usuario: c.imagem.config.usuario,
          comando: c.comando,
          memoriaMB: 1.2,
        },
        ...filhos,
      ].map((p) => ({
        ...p,
        pid: c.proximoPid++,
        pidHost: this.novoPidHost(),
      }));
    } else {
      // O comando terminou: o contêiner sai com o código dele
      this.finalizar(c, codigo);
      linhas.push(
        info(
          `O processo principal (${c.comando}) terminou com código ${codigo}: o contêiner saiu.` +
            (codigo ? ` Veja o motivo com: docker logs ${c.nome}` : ''),
        ),
      );
    }

    if (comandoCli)
      this._ultimaOperacao.set({
        comando: comandoCli,
        passos: this.passosInicio(c, codigo),
      });
    this.notificar();
    return linhas;
  }

  /**
   * docker stop: manda SIGTERM. Se o programa não trata o sinal (ex.: sh como PID 1),
   * o Docker espera 10s e manda SIGKILL: o código de saída vira 137 (128 + 9).
   */
  parar(c: Container, comandoCli?: string): void {
    if (c.estado !== 'running') return;
    const passos = this.passosParada(c);
    if (c.trataSigterm) c.logs.push('signal 15 (SIGTERM) received, exiting');
    this.finalizar(c, c.trataSigterm ? 0 : 137);
    this.registrarEvento('container', 'stop', c.nome);
    if (comandoCli) this._ultimaOperacao.set({ comando: comandoCli, passos });
    this.notificar();
  }

  /** docker kill: manda SIGKILL direto, sem esperar. O contêiner sai com código 137. */
  matar(c: Container, comandoCli?: string): void {
    if (c.estado !== 'running')
      throw new ErroDocker(
        `cannot kill container: ${c.nome}: container ${idCurto(c.id)} is not running`,
      );
    const pid1 = c.processos.find((p) => p.pid === 1);
    this.finalizar(c, 137);
    this.registrarEvento('container', 'kill', c.nome);
    if (comandoCli)
      this._ultimaOperacao.set({
        comando: comandoCli,
        passos: [
          {
            categoria: 'sinal',
            resumo: 'Envia SIGKILL',
            chamada: `kill(${pid1?.pidHost ?? '?'}, SIGKILL)`,
            explicacao:
              'Diferente do docker stop, não há SIGTERM nem espera: o kernel encerra o processo na hora e o contêiner sai com código 137 (128 + 9).',
          },
          {
            categoria: 'limpeza',
            resumo: 'Desfaz processos e rede',
            chamada: 'rmdir cgroup + remove veth',
            explicacao:
              'Os processos e a interface de rede somem; a camada gravável continua até o docker rm.',
          },
        ],
      });
    this.notificar();
  }

  reiniciar(c: Container, comandoCli: string): LinhaSaida[] {
    const passosParada = c.estado === 'running' ? this.passosParada(c) : [];
    this.parar(c);
    const linhas = this.iniciar(c);
    this.registrarEvento('container', 'restart', c.nome);
    this._ultimaOperacao.set({
      comando: comandoCli,
      passos: [...passosParada, ...this.passosInicio(c, c.codigoSaida)],
    });
    return linhas;
  }

  logs(c: Container): LinhaSaida[] {
    return c.logs.map(saida);
  }

  /** docker exec: roda um comando dentro do contêiner, vendo os arquivos e processos dele. */
  exec(c: Container, args: string[], comandoCli: string): LinhaSaida[] {
    if (c.estado !== 'running')
      throw new ErroDocker(`container ${idCurto(c.id)} is not running`);
    const antes = c.camadaRW.size;
    const ctx = novoContexto(this.fsDoContainer(c), {
      cwd: c.imagem.config.workdir,
      env: c.env,
      usuario: c.imagem.config.usuario,
      hostname: idCurto(c.id),
      processos: c.processos,
    });
    executar(citar(args), ctx);

    const passos: PassoKernel[] = [
      {
        categoria: 'isolamento',
        resumo: 'Entra nos namespaces',
        chamada: `setns(pid ${c.processos[0]?.pidHost ?? '?'})`,
        explicacao:
          'O comando nasce dentro dos namespaces do contêiner: vê os processos e arquivos dele, não os do host.',
      },
      {
        categoria: 'execução',
        resumo: `Roda ${args[0]}`,
        chamada: `execve("${args[0]}")`,
        explicacao: 'Roda ao lado do processo principal, sem pará-lo.',
      },
    ];
    if (c.camadaRW.size !== antes) {
      passos.push({
        categoria: 'copy-on-write',
        resumo: 'Gravou na camada rw',
        chamada: 'overlay2 upperdir',
        explicacao:
          'A mudança foi para a camada gravável do contêiner. As camadas da imagem não mudam, e a mudança some no docker rm.',
      });
    }
    this._ultimaOperacao.set({ comando: comandoCli, passos });
    this.notificar();
    return ctx.saida.map(saida);
  }

  remover(c: Container, forcar: boolean): void {
    if (c.estado === 'running' && !forcar) {
      throw new ErroDocker(
        `cannot remove container "/${c.nome}": container is running: stop the container before removing or force remove`,
      );
    }
    this._containers.splice(this._containers.indexOf(c), 1);
    this.registrarEvento('container', 'destroy', c.nome);
    this.notificar();
  }

  private passosInicio(c: Container, codigo: number): PassoKernel[] {
    const programa = c.comando.split(' ')[0];
    const rodando = c.estado === 'running';
    return [
      {
        categoria: 'sistema de arquivos',
        resumo: 'Monta as camadas',
        chamada: `mount -t overlay (${c.imagem.camadas.length} camadas ro + 1 rw)`,
        explicacao:
          'As camadas da imagem ficam só leitura. Por cima vai uma camada gravável só deste contêiner.',
      },
      {
        categoria: 'isolamento',
        resumo: 'Cria namespaces',
        chamada:
          'clone(CLONE_NEWPID | CLONE_NEWNET | CLONE_NEWNS | CLONE_NEWUTS)',
        explicacao:
          'O processo nasce em namespaces próprios: tem PID 1, hostname, rede e sistema de arquivos só dele.',
      },
      {
        categoria: 'recursos',
        resumo: 'Cria o cgroup',
        chamada: 'mkdir /sys/fs/cgroup/docker/<id>',
        explicacao:
          'Agrupa os processos do contêiner para o kernel contabilizar e limitar CPU e memória.',
      },
      {
        categoria: 'rede',
        resumo: c.portas.length
          ? `Porta ${c.portas.map((p) => p.split(':')[0]).join(', ')} aberta`
          : 'Bridge docker0',
        chamada: c.portas.length
          ? 'veth ↔ docker0 + iptables DNAT'
          : 'veth ↔ docker0',
        explicacao: c.portas.length
          ? `Liga o contêiner à bridge e redireciona ${c.portas.map((p) => `${p.split(':')[0]} do host → ${p.split(':')[1]}`).join(', ')} do contêiner.`
          : 'Liga o contêiner à bridge docker0 com um IP interno; nenhuma porta é exposta para fora.',
      },
      {
        categoria: 'execução',
        resumo: rodando
          ? `Roda ${nomeBase(programa)}`
          : `Saiu com código ${codigo}`,
        chamada: `execve("${programa}")`,
        explicacao: rodando
          ? 'O comando vira o PID 1 do contêiner. No host ele ganha outro PID.'
          : `O comando terminou (código ${codigo}) e, sem PID 1, o contêiner para.`,
      },
    ];
  }

  private passosParada(c: Container): PassoKernel[] {
    const pid1 = c.processos.find((p) => p.pid === 1);
    if (c.trataSigterm) {
      return [
        {
          categoria: 'sinal',
          resumo: 'Envia SIGTERM',
          chamada: `kill(${pid1?.pidHost ?? '?'}, SIGTERM)`,
          explicacao:
            'O programa trata o sinal e encerra sozinho: o contêiner sai com código 0.',
        },
        {
          categoria: 'limpeza',
          resumo: 'Desfaz processos e rede',
          chamada: 'rmdir cgroup + remove veth',
          explicacao:
            'Os processos e a interface de rede somem; a camada gravável continua até o docker rm.',
        },
      ];
    }
    return [
      {
        categoria: 'sinal',
        resumo: 'SIGTERM ignorado',
        chamada: `kill(${pid1?.pidHost ?? '?'}, SIGTERM)`,
        explicacao:
          'O PID 1 não trata SIGTERM (ex.: um script sh). O kernel não aplica a ação padrão ao PID 1, então nada acontece.',
      },
      {
        categoria: 'sinal',
        resumo: 'SIGKILL após 10s',
        chamada: `kill(${pid1?.pidHost ?? '?'}, SIGKILL)`,
        explicacao:
          'O Docker força o fim: o contêiner sai com código 137 (128 + 9, o número do SIGKILL).',
      },
    ];
  }

  private finalizar(c: Container, codigo: number): void {
    c.estado = 'exited';
    c.codigoSaida = codigo;
    c.finalizadoEm = new Date();
    c.processos = [];
    c.ip = undefined;
  }

  private novoPidHost(): number {
    this.proximoPidHost += 1 + Math.floor(Math.random() * 20);
    return this.proximoPidHost;
  }

  // =========================================================================
  // Compose
  // =========================================================================

  /** O nome do projeto é o nome da pasta (ex.: /home/user -> "user"). */
  nomeProjeto(pasta: string): string {
    return nomeBase(pasta) || 'raiz';
  }

  /** Lê o docker-compose.yml da pasta. */
  lerProjeto(pasta: string): ProjetoCompose {
    const texto = this.host.ler(resolver('docker-compose.yml', pasta));
    if (texto === undefined)
      throw new ErroDocker(
        'no configuration file provided: not found (crie um docker-compose.yml nesta pasta)',
      );
    return lerCompose(texto, this.nomeProjeto(pasta));
  }

  containersDoProjeto(nome: string): Container[] {
    return this._containers.filter((c) => c.projeto === nome);
  }

  composeUp(pasta: string, detach: boolean, construir: boolean): LinhaSaida[] {
    const projeto = this.lerProjeto(pasta);
    const ordem = ordemDeSubida(projeto);
    const linhas: string[] = [];
    const preparados: string[] = [];
    const largura = Math.max(
      ...ordem.map((sv) => `Container ${projeto.nome}-${sv.nome}-1`.length),
      `Network ${projeto.nome}_default`.length,
    );

    // 1) Prepara as imagens: build (se tiver build:) ou pull
    for (const servico of ordem) {
      if (servico.build) {
        const ref = `${projeto.nome}-${servico.nome}`;
        if (construir || !this.buscarImagem(ref)) {
          const contexto = resolver(servico.build.contexto, pasta);
          const saidaBuild = this.build(
            resolver(servico.build.dockerfile, contexto),
            contexto,
            ref,
          );
          if (saidaBuild.some((l) => l.tipo === 'erro')) {
            return [
              ...saidaBuild,
              erro(`compose: o build do serviço "${servico.nome}" falhou`),
            ];
          }
          linhas.push(` ✔ ${servico.nome.padEnd(largura)}  Built`);
          preparados.push(`${servico.nome} construída`);
        }
      } else if (servico.imagem && !this.buscarImagem(servico.imagem)) {
        this.pull(servico.imagem);
        linhas.push(` ✔ ${servico.nome.padEnd(largura)}  Pulled`);
        preparados.push(`${servico.nome} baixada`);
      }
    }

    // 2) Sobe os contêineres na ordem do depends_on
    const status: string[] = [];
    if (!this.containersDoProjeto(projeto.nome).length) {
      status.push(
        ` ✔ ${`Network ${projeto.nome}_default`.padEnd(largura)}  Created`,
      );
    }
    for (const servico of ordem) {
      const nome = `${projeto.nome}-${servico.nome}-1`;
      const imagem = servico.build
        ? `${projeto.nome}-${servico.nome}`
        : servico.imagem!;
      let existente = this._containers.find((c) => c.nome === nome);
      let situacao = 'Running';

      // Imagem mudou (ex.: --build depois de editar um arquivo): recria o contêiner
      if (existente && existente.imagem !== this.buscarImagem(imagem)) {
        this.parar(existente);
        this.remover(existente, true);
        existente = undefined;
        situacao = 'Recreated';
      }

      if (!existente) {
        this.run({
          imagem,
          nome,
          portas: servico.portas,
          comando: servico.comando,
          env: servico.ambiente,
          projeto: projeto.nome,
          servico: servico.nome,
        });
        if (situacao !== 'Recreated') situacao = 'Started';
      } else if (existente.estado !== 'running') {
        this.iniciar(existente);
        situacao = 'Started';
      }
      status.push(` ✔ ${`Container ${nome}`.padEnd(largura)}  ${situacao}`);
    }
    linhas.push(`[+] Running ${status.length}/${status.length}`, ...status);

    this._ultimaOperacao.set({
      comando: `docker compose up${detach ? ' -d' : ''}${construir ? ' --build' : ''}`,
      passos: [
        {
          categoria: 'arquivo',
          resumo: `${ordem.length} serviços`,
          chamada: 'lê docker-compose.yml',
          explicacao: `O arquivo descreve os serviços ${ordem.map((sv) => sv.nome).join(', ')}.`,
        },
        {
          categoria: 'rede',
          resumo: `Rede ${projeto.nome}_default`,
          chamada: 'docker network create',
          explicacao:
            'O compose cria uma rede só do projeto: os serviços se encontram pelo nome.',
        },
        {
          categoria: 'imagens',
          resumo: preparados.length
            ? `${preparados.length} preparada${preparados.length === 1 ? '' : 's'}`
            : 'Já estavam prontas',
          chamada: 'docker build / docker pull',
          explicacao: preparados.length
            ? `Antes de subir: ${preparados.join(', ')}.`
            : 'Todas as imagens já existiam.',
        },
        {
          categoria: 'contêineres',
          resumo: `Ordem: ${ordem.map((sv) => sv.nome).join(' → ')}`,
          chamada: 'docker run (um por serviço)',
          explicacao:
            'A ordem vem do depends_on (ordenação topológica): cada serviço sobe depois do que ele depende.',
        },
      ],
    });
    this.registrarEvento('container', 'compose up', projeto.nome);
    this.notificar();

    const saidaFinal = linhas.map(saida);
    if (!detach)
      saidaFinal.push(
        info(
          'Sem -d o terminal ficaria mostrando os logs dos serviços; aqui ele é liberado.',
        ),
      );
    return saidaFinal;
  }

  composeDown(pasta: string): LinhaSaida[] {
    const nomeProjeto = this.nomeProjeto(pasta);
    const doProjeto = this.containersDoProjeto(nomeProjeto).reverse();
    if (!doProjeto.length) return [];
    const largura = Math.max(
      ...doProjeto.map((c) => `Container ${c.nome}`.length),
      `Network ${nomeProjeto}_default`.length,
    );
    const linhas = [
      `[+] Running ${doProjeto.length + 1}/${doProjeto.length + 1}`,
    ];
    for (const c of doProjeto) {
      this.parar(c);
      this.remover(c, true);
      linhas.push(` ✔ ${`Container ${c.nome}`.padEnd(largura)}  Removed`);
    }
    linhas.push(
      ` ✔ ${`Network ${nomeProjeto}_default`.padEnd(largura)}  Removed`,
    );
    this._ultimaOperacao.set({
      comando: 'docker compose down',
      passos: [
        {
          categoria: 'parada',
          resumo: `${doProjeto.length} parados`,
          chamada: 'SIGTERM em cada serviço',
          explicacao: 'Para os serviços na ordem inversa da subida.',
        },
        {
          categoria: 'remoção',
          resumo: 'Contêineres e rede apagados',
          chamada: 'docker rm + docker network rm',
          explicacao:
            'Os contêineres (e as camadas graváveis deles) e a rede são apagados. As imagens continuam no disco.',
        },
      ],
    });
    this.notificar();
    return linhas.map(saida);
  }
}
