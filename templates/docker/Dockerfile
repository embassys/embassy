FROM node:24-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.ts update.ts ./
ENV NODE_ENV=production
USER node
EXPOSE 3000
CMD ["node", "server.ts"]
