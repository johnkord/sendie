FROM mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5
WORKDIR /check
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY probe.mjs browser.mjs target.mjs ./
USER pwuser
