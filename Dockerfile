FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
ENV DATA_DIR=/data
ENV SESSION_DIR=/data/sessions
CMD ["node", "src/index.js"]