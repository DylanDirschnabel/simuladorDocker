import { DefProcesso, Processo } from './modelos';
import { PROGRAMAS } from './programa';
import { SistemaArquivos, nomeBase, pai, resolver } from './vfs';

// Mini-shell do simulador
// Usado no RUN do Dockerfile, CMD da imagem, e no comando do docker run.

export const PATH_PADRAO =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/** Estado de uma execução do shell: em qual sistema de arquivos, pasta, variáveis etc. */
export interface ContextoShell {
  fs: SistemaArquivos;
  cwd: string;
  env: Record<string, string>;
  usuario: string;
  hostname: string;
  saida: string[];
  stdout: string[];
  processos: Processo[]; // do contâiner
  continua: boolean; // true se o programa principal ficou rodando
  filhos: DefProcesso[]; // Processos filhos
  trataSigterm: boolean;
  pacotesMB: number;
}

export function novoContexto(
  fs: SistemaArquivos,
  opcoes: {
    cwd?: string;
    env?: Record<string, string>;
    usuario?: string;
    hostname?: string;
    processos?: Processo[];
  } = {},
): ContextoShell {
  const saida: string[] = [];
  return {
    fs,
    cwd: opcoes.cwd ?? '/',
    env: { PATH: PATH_PADRAO, HOME: '/root', ...opcoes.env },
    usuario: opcoes.usuario ?? 'root',
    hostname: opcoes.hostname ?? 'localhost',
    saida,
    stdout: saida,
    processos: opcoes.processos ?? [],
    continua: false,
    filhos: [],
    trataSigterm: false,
    pacotesMB: 0,
  };
}

// Erro de sintaxe
class ErroShell extends Error {}

class SaidaShell {
  constructor(readonly codigo: number) {}
}

interface Token {
  op: boolean;
  valor: string;
}

// Operadores do token
const OPERADORES = ['&&', '||', '>>', ';', '>'];

// Seta variável de ambiente
function expandir(texto: string, env: Record<string, string>): string {
  return texto.replace(/\$\{?(\w+)\}?/g, (_, nome: string) => env[nome] ?? '');
}

export function tokenizar(
  linha: string,
  env: Record<string, string> = {},
): Token[] {
  const tokens: Token[] = [];
  let atual = '';
  let temPalavra = false;
  const fechar = () => {
    if (temPalavra) tokens.push({ op: false, valor: atual });
    atual = '';
    temPalavra = false;
  };

  let i = 0;
  while (i < linha.length) {
    const ch = linha[i];
    if (ch === ' ' || ch === '\t') {
      fechar();
      i++;
      continue;
    }
    // Aspas: simples não expandem variáveis, duplas expandem
    if (ch === "'" || ch === '"') {
      const fim = linha.indexOf(ch, i + 1);
      if (fim < 0) throw new ErroShell(`aspas não fechadas: ${linha.slice(i)}`);
      const dentro = linha.slice(i + 1, fim);
      atual += ch === '"' ? expandir(dentro, env) : dentro;
      temPalavra = true;
      i = fim + 1;
      continue;
    }
    // Comentário: ignora o resto da linha
    if (ch === '#' && !temPalavra) break;
    const op = OPERADORES.find((o) => linha.startsWith(o, i));
    if (op) {
      fechar();
      tokens.push({ op: true, valor: op });
      i += op.length;
      continue;
    }
    if (ch === '|')
      throw new ErroShell('pipe (|) não é suportado pelo simulador');
    if (ch === '$') {
      const m = /^\$\{?(\w+)\}?/.exec(linha.slice(i));
      if (m) {
        atual += env[m[1]] ?? '';
        temPalavra = true;
        i += m[0].length;
        continue;
      }
    }
    atual += ch;
    temPalavra = true;
    i++;
  }
  fechar();
  return tokens;
}

export function citar(args: string[]): string {
  return args
    .map((a) =>
      a === '' || /[\s;&|>'"$#]/.test(a) ? `'${a.replace(/'/g, `'"'"'`)}'` : a,
    )
    .join(' ');
}

export function executar(linha: string, ctx: ContextoShell): number {
  try {
    return executarLinha(linha, ctx);
  } catch (e) {
    if (e instanceof SaidaShell) return e.codigo;
    if (e instanceof ErroShell) {
      ctx.saida.push(`sh: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

export function executarScript(texto: string, ctx: ContextoShell): number {
  let codigo = 0;
  try {
    for (const linha of texto.split('\n')) {
      if (ctx.continua) break; // o programa ficou rodando
      if (linha.trim()) codigo = executarLinha(linha, ctx);
    }
  } catch (e) {
    if (e instanceof SaidaShell) return e.codigo;
    throw e;
  }
  return codigo;
}

function executarLinha(linha: string, ctx: ContextoShell): number {
  const tokens = tokenizar(linha, ctx.env);
  let codigo = 0;
  let ligacao = ';';
  let comando: Token[] = [];

  const rodar = () => {
    if (comando.length && !ctx.continua) {
      const deveRodar =
        ligacao === ';' ||
        (ligacao === '&&' && codigo === 0) ||
        (ligacao === '||' && codigo !== 0);
      if (deveRodar) codigo = executarSimples(comando, ctx);
    }
    comando = [];
  };

  for (const t of tokens) {
    if (t.op && [';', '&&', '||'].includes(t.valor)) {
      rodar();
      ligacao = t.valor;
    } else {
      comando.push(t);
    }
  }
  rodar();
  return codigo;
}

function executarSimples(tokens: Token[], ctx: ContextoShell): number {
  const args: string[] = [];
  let redirecao: { arquivo: string; anexar: boolean } | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.op) {
      const alvo = tokens[++i];
      if (!alvo || alvo.op)
        throw new ErroShell(`erro de sintaxe perto de "${t.valor}"`);
      redirecao = { arquivo: alvo.valor, anexar: t.valor === '>>' };
    } else {
      args.push(t.valor);
    }
  }
  if (!args.length) return 0;
  if (!redirecao) return rodarComando(args, ctx);

  // Com redirecionamento: captura a saída e grava no arquivo
  const caminho = resolver(redirecao.arquivo, ctx.cwd);
  if (!ctx.fs.ehPasta(pai(caminho))) {
    ctx.saida.push(`sh: ${redirecao.arquivo}: No such file or directory`);
    return 1;
  }
  if (ctx.fs.ehPasta(caminho)) {
    ctx.saida.push(`sh: ${redirecao.arquivo}: Is a directory`);
    return 1;
  }
  const stdoutAnterior = ctx.stdout;
  const capturado: string[] = [];
  ctx.stdout = capturado;
  let codigo: number;
  try {
    codigo = rodarComando(args, ctx);
  } finally {
    ctx.stdout = stdoutAnterior;
  }
  const antes = redirecao.anexar ? (ctx.fs.ler(caminho) ?? '') : '';
  ctx.fs.escrever(caminho, antes + capturado.map((l) => `${l}\n`).join(''));
  return codigo;
}

/** Decide quem executa o comando: variável, builtin, programa simulado ou script. */
function rodarComando(args: string[], ctx: ContextoShell): number {
  const [nome, ...resto] = args;

  // "VAR=valor" sozinho define uma variável
  const atribuicao = /^(\w+)=(.*)$/.exec(nome);
  if (atribuicao && !resto.length) {
    ctx.env[atribuicao[1]] = atribuicao[2];
    return 0;
  }

  const builtin = BUILTINS.get(nome);
  if (builtin) return builtin(resto, ctx);

  // Fora dos builtins, o programa precisa existir como arquivo no sistema de arquivos
  const caminho = acharExecutavel(nome, ctx);
  if (!caminho) {
    ctx.saida.push(`sh: ${nome}: not found`);
    return 127;
  }
  const programa = PROGRAMAS.get(nomeBase(caminho));
  if (programa) return programa(resto, ctx);

  // Não é um programa conhecido: executa o arquivo como script de shell
  return executarScript(ctx.fs.ler(caminho) ?? '', ctx);
}

function acharExecutavel(nome: string, ctx: ContextoShell): string | undefined {
  if (nome.includes('/')) {
    const caminho = resolver(nome, ctx.cwd);
    return ctx.fs.ler(caminho) !== undefined ? caminho : undefined;
  }
  for (const pasta of (ctx.env['PATH'] ?? PATH_PADRAO).split(':')) {
    const caminho = resolver(nome, pasta);
    if (ctx.fs.ler(caminho) !== undefined) return caminho;
  }
  return undefined;
}

//#region Comandos Básicos
type Builtin = (args: string[], ctx: ContextoShell) => number;

const out = (ctx: ContextoShell, texto: string) => ctx.stdout.push(texto);
const err = (ctx: ContextoShell, texto: string) => ctx.saida.push(texto);
const semFlags = (args: string[]) => args.filter((a) => !a.startsWith('-'));

const BUILTINS = new Map<string, Builtin>([
  [
    'echo',
    (args, ctx) => (out(ctx, args.filter((a) => a !== '-n').join(' ')), 0),
  ],
  ['true', () => 0],
  ['false', () => 1],
  ['pwd', (_, ctx) => (out(ctx, ctx.cwd), 0)],
  ['hostname', (_, ctx) => (out(ctx, ctx.hostname), 0)],
  ['whoami', (_, ctx) => (out(ctx, ctx.usuario), 0)],
  // Permissões não são simuladas: chmod só aceita o comando
  ['chmod', () => 0],

  [
    'exit',
    (args) => {
      throw new SaidaShell(Number(args[0] ?? 0) || 0);
    },
  ],

  [
    'cd',
    (args, ctx) => {
      const destino = resolver(args[0] ?? ctx.env['HOME'] ?? '/', ctx.cwd);
      if (!ctx.fs.ehPasta(destino))
        return (err(ctx, `cd: ${args[0]}: No such file or directory`), 1);
      ctx.cwd = destino;
      return 0;
    },
  ],

  [
    'ls',
    (args, ctx) => {
      const alvos = semFlags(args);
      if (!alvos.length) alvos.push('.');
      let codigo = 0;
      for (const alvo of alvos) {
        const caminho = resolver(alvo, ctx.cwd);
        if (!ctx.fs.existe(caminho)) {
          err(ctx, `ls: cannot access '${alvo}': No such file or directory`);
          codigo = 2;
        } else if (!ctx.fs.ehPasta(caminho)) {
          out(ctx, alvo);
        } else {
          if (alvos.length > 1) out(ctx, `${alvo}:`);
          const itens = ctx.fs.listar(caminho);
          if (itens.length) out(ctx, itens.join('  '));
        }
      }
      return codigo;
    },
  ],

  [
    'cat',
    (args, ctx) => {
      let codigo = 0;
      for (const alvo of args) {
        const caminho = resolver(alvo, ctx.cwd);
        const conteudo = ctx.fs.ler(caminho);
        if (ctx.fs.ehPasta(caminho)) {
          err(ctx, `cat: ${alvo}: Is a directory`);
          codigo = 1;
        } else if (conteudo === undefined) {
          err(ctx, `cat: ${alvo}: No such file or directory`);
          codigo = 1;
        } else if (conteudo) {
          conteudo
            .replace(/\n$/, '')
            .split('\n')
            .forEach((l) => out(ctx, l));
        }
      }
      return codigo;
    },
  ],

  [
    'mkdir',
    (args, ctx) => {
      const comPais = args.includes('-p');
      let codigo = 0;
      for (const alvo of semFlags(args)) {
        const caminho = resolver(alvo, ctx.cwd);
        if (ctx.fs.existe(caminho)) {
          if (!comPais)
            (err(ctx, `mkdir: can't create directory '${alvo}': File exists`),
              (codigo = 1));
        } else if (!comPais && !ctx.fs.ehPasta(pai(caminho))) {
          err(
            ctx,
            `mkdir: can't create directory '${alvo}': No such file or directory`,
          );
          codigo = 1;
        } else {
          ctx.fs.criarPasta(caminho);
        }
      }
      return codigo;
    },
  ],

  [
    'touch',
    (args, ctx) => {
      let codigo = 0;
      for (const alvo of args) {
        const caminho = resolver(alvo, ctx.cwd);
        if (ctx.fs.existe(caminho)) continue;
        if (!ctx.fs.ehPasta(pai(caminho))) {
          err(ctx, `touch: ${alvo}: No such file or directory`);
          codigo = 1;
        } else {
          ctx.fs.escrever(caminho, '');
        }
      }
      return codigo;
    },
  ],

  [
    'rm',
    (args, ctx) => {
      const flags = args.filter((a) => a.startsWith('-')).join('');
      const recursivo = flags.includes('r');
      const forcar = flags.includes('f');
      let codigo = 0;
      for (const alvo of semFlags(args)) {
        const caminho = resolver(alvo, ctx.cwd);
        if (!ctx.fs.existe(caminho)) {
          if (!forcar)
            (err(ctx, `rm: can't remove '${alvo}': No such file or directory`),
              (codigo = 1));
        } else if (ctx.fs.ehPasta(caminho) && !recursivo) {
          err(ctx, `rm: '${alvo}' is a directory`);
          codigo = 1;
        } else {
          ctx.fs.remover(caminho);
        }
      }
      return codigo;
    },
  ],

  [
    'env',
    (_, ctx) => {
      for (const [k, v] of Object.entries(ctx.env)) out(ctx, `${k}=${v}`);
      return 0;
    },
  ],

  [
    'export',
    (args, ctx) => {
      for (const a of args) {
        const m = /^(\w+)=(.*)$/.exec(a);
        if (m) ctx.env[m[1]] = m[2];
      }
      return 0;
    },
  ],

  [
    'sleep',
    (args, ctx) => {
      // O tempo não é simulado. "sleep infinity" deixa o processo rodando para sempre.
      if (args[0] === 'infinity') {
        ctx.continua = true;
        ctx.filhos.push({
          usuario: ctx.usuario,
          comando: 'sleep infinity',
          memoriaMB: 0.1,
        });
      }
      return 0;
    },
  ],

  [
    'ps',
    (_, ctx) => {
      const proprioPid = Math.max(0, ...ctx.processos.map((p) => p.pid)) + 1;
      out(ctx, '  PID USER     COMMAND');
      for (const p of [
        ...ctx.processos,
        { pid: proprioPid, usuario: ctx.usuario, comando: 'ps' },
      ]) {
        out(
          ctx,
          `${String(p.pid).padStart(5)} ${p.usuario.padEnd(8)} ${p.comando}`,
        );
      }
      return 0;
    },
  ],

  ['sh', rodarSh],
  ['bash', rodarSh],
]);
//#end Region

// -c
function rodarSh(args: string[], ctx: ContextoShell): number {
  if (args[0] === '-c') {
    try {
      return executarLinha(args[1] ?? '', ctx);
    } catch (e) {
      if (e instanceof SaidaShell) return e.codigo;
      throw e;
    }
  }
  if (!args.length) return 0;
  const conteudo = ctx.fs.ler(resolver(args[0], ctx.cwd));
  if (conteudo === undefined) {
    err(ctx, `sh: can't open '${args[0]}': No such file or directory`);
    return 127;
  }
  return executarScript(conteudo, ctx);
}
