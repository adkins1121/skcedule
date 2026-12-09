# skedule on Railway (or any container host): one Node process, SQLite on a mounted volume.
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY migrations ./migrations
COPY public ./public
# The explainer video and its poster/captions: served from disk, kept out of the embedded bundle.
COPY media ./media
COPY scripts/embed-assets.mjs ./scripts/embed-assets.mjs
COPY src ./src
COPY server.js ./
# No dependencies to install; this just packs public/ into the server.
RUN node scripts/embed-assets.mjs
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
