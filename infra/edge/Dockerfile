# Phase 15 (CDN): NGINX plus `tc`, to add a network delay between this box and the origin ("distance").
FROM nginx:1.30.6-alpine
RUN apk add --no-cache iproute2
COPY 05-netem.sh /docker-entrypoint.d/05-netem.sh
RUN chmod +x /docker-entrypoint.d/05-netem.sh
