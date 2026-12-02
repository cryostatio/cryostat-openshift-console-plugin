ARG APP_DIR=/opt/app-root/src

FROM registry.access.redhat.com/ubi9/nodejs-22:9.9-1796170553@sha256:34fd500ecdf97c05416d23f85089e7b3ba55c6468ab3c97f54262a458c675524 AS frontend_build
USER root
WORKDIR /usr/src/app
ADD console-extensions.ts console-plugin-metadata.ts eslint.config.js i18next-parser.config.js package.json yarn.lock .prettierrc.yml tsconfig.json webpack.config.ts /usr/src/app/
ADD locales /usr/src/app/locales
ADD i18n-scripts /usr/src/app/i18n-scripts
ADD src/openshift /usr/src/app/src/openshift
ADD src/cryostat-web /usr/src/app/src/cryostat-web
RUN (command -v corepack || npm install --global corepack) && \
    corepack enable
RUN echo "nodeLinker: node-modules" > .yarnrc.yml
RUN pushd /usr/src/app/src/cryostat-web && yarn install && yarn yarn:frzinstall && yarn schema:sync && popd
RUN yarn install && yarn build

FROM registry.access.redhat.com/ubi9/nodejs-22:9.9-1796170553@sha256:34fd500ecdf97c05416d23f85089e7b3ba55c6468ab3c97f54262a458c675524 AS backend_build
USER root
WORKDIR /usr/src/app
ADD backend /usr/src/app
RUN npm ci && npm run build

FROM registry.access.redhat.com/ubi9/nodejs-22-minimal:9.9-1796131343@sha256:e47ebaa9642b02a67ef7c5ab996e6fda4313a59b035e5b4b63f7dc1059d2a58f
ARG APP_DIR
ENV SRVDIR="${APP_DIR}"
LABEL io.cryostat.component=console-plugin
COPY --from=backend_build /usr/src/app/node_modules/ "${APP_DIR}"/node_modules
COPY --from=backend_build /usr/src/app/dist/main.js "${APP_DIR}"
COPY --from=backend_build /usr/src/app/dist/server.js "${APP_DIR}"
COPY --from=frontend_build /usr/src/app/dist "${APP_DIR}"/html
ENTRYPOINT [ "/usr/bin/bash", "-c", "/usr/bin/node ${SRVDIR}/main.js" ]
