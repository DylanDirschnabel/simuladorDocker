# Etapa 1: compila o Angular
FROM node:22-alpine AS build
WORKDIR /app

# Instala as dependências primeiro para aproveitar o cache das camadas
COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# Etapa 2: serve os arquivos estáticos com o nginx
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist/simulador-docker/browser /usr/share/nginx/html

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
