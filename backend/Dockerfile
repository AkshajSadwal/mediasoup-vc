FROM node:24.18.0-bookworm-slim AS build

RUN apt-get update && apt-get install --no-install-recommends -y \
    build-essential ca-certificates python3 python3-pip python3-venv \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src/captions/requirements.txt /tmp/captions-requirements.txt
RUN python3 -m venv /opt/rauma-captions \
    && /opt/rauma-captions/bin/python -m pip install --no-cache-dir --timeout 60 --retries 3 --only-binary=:all: pip==26.2 setuptools==84.1.0 \
    && /opt/rauma-captions/bin/python -m pip install --no-cache-dir --timeout 60 --retries 3 --only-binary=av,vosk,cffi -r /tmp/captions-requirements.txt

FROM node:24.18.0-bookworm-slim
RUN apt-get update && apt-get install --no-install-recommends -y \
    ca-certificates libstdc++6 python3 \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /opt/rauma-captions /opt/rauma-captions
COPY package.json ./
COPY src ./src
ENV NODE_ENV=production CAPTIONS_PYTHON=/opt/rauma-captions/bin/python
USER node
EXPOSE 4000
CMD ["node", "src/server.js"]
