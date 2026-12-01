import { ErroDocker } from './modelos';

export interface Instrucao {
  linha: number;
  nome: string;
  args: string;
  texto: string;
}

export const SUPORTADAS = [
  'FROM',
  'RUN',
  'COPY',
  'ADD',
  'WORKDIR',
  'ENV',
  'CMD',
  'ENTRYPOINT',
  'EXPOSE',
  'USER',
];

export const GERAM_CAMADA = ['RUN', 'COPY', 'ADD', 'WORKDIR'];

const BARRA = String.fromCharCode(92);

export function lerDockerfile(
  texto: string,
  arquivo = 'Dockerfile',
): Instrucao[] {
  const instrucoes: Instrucao[] = [];
  const linhas = texto.split('\n');

  for (let i = 0; i < linhas.length; i++) {
    const inicio = i + 1;
    let atual = linhas[i].trim();
    if (!atual || atual.startsWith('#')) continue;

    // Linha terminada em barra invertida continua na próxima
    while (atual.endsWith(BARRA) && i + 1 < linhas.length) {
      atual = `${atual.slice(0, -1).trim()} ${linhas[++i].trim()}`;
    }

    const primeira = atual.split(' ')[0];
    const nome = primeira.toUpperCase();
    const args = atual.slice(primeira.length).trim();
    if (!SUPORTADAS.includes(nome)) {
      throw new ErroDocker(
        `${arquivo}:${inicio}: instrução desconhecida "${primeira}" (suportadas: ${SUPORTADAS.join(', ')})`,
      );
    }
    if (!args)
      throw new ErroDocker(
        `${arquivo}:${inicio}: ${nome} precisa de pelo menos um argumento`,
      );
    instrucoes.push({ linha: inicio, nome, args, texto: `${nome} ${args}` });
  }

  if (!instrucoes.length)
    throw new ErroDocker(`${arquivo}: o arquivo está vazio`);
  if (instrucoes[0].nome !== 'FROM') {
    throw new ErroDocker(
      `${arquivo}:${instrucoes[0].linha}: a primeira instrução precisa ser FROM`,
    );
  }
  if (instrucoes.filter((i) => i.nome === 'FROM').length > 1) {
    throw new ErroDocker(`${arquivo}: o simulador aceita só um FROM`);
  }
  return instrucoes;
}

export function comandoDe(args: string): string {
  if (!args.startsWith('[')) return args;
  let lista: unknown;
  try {
    lista = JSON.parse(args);
  } catch {
    throw new ErroDocker(`JSON inválido: ${args}`);
  }
  if (!Array.isArray(lista) || !lista.every((a) => typeof a === 'string')) {
    throw new ErroDocker(`esperado uma lista de textos: ${args}`);
  }
  return lista.map((a) => (/[\s;&|>]/.test(a) ? `"${a}"` : a)).join(' ');
}

/** ENV CHAVE=valor OUTRA=valor  ou  ENV CHAVE valor com espaços */
export function lerEnv(args: string): [string, string][] {
  if (!/^\w+=/.test(args)) {
    const [chave, ...resto] = args.split(/\s+/);
    return [[chave, resto.join(' ')]];
  }
  return (args.match(/\w+=("[^"]*"|\S*)/g) ?? []).map((par) => {
    const [chave, valor] = par.split(/=(.*)/);
    return [chave, valor.replace(/^"|"$/g, '')];
  });
}

export function lerCopy(args: string): { origens: string[]; destino: string } {
  const partes = args.split(/\s+/).filter((p) => !p.startsWith('--'));
  if (partes.length < 2)
    throw new ErroDocker(`COPY precisa de origem e destino: COPY ${args}`);
  return { origens: partes.slice(0, -1), destino: partes[partes.length - 1] };
}

export function tipoInstrucao(nome: string): 'base' | 'camada' | 'metadado' {
  if (nome === 'FROM') return 'base';
  return GERAM_CAMADA.includes(nome) ? 'camada' : 'metadado';
}
