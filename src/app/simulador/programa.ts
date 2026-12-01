import type { ContextoShell } from './shell';

/**
 * Programas simulados: o que acontece quando um binário (nginx, apt-get...) é executado.
 * Um programa só roda se o arquivo dele existir no sistema de arquivos (ver shell.ts).
 */

export type Programa = (args: string[], ctx: ContextoShell) => number;

/** Pacotes que o apt-get sabe instalar: quanto ocupam e quais binários criam. */
const PACOTES: Record<string, { mb: number; binarios: string[] }> = {
  curl: { mb: 4.2, binarios: ['/usr/bin/curl'] },
  wget: { mb: 3.1, binarios: ['/usr/bin/wget'] },
  python3: { mb: 28.6, binarios: ['/usr/bin/python3'] },
  git: { mb: 18.3, binarios: ['/usr/bin/git'] },
  vim: { mb: 9.1, binarios: ['/usr/bin/vim'] },
  nano: { mb: 0.9, binarios: ['/usr/bin/nano'] },
  'iputils-ping': { mb: 0.3, binarios: ['/usr/bin/ping'] },
};

/** Arquivo onde o apt-get update guarda a lista de pacotes disponíveis. */
const LISTA_APT = '/var/lib/apt/lists/pacotes';

/**
 * apt-get / apt
 * - update: baixa a lista de pacotes (sem ela, o install falha, como no Debian de verdade)
 * - install -y PACOTE: cria os binários do pacote na camada atual
 */
function aptGet(args: string[], ctx: ContextoShell): number {
  const [acao, ...pacotes] = args.filter((a) => !a.startsWith('-'));

  if (acao === 'update') {
    ctx.stdout.push(
      'Get:1 http://deb.debian.org/debian bookworm InRelease',
      'Reading package lists... Done',
    );
    ctx.fs.escrever(LISTA_APT, Object.keys(PACOTES).join('\n'));
    return 0;
  }

  if (acao === 'install') {
    for (const pacote of pacotes) {
      // Sem "apt-get update" antes, a lista está vazia e nenhum pacote é encontrado
      if (
        !ctx.fs.ler(LISTA_APT)?.split('\n').includes(pacote) ||
        !PACOTES[pacote]
      ) {
        ctx.saida.push(`E: Unable to locate package ${pacote}`);
        return 100;
      }
    }
    // Sem -y o apt pergunta "Do you want to continue?" e, sem terminal, aborta
    if (!args.includes('-y')) {
      ctx.stdout.push('Do you want to continue? [Y/n] Abort.');
      return 1;
    }
    for (const pacote of pacotes) {
      const { mb, binarios } = PACOTES[pacote];
      for (const binario of binarios)
        ctx.fs.escrever(binario, `# binário simulado do pacote ${pacote}\n`);
      ctx.pacotesMB += mb;
      ctx.stdout.push(`Setting up ${pacote} ...`);
    }
    return 0;
  }

  ctx.saida.push(`E: Invalid operation ${acao ?? ''}`);
  return 100;
}

/**
 * nginx: lê a configuração, descobre a porta e a pasta do site e fica rodando.
 * Falha se o arquivo de configuração não existir ou não tiver "listen".
 */
function nginx(args: string[], ctx: ContextoShell): number {
  if (args.includes('-v')) {
    ctx.saida.push('nginx version: nginx/1.27.2');
    return 0;
  }

  const conf = '/etc/nginx/conf.d/default.conf';
  const texto = ctx.fs.ler(conf);
  if (texto === undefined) {
    ctx.saida.push(
      `nginx: [emerg] open() "${conf}" failed (2: No such file or directory)`,
    );
    return 1;
  }
  const porta = /listen\s+(\d+)/.exec(texto)?.[1];
  if (!porta) {
    ctx.saida.push(`nginx: [emerg] no "listen" directive in ${conf}`);
    return 1;
  }
  const raiz = /root\s+([^;\s]+)/.exec(texto)?.[1] ?? '/usr/share/nginx/html';

  // nginx -t: só testa a configuração e sai
  if (args.includes('-t')) {
    ctx.saida.push(`nginx: configuration file ${conf} test is successful`);
    return 0;
  }

  ctx.stdout.push(
    '[notice] 1#1: nginx/1.27.2',
    `[notice] 1#1: listening on port ${porta}, serving ${raiz}`,
  );
  if (!ctx.fs.ler(`${raiz}/index.html`))
    ctx.stdout.push(
      `[warn] 1#1: ${raiz}/index.html não existe: o site vai responder 404`,
    );

  // Sem "daemon off;" o nginx vai para segundo plano e o processo principal termina:
  // no Docker isso faz o contêiner sair na hora.
  if (!args.join(' ').includes('daemon off')) {
    ctx.stdout.push(
      '[notice] 1#1: nginx foi para segundo plano (daemon): o processo principal terminou',
    );
    return 0;
  }

  ctx.stdout.push('[notice] 1#1: start worker processes');
  ctx.continua = true;
  ctx.trataSigterm = true;
  ctx.filhos.push(
    { usuario: 'nginx', comando: 'nginx: worker process', memoriaMB: 2.4 },
    { usuario: 'nginx', comando: 'nginx: worker process', memoriaMB: 2.4 },
  );
  return 0;
}

/** redis-server: sobe na porta 6379 (ou --port N) e fica rodando. */
function redisServer(args: string[], ctx: ContextoShell): number {
  const i = args.indexOf('--port');
  const porta = i >= 0 ? args[i + 1] : '6379';
  ctx.stdout.push(
    '1:C * Redis version=7.4.1, pid=1, just started',
    '1:M * Server initialized',
    `1:M * Ready to accept connections tcp port ${porta}`,
  );
  ctx.continua = true;
  ctx.trataSigterm = true;
  return 0;
}

/** curl: a rede externa não é simulada, então só responde à versão. */
function curl(args: string[], ctx: ContextoShell): number {
  if (args.includes('--version')) {
    ctx.stdout.push('curl 8.5.0 (x86_64-pc-linux-gnu)');
    return 0;
  }
  const url = args.find((a) => !a.startsWith('-')) ?? '';
  ctx.saida.push(
    `curl: (6) Could not resolve host: ${url.replace(/^https?:\/\//, '').split('/')[0]} (rede não simulada)`,
  );
  return 6;
}

/** python3: entende --version e python3 -c "print('texto')". */
function python3(args: string[], ctx: ContextoShell): number {
  if (args.includes('--version')) {
    ctx.stdout.push('Python 3.11.2');
    return 0;
  }
  if (args[0] === '-c') {
    const m = /^print\((['"])(.*)\1\)$/.exec(args[1] ?? '');
    if (m) {
      ctx.stdout.push(m[2]);
      return 0;
    }
    ctx.saida.push('python3: só print("texto") é simulado');
    return 1;
  }
  return 0;
}

/** Nome do binário -> o que ele faz. */
export const PROGRAMAS = new Map<string, Programa>([
  ['apt-get', aptGet],
  ['apt', aptGet],
  ['nginx', nginx],
  ['redis-server', redisServer],
  ['curl', curl],
  ['python3', python3],
]);
