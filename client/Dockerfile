FROM node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS build
WORKDIR /app
COPY package*.json ./
# Do not let postinstall's copies mask missing vendored files in the context.
RUN npm ci --no-audit --no-fund && rm -r public/streamsaver
COPY . .
RUN set -eu; npm run build; test -s dist/THIRD-PARTY-NOTICES.txt; \
    for f in LICENSE mitm.html sw.js; do \
        cmp "node_modules/streamsaver/$f" "public/streamsaver/$f"; \
        cmp "node_modules/streamsaver/$f" "dist/streamsaver/$f"; done; \
    for f in worker.js tls.mjs tls.wasm LICENSE.openssl.txt LICENSE.sframe.txt LICENSE.emscripten.txt; do \
        test -s "dist/pq-v2/$f"; cmp "public/pq-v2/$f" "dist/pq-v2/$f"; done

FROM nginx:1.30.8-alpine@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3
# The upstream image predates the 3.5.10 LTS security patch. Use exact,
# distro-signed packages; a retired pin must fail the build, not float.
RUN apk add --no-cache libssl3=3.5.10-r0 libcrypto3=3.5.10-r0 \
 && rm -rf /usr/share/nginx/html && mkdir -p /run/sendie && chown nginx:nginx /run/sendie
COPY --from=build /app/dist/ /usr/share/nginx/html/
COPY nginx.conf /etc/nginx/sendie.template
ENV SENDIE_HOST=localhost SENDIE_PORT=8443
USER nginx
EXPOSE 8443
HEALTHCHECK --interval=5s --timeout=4s --start-period=15s CMD curl --noproxy '*' -fsS \
    --cacert /run/sendie-tls/ca.pem --tlsv1.3 --tls-max 1.3 --curves X25519MLKEM768 \
    --connect-to "$SENDIE_HOST:$SENDIE_PORT:127.0.0.1:$SENDIE_PORT" "https://$SENDIE_HOST:$SENDIE_PORT/health" >/dev/null
ENTRYPOINT []
CMD set -eu; \
    case "$SENDIE_HOST" in ''|*[!a-z0-9.-]*|[-.]*|*[-.]) exit 1;; esac; \
    case "$SENDIE_PORT" in ''|0*|8080|*[!0-9]*) exit 1;; esac; test "$SENDIE_PORT" -le 65535; \
    SENDIE_AUTHORITY="$SENDIE_HOST:$SENDIE_PORT"; if [ "$SENDIE_PORT" = 443 ]; then SENDIE_AUTHORITY="$SENDIE_HOST"; fi; \
    export SENDIE_AUTHORITY; envsubst '${SENDIE_HOST} ${SENDIE_AUTHORITY} ${SENDIE_PORT}' </etc/nginx/sendie.template >/run/sendie/nginx.conf; \
    exec nginx -c /run/sendie/nginx.conf -g 'daemon off;'
