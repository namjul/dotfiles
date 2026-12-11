ARG PASEO_VERSION=latest
FROM ghcr.io/getpaseo/paseo:${PASEO_VERSION}

# Keep USER root so the base entrypoint can chown /home/paseo and /workspace before dropping to paseo.
USER root
RUN npm install -g @earendil-works/pi-coding-agent \
 && curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- --dir /usr/local/bin
