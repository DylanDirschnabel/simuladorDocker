import { Camada, ConfigImagem, Imagem } from './modelos';
import { montarDiff } from './vfs';

// Docker Hub simulado
// Cada imagem simulada tem o tamanho da real 

// Pastas do Linux
const RAIZ = [
  'bin',
  'boot',
  'dev',
  'etc',
  'home',
  'lib',
  'media',
  'mnt',
  'opt',
  'proc',
  'root',
  'run',
  'sbin',
  'srv',
  'sys',
  'tmp',
  'usr',
  'var',
];
const pastasRaiz = Object.fromEntries(RAIZ.map((p) => [`/${p}/`, '']));

const BINARIO = '# binário simulado\n';

function camada(
  digest: string,
  tamanhoMB: number,
  instrucao: string,
  arquivos: Record<string, string>,
): Camada {
  return { digest, tamanhoMB, instrucao, arquivos: montarDiff(arquivos) };
}

function config(parcial: Partial<ConfigImagem>): ConfigImagem {
  return {
    cmd: '',
    entrypoint: '',
    env: {},
    workdir: '/',
    usuario: 'root',
    portas: [],
    ...parcial,
  };
}

// Camada base do Debian. É o mesmo objeto no nginx e no redis: no disco ela fica uma vez só.
const DEBIAN = camada('541e681c0aa5', 74.8, 'debian:bookworm-slim', {
  ...pastasRaiz,
  '/etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\n',
  '/usr/bin/apt-get': BINARIO,
  '/usr/bin/apt': BINARIO,
});

export const REGISTRY: Imagem[] = [
  {
    repositorio: 'nginx',
    tag: 'latest',
    id: '605c77e624dd',
    criadaEm: '2026-09-29T18:42:11Z',
    camadas: [
      DEBIAN,
      camada('5b1732bed8a6', 112.3, 'RUN apt install nginx', {
        '/usr/sbin/nginx': BINARIO,
        '/etc/nginx/nginx.conf': 'include /etc/nginx/conf.d/*.conf;\n',
        '/etc/nginx/conf.d/default.conf':
          'server {\n    listen 80;\n    root /usr/share/nginx/html;\n}\n',
        '/usr/share/nginx/html/index.html': '<h1>Welcome to nginx!</h1>\n',
        '/usr/share/nginx/html/50x.html': '<h1>An error occurred.</h1>\n',
        '/var/log/nginx/': '',
      }),
      camada('4693be04689b', 0.0016, 'COPY docker-entrypoint.sh', {
        '/docker-entrypoint.sh': '#!/bin/sh\nexec "$@"\n',
      }),
    ],
    config: config({
      cmd: 'nginx -g "daemon off;"',
      env: { NGINX_VERSION: '1.27.2' },
      portas: ['80'],
    }),
  },
  {
    repositorio: 'redis',
    tag: 'latest',
    id: '7614ae9453d1',
    criadaEm: '2026-09-25T09:15:47Z',
    camadas: [
      DEBIAN,
      camada('9c04587c5710', 1.4, 'RUN apt install gosu', {
        '/usr/sbin/gosu': BINARIO,
      }),
      camada('b92a893b7a9b', 40.9, 'RUN make install (redis)', {
        '/usr/local/bin/redis-server': BINARIO,
        '/usr/local/bin/redis-cli': BINARIO,
      }),
      camada('6f782338d982', 0, 'WORKDIR /data', { '/data/': '' }),
    ],
    config: config({
      cmd: 'redis-server',
      workdir: '/data',
      usuario: 'redis',
      portas: ['6379'],
    }),
  },
  {
    repositorio: 'ubuntu',
    tag: 'latest',
    id: 'ba6acccedd29',
    criadaEm: '2026-09-17T06:03:22Z',
    camadas: [
      camada('c61106a5a4ed', 78.1, 'ubuntu:24.04', {
        ...pastasRaiz,
        '/etc/os-release': 'PRETTY_NAME="Ubuntu 24.04 LTS"\n',
        '/usr/bin/apt-get': BINARIO,
        '/usr/bin/apt': BINARIO,
      }),
    ],
    // "bash" sem terminal não tem o que ler e termina na hora: o contêiner sai com código 0
    config: config({ cmd: 'bash' }),
  },
];
