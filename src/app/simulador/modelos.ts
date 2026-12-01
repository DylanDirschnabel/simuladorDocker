import { Diff } from './vfs';

export interface Camada {
  digest: string;
  tamanhoMB: number;
  instrucao: string; // comando que gerou a imagem
  arquivos: Diff;
}

// Configuração gravada na imagem pelo Dockerfile
export interface ConfigImagem {
  cmd: string;
  entrypoint: string;
  env: Record<string, string>;
  workdir: string;
  usuario: string;
  portas: string[];
}

// Metadados da imagem
export interface Imagem {
  repositorio: string;
  tag: string;
  id: string;
  criadaEm: string;
  camadas: Camada[];
  config: ConfigImagem;
}

// Dados de um processo
export interface DefProcesso {
  usuario: string;
  comando: string;
  memoriaMB: number;
}

export interface Processo extends DefProcesso {
  pid: number;
  pidHost: number;
}

export type EstadoContainer = 'created' | 'running' | 'exited';

export interface Container {
  id: string;
  nome: string;
  imagem: Imagem;
  estado: EstadoContainer;
  criadoEm: Date;
  iniciadoEm?: Date;
  finalizadoEm?: Date;
  codigoSaida: number;
  ip?: string;
  comando: string;
  env: Record<string, string>;
  camadaRW: Diff;
  processos: Processo[];
  proximoPid: number;
  portas: string[];
  logs: string[];
  trataSigterm: boolean;
  projeto?: string;
  servico?: string;
}

export interface PassoKernel {
  categoria: string;
  resumo: string;
  chamada: string;
  explicacao: string;
}

export interface OperacaoKernel {
  comando: string;
  passos: PassoKernel[];
}

export interface EventoDocker {
  hora: Date;
  tipo: 'image' | 'container';
  acao: string;
  alvo: string;
}

export type TipoLinha = 'saida' | 'erro' | 'info';

export interface LinhaSaida {
  texto: string;
  tipo: TipoLinha;
}

export const saida = (texto: string): LinhaSaida => ({ texto, tipo: 'saida' });
export const erro = (texto: string): LinhaSaida => ({ texto, tipo: 'erro' });
export const info = (texto: string): LinhaSaida => ({ texto, tipo: 'info' });

export class ErroDocker extends Error {}
