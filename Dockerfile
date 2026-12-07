FROM node:22-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY public ./public

RUN mkdir -p /data && chown -R node:node /app /data

USER node

ENV PLUGIN_HOST=0.0.0.0 \
    PLUGIN_PORT=2080 \
    PLUGIN_DATA_DIR=/data \
    UPSTREAM_URL=http://aistudio2api:2048

EXPOSE 2080

CMD ["node", "src/index.ts"]
