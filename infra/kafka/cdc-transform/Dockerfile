# The repo's CDC transform (migration-toolkit/src/cdc/forward-service.ts) as a compose service.
# The repository is mounted read-only at /repo, so the container runs the same code as the tests.
# kafkajs is installed at the filesystem root: Node's module resolution walks up from
# /repo/migration-toolkit/src/cdc to /node_modules. No build step (type stripping).
FROM node:22-alpine
RUN mkdir /deps && cd /deps && npm init -y >/dev/null \
 && npm install --no-audit --no-fund kafkajs@2.2.4 && mv node_modules /node_modules && rm -rf /deps
WORKDIR /repo/migration-toolkit
CMD ["node", "--experimental-strip-types", "src/cdc/forward-service.ts"]
