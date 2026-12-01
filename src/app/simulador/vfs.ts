// Sistema de arquivos virtual em camadas

// Entrada do conteúdo da pasta
export type Entrada =
  | { tipo: "dir" }
  | { tipo: "arquivo"; conteudo: string }
  | null;

export type Diff = Map<string, Entrada>;

//  Junta o caminho com a pasta atual e resolve "." e "..". Ex.: resolver('../a', '/home/user') = '/home/a'
export function resolver(caminho: string, cwd = "/"): string {
  const completo = caminho.startsWith("/") ? caminho : `${cwd}/${caminho}`;
  const pilha: string[] = [];
  for (const parte of completo.split("/")) {
    if (!parte || parte === ".") continue;
    if (parte === "..") pilha.pop();
    else pilha.push(parte);
  }
  return "/" + pilha.join("/");
}

// Pasta pai dos arquivos
export function pai(caminho: string): string {
  const i = caminho.lastIndexOf("/");
  return i <= 0 ? "/" : caminho.slice(0, i);
}

// Nome base do arquivos
export function nomeBase(caminho: string): string {
  return caminho.slice(caminho.lastIndexOf("/") + 1);
}

// Tamanho no arquivo
export function tamanhoDiff(diff: Diff): number {
  let bytes = 0;
  for (const entrada of diff.values()) {
    if (entrada?.tipo === "arquivo") bytes += entrada.conteudo.length;
  }
  return bytes / 1_000_000;
}

export function montarDiff(itens: Record<string, string>): Diff {
  const diff: Diff = new Map();
  const fs = new SistemaArquivos([diff]);
  for (const [caminho, conteudo] of Object.entries(itens)) {
    if (caminho.endsWith("/")) fs.criarPasta(caminho.slice(0, -1));
    else fs.escrever(caminho, conteudo);
  }
  return diff;
}

export class SistemaArquivos {
  constructor(readonly camadas: Diff[]) {}

  private get topo(): Diff {
    return this.camadas[this.camadas.length - 1];
  }

  // Procura a camada de cima para baixo
  entrada(caminho: string): Entrada | undefined {
    if (caminho === "/") return { tipo: "dir" };
    for (let i = this.camadas.length - 1; i >= 0; i--) {
      if (this.camadas[i].has(caminho)) return this.camadas[i].get(caminho);
    }
    return undefined;
  }

  existe(caminho: string): boolean {
    return !!this.entrada(caminho);
  }

  ehPasta(caminho: string): boolean {
    return this.entrada(caminho)?.tipo === "dir";
  }

  // Lê conteúdo do arquivo
  ler(caminho: string): string | undefined {
    const e = this.entrada(caminho);
    return e?.tipo === "arquivo" ? e.conteudo : undefined;
  }

  // Lista o conteúdo de um diretório (ls)
  listar(pasta: string): string[] {
    const nomes = new Set<string>();
    for (const camada of this.camadas) {
      for (const caminho of camada.keys()) {
        if (caminho !== "/" && pai(caminho) === pasta && this.existe(caminho))
          nomes.add(nomeBase(caminho));
      }
    }
    return [...nomes].sort();
  }

  arvore(pasta: string): string[] {
    return this.listar(pasta).flatMap((nome) => {
      const caminho = resolver(nome, pasta);
      return this.ehPasta(caminho)
        ? [caminho, ...this.arvore(caminho)]
        : [caminho];
    });
  }

  // Altera algo na pasta/arquivo
  escrever(caminho: string, conteudo: string): void {
    this.criarPasta(pai(caminho));
    this.topo.set(caminho, { tipo: "arquivo", conteudo });
  }

  // Famoso mkdir
  criarPasta(caminho: string): void {
    if (caminho === "/" || this.ehPasta(caminho)) return;
    this.criarPasta(pai(caminho));
    this.topo.set(caminho, { tipo: "dir" });
  }

  // Apaga um arquivo ou pasta
  remover(caminho: string): void {
    if (this.ehPasta(caminho)) {
      for (const filho of this.listar(caminho))
        this.remover(resolver(filho, caminho));
    }
    const existeAbaixo = this.camadas.slice(0, -1).some((c) => c.has(caminho));
    if (existeAbaixo) this.topo.set(caminho, null);
    else this.topo.delete(caminho);
  }
}
