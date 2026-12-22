FROM node:22-alpine

WORKDIR /app

ENV CHOKIDAR_USEPOLLING=true

COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi \
  && (if [ -f package-lock.json ]; then cat package.json package-lock.json; else cat package.json; fi | sha256sum | awk '{print $1}' > /app/node_modules/.deps-hash)

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
  && chmod +x /usr/local/bin/docker-entrypoint.sh

COPY . .

EXPOSE 5174

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["npm", "run", "dev"]
