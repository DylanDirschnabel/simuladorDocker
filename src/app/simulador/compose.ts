import { ErroDocker } from './modelos';
import { citar } from './shell';

// Leitor do docker-compose.yaml

export interface ServicoCompose {
  nome: string;
  imagem?: string;
  build?: { contexto: string; dockerfile: string };
  portas: string[];
  dependeDe: string[];
  ambiente: Record<string, string>;
  comando?: string;
}

export interface ProjetoCompose {
  nome: string;
  servicos: ServicoCompose[];
}

type Yaml = string | Yaml[] | { [chave: string]: Yaml };

interface LinhaYaml {
  numero: number;
  indentacao: number;
  texto: string;
}

function escalar(valor: string): Yaml {
  const v = valor.trim();
  if (v.startsWith('[') && v.endsWith(']')) {
    return v
      .slice(1, -1)
      .split(',')
      .map((item) => escalar(item) as string)
      .filter((item) => item !== '');
  }
  return v.replace(/^["']|["']$/g, '');
}

export function lerYaml(texto: string): Yaml {
  const linhas: LinhaYaml[] = texto
    .split('\n')
    .map((l, i) => ({
      numero: i + 1,
      indentacao: l.search(/\S/),
      texto: l.trim(),
    }))
    .filter((l) => l.texto && !l.texto.startsWith('#'));

  let pos = 0;

  function bloco(indentacao: number): Yaml {
    // Lista: linhas começando com "-"
    if (linhas[pos].texto.startsWith('-')) {
      const lista: Yaml[] = [];
      while (
        pos < linhas.length &&
        linhas[pos].indentacao === indentacao &&
        linhas[pos].texto.startsWith('-')
      ) {
        lista.push(escalar(linhas[pos].texto.slice(1)));
        pos++;
      }
      return lista;
    }

    // Mapa: linhas "chave: valor"
    const mapa: { [chave: string]: Yaml } = {};
    while (pos < linhas.length && linhas[pos].indentacao === indentacao) {
      const linha = linhas[pos];
      const m = /^([\w.-]+):(.*)$/.exec(linha.texto);
      if (!m)
        throw new ErroDocker(
          `docker-compose.yml linha ${linha.numero}: esperado "chave: valor"`,
        );
      pos++;

      const proxima = linhas[pos];
      const temFilhos =
        proxima &&
        (proxima.indentacao > indentacao ||
          (proxima.indentacao === indentacao && proxima.texto.startsWith('-')));

      if (m[2].trim()) mapa[m[1]] = escalar(m[2]);
      else if (temFilhos) mapa[m[1]] = bloco(proxima.indentacao);
      else mapa[m[1]] = '';
    }

    if (pos < linhas.length && linhas[pos].indentacao > indentacao) {
      throw new ErroDocker(
        `docker-compose.yml linha ${linhas[pos].numero}: indentação inválida`,
      );
    }
    return mapa;
  }

  if (!linhas.length) return {};
  const resultado = bloco(linhas[0].indentacao);
  if (pos < linhas.length) {
    throw new ErroDocker(
      `docker-compose.yml linha ${linhas[pos].numero}: indentação inválida`,
    );
  }
  return resultado;
}

// ---------------------------------------------------------------------------
// Do YAML para o projeto
// ---------------------------------------------------------------------------

const ehMapa = (v: Yaml | undefined): v is { [chave: string]: Yaml } =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function comoLista(v: Yaml | undefined): string[] {
  if (v === undefined || v === '') return [];
  if (Array.isArray(v)) return v.map(String);
  if (ehMapa(v)) return Object.keys(v); // depends_on também pode ser um mapa
  return [v];
}

export function lerCompose(texto: string, nomeProjeto: string): ProjetoCompose {
  const raiz = lerYaml(texto);
  if (!ehMapa(raiz) || !ehMapa(raiz['services'])) {
    throw new ErroDocker('docker-compose.yml: falta a seção "services:"');
  }

  const servicos: ServicoCompose[] = Object.entries(raiz['services']).map(
    ([nome, def]) => {
      if (!ehMapa(def))
        throw new ErroDocker(
          `serviço "${nome}": esperado um bloco com image ou build`,
        );

      // builda o dockerfile
      let build: ServicoCompose['build'];
      const b = def['build'];
      if (typeof b === 'string' && b)
        build = { contexto: b, dockerfile: 'Dockerfile' };
      else if (ehMapa(b)) {
        build = {
          contexto: typeof b['context'] === 'string' ? b['context'] : '.',
          dockerfile:
            typeof b['dockerfile'] === 'string'
              ? b['dockerfile']
              : 'Dockerfile',
        };
      }

      const imagem =
        typeof def['image'] === 'string' && def['image']
          ? def['image']
          : undefined;
      if (!imagem && !build)
        throw new ErroDocker(
          `serviço "${nome}": precisa de "image" ou "build"`,
        );

      const portas = comoLista(def['ports']);
      for (const p of portas) {
        if (!/^\d+:\d+$/.test(p))
          throw new ErroDocker(
            `serviço "${nome}": porta inválida "${p}" (use "HOST:CONTÊINER")`,
          );
      }

      // environment: lista ["CHAVE=valor"] ou mapa { CHAVE: valor }
      const ambiente: Record<string, string> = {};
      const env = def['environment'];
      if (ehMapa(env))
        for (const [k, v] of Object.entries(env)) ambiente[k] = String(v);
      else
        for (const item of comoLista(env)) {
          const [k, v = ''] = item.split(/=(.*)/);
          ambiente[k] = v;
        }

      const cmd = def['command'];
      const comando = Array.isArray(cmd)
        ? citar(cmd.map(String))
        : typeof cmd === 'string' && cmd
          ? cmd
          : undefined;

      return {
        nome,
        imagem,
        build,
        portas,
        dependeDe: comoLista(def['depends_on']),
        ambiente,
        comando,
      };
    },
  );

  // depends_on só pode apontar para serviços que existem
  for (const s of servicos) {
    for (const d of s.dependeDe) {
      if (!servicos.some((o) => o.nome === d))
        throw new ErroDocker(
          `serviço "${s.nome}" depende de "${d}", que não existe`,
        );
    }
  }

  return { nome: nomeProjeto, servicos };
}

export function ordemDeSubida(projeto: ProjetoCompose): ServicoCompose[] {
  const ordem: ServicoCompose[] = [];
  const estado = new Map<string, 'visitando' | 'pronto'>();

  const visitar = (s: ServicoCompose) => {
    if (estado.get(s.nome) === 'pronto') return;
    if (estado.get(s.nome) === 'visitando')
      throw new ErroDocker(
        `dependência circular envolvendo o serviço "${s.nome}"`,
      );
    estado.set(s.nome, 'visitando');
    for (const d of s.dependeDe)
      visitar(projeto.servicos.find((o) => o.nome === d)!);
    estado.set(s.nome, 'pronto');
    ordem.push(s);
  };

  projeto.servicos.forEach(visitar);
  return ordem;
}
