FROM apify/actor-node-playwright-chrome:20

COPY --chown=myuser:myuser package*.json ./
RUN npm --quiet set progress=false && npm install --include=dev --no-optional

COPY --chown=myuser:myuser . ./
RUN npm run build && npm prune --production

CMD npm start
