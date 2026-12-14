FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=builder /app/dist/src ./dist/src
COPY README.md server.json LICENSE ./
EXPOSE 3333
USER node
# Hosted multi-tenant default: Streamable HTTP stateless mode with local proxy egress disabled
ENTRYPOINT ["node", "dist/src/index.js"]
CMD ["--http", "--stateless", "--host", "0.0.0.0", "--port", "3333", "--no-proxy-fetch"]
