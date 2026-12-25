FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data
COPY package.json package-lock.json ./
# better-sqlite3 ships ready-made binaries. Without --ignore-scripts, npm still starts node-gyp,
# which needs Python. The second line fails the build if the binary does not load.
RUN npm ci --omit=dev --ignore-scripts \
 && node -e "new (require('better-sqlite3'))(':memory:')"
COPY src src
COPY public public
COPY locales locales
COPY config config
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
# For a router: docker run … node src/router.js
CMD ["node", "src/cell.js"]
