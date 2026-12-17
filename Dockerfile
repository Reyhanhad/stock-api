FROM node:24-alpine

WORKDIR /app

ARG APP_VERSION=development
ENV APP_VERSION=${APP_VERSION}

COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY --chown=node:node src ./src
COPY --chown=node:node db/migrations ./db/migrations

USER node

EXPOSE 3000

CMD ["node", "src/index.js"]
