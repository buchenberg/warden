# The Warden — web server image.
# Runs the same code the CLI runs (tsx, no build step): one container hosts
# many campaigns (multi-session gateway), saves on a /data volume.
FROM node:24-slim

RUN npm install -g pnpm@12 && mkdir -p /data/saves && chown -R node:node /data

WORKDIR /app

# Install first so dependency layers cache independently of source.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# Build the web client (web/ -> public/) before copying the rest; the
# gateway serves public/ as static files.
COPY vite.config.ts ./
COPY web/ web/
RUN pnpm build:web

COPY src/ src/
COPY content/ content/

# COPY preserves host file modes; a 600 source file would be unreadable
# for the non-root user. Normalize once, for any file, present or future.
RUN chmod -R a+rX src content public

# The cloud config template: every key is a ${VAR} reference resolved from
# the environment at load, so no credential is ever baked into the image.
# To customize, mount your own file and set WARDEN_CONFIG to it.
COPY config/config.cloud.json /app/config/config.json
RUN chown -R node:node /app/config

# The web surface: bind all interfaces inside the container; map the port
# at run time. Saves live on the volume so campaigns survive the container.
# WARDEN_ACCESS_TOKEN should come from a secret, never baked in.
ENV PORT=3000 \
    WARDEN_HOST=0.0.0.0 \
    WARDEN_SAVES_DIR=/data/saves \
    WARDEN_CONFIG=/app/config/config.json

EXPOSE 3000
VOLUME /data

USER node

CMD ["pnpm", "start", "--web"]
