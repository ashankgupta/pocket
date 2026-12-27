# Stage 1 — build
FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run prepare:ffmpeg && npm run build

# Stage 2 — serve
FROM nginx:alpine
COPY --from=builder /app/dist /usr/share/nginx/html

# Required for SharedArrayBuffer (used by FFmpeg WASM)
RUN printf 'server {\n  listen 80;\n  root /usr/share/nginx/html;\n  add_header Cross-Origin-Opener-Policy "same-origin";\n  add_header Cross-Origin-Embedder-Policy "require-corp";\n  location / { try_files $uri $uri/ /index.html; }\n}\n' > /etc/nginx/conf.d/default.conf

EXPOSE 80
