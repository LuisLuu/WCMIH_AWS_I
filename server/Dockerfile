FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi \
  && (if [ -f package-lock.json ]; then cat package.json package-lock.json; else cat package.json; fi | sha256sum | awk '{print $1}' > /app/node_modules/.deps-hash)

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
  && chmod +x /usr/local/bin/docker-entrypoint.sh

COPY . .

EXPOSE 3001

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["sh", "-c", "npm run db:migrate && if [ \"$NODE_ENV\" != \"production\" ]; then npm run db:seed; fi && npm start"]
