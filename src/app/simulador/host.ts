import { SistemaArquivos, montarDiff } from './vfs';

//A máquina "host": a pasta do usuário com os arquivos iniciais.
//Tudo aqui pode ser editado, apagado ou criado pelo terminal ou pelo painel de arquivos.

export const HOME = '/home/user';

const DOCKERFILE = `FROM nginx
COPY index.html /usr/share/nginx/html/
COPY nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
`;

const INDEX_HTML = `<h1>Olá do simulador!</h1>
`;

const NGINX_CONF = `server {
    listen 80;
    root /usr/share/nginx/html;
}
`;

const DOCKERFILE_APP = `FROM ubuntu
RUN apt-get update && apt-get install -y curl
COPY app.sh /app/app.sh
WORKDIR /app
CMD ["sh", "/app/app.sh"]
`;

const APP_SH = `echo "app.sh: iniciando"
echo "app.sh: pronto"
sleep infinity
`;

const COMPOSE_YML = `services:
  cache:
    image: redis
  web:
    build: .
    ports:
      - "8080:80"
    depends_on:
      - cache
`;

// Cria o sistema de arquivos do host com uma única camada
export function criarHost(): SistemaArquivos {
  return new SistemaArquivos([
    montarDiff({
      '/tmp/': '',
      [`${HOME}/Dockerfile`]: DOCKERFILE,
      [`${HOME}/index.html`]: INDEX_HTML,
      [`${HOME}/nginx.conf`]: NGINX_CONF,
      [`${HOME}/Dockerfile.app`]: DOCKERFILE_APP,
      [`${HOME}/app.sh`]: APP_SH,
      [`${HOME}/docker-compose.yml`]: COMPOSE_YML,
    }),
  ]);
}
