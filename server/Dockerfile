FROM node:22-alpine

WORKDIR /app

# WCM-104: Bundle AWS official global RDS CA certificate for strict TLS verification
RUN apk add --no-cache ca-certificates curl \
  && curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o /etc/ssl/certs/rds-global-bundle.pem \
  && grep -q "BEGIN CERTIFICATE" /etc/ssl/certs/rds-global-bundle.pem \
  && chmod 644 /etc/ssl/certs/rds-global-bundle.pem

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
