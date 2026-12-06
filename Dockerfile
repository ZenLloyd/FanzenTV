FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

COPY package.json server.js id.m3u ./
COPY public ./public

USER node

EXPOSE 8080

CMD ["node", "server.js"]
