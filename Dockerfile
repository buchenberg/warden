# The Warden — web server image.
# Runs the same code the CLI runs (tsx, no build step): one container, one
# campaign process, saves on a /data volume.
FROM node:24-slim

RUN npm install -g pnpm@12 && mkdir -p /data/saves

WORKDIR /app

# Install first so dependency layers cache independently of source.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY src/ src/
COPY content/ content/
COPY public/ public/

# The web surface: bind all interfaces inside the container; map the port
# at run time. Saves live on the volume so campaigns survive the container.
ENV PORT=3000 \
    WARDEN_HOST=0.0.0.0 \
    WARDEN_SAVES_DIR=/data/saves

EXPOSE 3000
VOLUME /data

CMD ["pnpm", "start", "--web"]
