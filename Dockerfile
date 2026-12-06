# Zero npm dependencies: node:sqlite is built in.
FROM node:24-alpine
ENV NODE_ENV=production PORT=8080 BASE_PATH=/spark DB_PATH=/data/spark.db
WORKDIR /app
COPY server.js ./
COPY public/ public/
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
