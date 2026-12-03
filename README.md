# Simulador Docker

Simulador de Docker que roda no navegador, feito para estudar como o Docker funciona por dentro.

Os comandos são digitados num terminal, como no Docker de verdade. Ao lado, o painel mostra o que cada um faz: as imagens e suas camadas, os contêineres com seus processos e a camada gravável, e os passos que o kernel executa (namespaces, cgroups, rede, sinais).

Nada roda de verdade: o Docker, o sistema de arquivos e os processos são simulados em TypeScript.

## Como rodar

### Com Docker (recomendado)

Só é preciso ter o Docker instalado. Não precisa de Node nem de `npm install`. Na pasta do projeto:

```bash
docker build -t simulador-docker .
docker run -d -p 8080:80 --name simulador simulador-docker
```

Depois abra http://localhost:8080 no navegador.

Se a porta 8080 já estiver em uso, troque o primeiro número (por exemplo, `-p 8090:80`) e abra http://localhost:8090.

Para parar e apagar o contêiner:

```bash
docker rm -f simulador
```

### Sem Docker

Requer Node.js 20 ou mais novo:

```bash
npm install
npm start
```

Depois abra http://localhost:4200.

## Primeiros passos

No terminal do simulador, digite `help` para ver todos os comandos. Uma sequência para começar:

```bash
docker pull nginx
docker run -d -p 8080:80 --name web nginx
docker ps
docker exec web ps
docker kill web
docker ps -a
docker rm web
```

A pasta inicial já tem um `Dockerfile` e um `docker-compose.yml` de exemplo para testar `docker build -t app .` e `docker compose up -d`.
