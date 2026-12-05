FROM mcr.microsoft.com/playwright:v1.60.0-noble@sha256:9bd26ad900bb5e0f4dee75839e957a89ae89c2b7ab1e76050e559790e946b948
WORKDIR /check
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY probe.mjs browser.mjs target.mjs ./
USER pwuser
